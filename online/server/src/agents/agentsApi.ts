// The agents an account allowed (specs/2026-12-12-server-tab-concept.md §1;
// the app's agents dialog, ?dialog=agents):
//
//   GET    /api/agents               the account's grants, and whether it may let one work without a tab
//   PATCH  /api/agents/<id>          {withoutTab: boolean}: "may work without an open tab"
//   DELETE /api/agents/<id>          sign this agent out
//   POST   /api/agents/revoke-key    {key}: "Sign out all agents" / "Turn agent access off" of a
//                                    browser: its pairing, for every account (no sign-in needed)
//
// Routed by the Worker through the cloud proxy's Origin check (but not its
// "cloud scenes on" gate); changes are checked here again (Origin /
// Sec-Fetch-Site). Every grant is the signed-in account's own: another
// account's id is 404, as an unknown one.

import { HttpError, json, readJson } from "../http";
import { AccountLimits } from "../rateLimit";
import { consentOf } from "../accountStore";
import { requireUser } from "../api";
import { isServerTab } from "../serverTabSessions";
import { grantOf, grantsOf, revokeGrant, revokePairing, setWithoutTab } from "./grants";
import { AGENT_KEY_RE, pairingName } from "./oauth";

import type { IncomingMessage, ServerResponse } from "node:http";

import type { Ctx } from "../api";
import type { Config } from "../config";
import type { EdgeIdentity } from "../edge";
import type { UserRow } from "../store";
import type { GrantRow } from "./grants";

/** what the routes need besides the database: the settings, and the server tabs and pairings to tell */
export type AgentsCtx = Ctx & {
  config: Pick<Config, "publicOrigin" | "serverTab" | "serverTabOwners">;
  /** a grant of the account changed: its server tab stops unless it may still have one */
  recheck?: (userId: string) => Promise<void>;
  /** a browser's pairing was revoked: its tabs' sockets close */
  closePairing?: (pairing: string) => void;
};

/** why an account (or a grant) may not work without a tab: off, not an owner (SERVER_TAB owner), no cloud consent; a legacy grant */
export type WithoutTabReason = "off" | "not-owner" | "no-consent" | "legacy";

/** revoke-key without an account: a few per address and hour */
const keyLimits = new AccountLimits();

/**
 * Not from another site: the Worker checked Origin already (./cloud.ts
 * foreignChange); here the browser's Sec-Fetch-Site must agree too when it
 * reached the server (Origin is not compared here: a local `wrangler dev`
 * hands it on as kurviq.com's).
 */
const sameSite = (req: IncomingMessage) => {
  const site = req.headers["sec-fetch-site"];
  return site === undefined || site === "same-origin";
};

/** whether the account may let an agent work without an open tab (the SERVER_TAB switch, its consent) */
export const accountAllows = async (ctx: AgentsCtx, me: UserRow): Promise<{ ok: true } | { ok: false; reason: WithoutTabReason }> => {
  const mode = ctx.config.serverTab ?? "off";
  if (mode === "off") {
    return { ok: false, reason: "off" };
  }
  if (mode === "owner" && !(ctx.config.serverTabOwners ?? []).includes(me.email.trim().toLowerCase())) {
    return { ok: false, reason: "not-owner" };
  }
  return (await consentOf(ctx.sql, me.id)) ? { ok: true } : { ok: false, reason: "no-consent" };
};

/** a grant as the dialog shows it */
export const agentOf = (row: GrantRow, allows: { ok: true } | { ok: false; reason: WithoutTabReason }) => {
  let reason: WithoutTabReason | undefined;
  if (row.legacy) {
    reason = "legacy";
  } else if (!allows.ok) {
    reason = allows.reason;
  }
  return {
    id: row.id,
    name: row.client_name,
    redirectHost: row.redirect_host,
    createdAt: row.created_at.toISOString(),
    lastUsed: row.last_used?.toISOString() ?? null,
    legacy: row.legacy,
    withoutTab: row.without_tab && !row.legacy,
    canWithoutTab: reason === undefined,
    ...(reason ? { reason } : {}),
  };
};

const REASON_TEXT: Record<WithoutTabReason, string> = {
  off: "Working without an open tab is not available yet",
  "not-owner": "Working without an open tab is not available for this account yet",
  "no-consent": "Agree to Kurviq cloud's privacy terms first: agents work without a tab only on cloud scenes",
  legacy: "This agent was allowed before Kurviq knew its name: allow it again (sign it out and connect it once more) to let it work without a tab",
};

/** the body of a PATCH: exactly {withoutTab: boolean} */
const withoutTabOf = (body: unknown) => {
  const keys = body && typeof body === "object" && !Array.isArray(body) ? Object.keys(body) : null;
  const value = (body as { withoutTab?: unknown } | null)?.withoutTab;
  if (keys?.length !== 1 || keys[0] !== "withoutTab" || typeof value !== "boolean") {
    throw new HttpError(400, "The body is {\"withoutTab\": true | false}");
  }
  return value;
};

const listAgents = async (ctx: AgentsCtx, me: UserRow, res: ServerResponse) => {
  const allows = await accountAllows(ctx, me);
  const rows = await grantsOf(ctx.sql, me.id);
  json(res, 200, { agents: rows.map((row) => agentOf(row, allows)), serverTab: ctx.config.serverTab ?? "off", allowed: allows.ok, account: me.email });
};

const patchAgent = async (ctx: AgentsCtx, me: UserRow, id: string, req: IncomingMessage, res: ServerResponse) => {
  const value = withoutTabOf(await readJson(req, 1_000));
  const row = await grantOf(ctx.sql, me.id, id);
  if (!row) {
    throw new HttpError(404, "No such agent");
  }
  const allows = await accountAllows(ctx, me);
  const shown = agentOf(row, allows);
  if (value && !shown.canWithoutTab) {
    throw new HttpError(409, REASON_TEXT[shown.reason ?? "off"], { reason: shown.reason });
  }
  const changed = await setWithoutTab(ctx.sql, me.id, id, value);
  if (!changed) {
    throw new HttpError(404, "No such agent");
  }
  if (!value) {
    await ctx.recheck?.(me.id);
  }
  json(res, 200, agentOf(changed, allows));
};

const deleteAgent = async (ctx: AgentsCtx, me: UserRow, id: string, res: ServerResponse) => {
  if (!(await revokeGrant(ctx.sql, me.id, id))) {
    throw new HttpError(404, "No such agent");
  }
  await ctx.recheck?.(me.id);
  res.writeHead(204, { "Cache-Control": "no-store" });
  res.end();
};

/** POST /api/agents/revoke-key {key}: the browser's own key proves it; every account's grants of that pairing end */
const revokeKey = async (ctx: AgentsCtx, id: EdgeIdentity, req: IncomingMessage, res: ServerResponse) => {
  if (!keyLimits.take("revokeKey", id.ip || "unknown")) {
    throw new HttpError(429, "Too many tries: try again later", { limit: "revokeKey" });
  }
  const body = await readJson<{ key?: unknown }>(req, 1_000);
  const keys = body && typeof body === "object" && !Array.isArray(body) ? Object.keys(body) : [];
  if (keys.length !== 1 || typeof body.key !== "string" || !AGENT_KEY_RE.test(body.key)) {
    throw new HttpError(400, "The body is {\"key\": \"<the browser's agent key>\"}");
  }
  const pairing = await pairingName(body.key);
  const { revoked, users } = await revokePairing(ctx.sql, pairing);
  ctx.closePairing?.(pairing);
  for (const userId of users) {
    await ctx.recheck?.(userId); // NOSONAR S9382: the few accounts of one browser, one after the other
  }
  json(res, 200, { revoked });
};

const AGENT_PATH = /^\/api\/agents(?:\/([^/]+))?\/?$/;

/** the agents routes: true when answered (or refused) */
export const handleAgentsApi = async (ctx: AgentsCtx, id: EdgeIdentity, req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> => {
  const match = AGENT_PATH.exec(url.pathname);
  if (!match) {
    return false;
  }
  const method = req.method ?? "GET";
  if (isServerTab(id.user)) {
    throw new HttpError(403, "Not for the server tab");
  }
  if (method !== "GET" && !sameSite(req)) {
    throw new HttpError(403, "Only kurviq.com may do this");
  }
  const part = match[1];
  if (part === "revoke-key") {
    if (method !== "POST") {
      throw new HttpError(405, "Not allowed");
    }
    await revokeKey(ctx, id, req, res);
    return true;
  }
  const me = await requireUser(ctx, id);
  if (!part) {
    if (method !== "GET") {
      throw new HttpError(405, "Not allowed");
    }
    await listAgents(ctx, me, res);
    return true;
  }
  if (method === "PATCH") {
    await patchAgent(ctx, me, part, req, res);
  } else if (method === "DELETE") {
    await deleteAgent(ctx, me, part, res);
  } else {
    throw new HttpError(405, "Not allowed");
  }
  return true;
};
