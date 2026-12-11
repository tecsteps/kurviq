// One Durable Object per account (Google's `sub`), strongly consistent where
// D1 is not: the revocation epoch. "Sign out everywhere" ends every session
// and relay ticket issued before it.
//
// No content, no tokens: the account id and a time, kept 400 days (the
// longest a session from before could be presented), then all is gone.
// Never a Google token: a revocation at Google is tried within the sign-out
// request only (./sceneRoutes.ts). Objects that kept one for a later try (the
// meta key `revoke`, before 2026-11-13) drop it when they next start; the
// retired live sync's scene lists and revocations (tables `scenes`,
// `connected`, `revocations`, until 2026-12) are dropped the same way.

import { DurableObject } from "cloudflare:workers";

import type { AuthEnv } from "./auth";

const EPOCH_KEPT_MS = 400 * 24 * 3_600_000;

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

export class AccountGuard extends DurableObject<AuthEnv> {
  private readonly sql: SqlStorage;

  constructor(ctx: DurableObjectState, env: AuthEnv) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT) WITHOUT ROWID;
      DROP TABLE IF EXISTS scenes;
      DROP TABLE IF EXISTS connected;
      DROP TABLE IF EXISTS revocations;
    `);
    // migration: a sealed refresh token kept for a later revocation at Google goes (no tokens on our servers)
    this.sql.exec("DELETE FROM meta WHERE k = 'revoke'");
  }

  private metaValue(k: string) {
    return this.sql.exec("SELECT v FROM meta WHERE k = ?", k).toArray()[0]?.v as string | undefined;
  }

  private epoch() {
    return Number(this.metaValue("epoch") ?? 0);
  }

  /** the next prune: when the epoch runs out */
  private async planPrune() {
    if (!this.epoch()) {
      return;
    }
    const next = this.epoch() + EPOCH_KEPT_MS;
    const current = await this.ctx.storage.getAlarm();
    if (current === null || next < current) {
      await this.ctx.storage.setAlarm(Math.max(next, Date.now() + 10));
    }
  }

  private prune() {
    if (this.epoch() && Date.now() - this.epoch() > EPOCH_KEPT_MS) {
      this.sql.exec("DELETE FROM meta WHERE k IN ('epoch', 'sub')");
    }
  }

  private async logoutAll(body: any): Promise<Response> {
    if (typeof body.sub !== "string" || !body.sub) {
      return json({ error: "no account" }, 400);
    }
    // strictly later than every session issued so far (sessions carry their sign-in time)
    const epoch = Math.max(Date.now(), this.epoch() + 1);
    this.ctx.storage.transactionSync(() => {
      this.sql.exec("INSERT OR REPLACE INTO meta (k, v) VALUES ('epoch', ?)", String(epoch));
      this.sql.exec("INSERT OR REPLACE INTO meta (k, v) VALUES ('sub', ?)", body.sub);
    });
    await this.planPrune();
    return json({ epoch });
  }

  async fetch(request: Request): Promise<Response> {
    const { pathname } = new URL(request.url);
    const body: any = request.method === "POST" ? await request.json().catch(() => ({})) : {};
    if (pathname === "/epoch") {
      return json({ epoch: this.epoch() });
    }
    if (pathname === "/logout-all") {
      return this.logoutAll(body);
    }
    return json({ error: "Not found" }, 404);
  }

  /** the epoch runs out */
  async alarm() {
    this.prune();
    await this.planPrune();
  }
}
