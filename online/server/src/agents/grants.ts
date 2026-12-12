// Agent grants (migration 013; specs/2026-12-12-server-tab-concept.md §1): every
// approval of an agent by a signed-in browser is a row here, made when its code
// is redeemed. Tokens carry the grant's id (g); a token is good only while its
// grant exists, is not revoked, belongs to the token's account (and its
// agent_epoch), and its pairing has no tombstone. Revoking never comes back:
// approving again makes a new grant with a new id.
//
// Tombstones (revoked_pairings): "Sign out all agents" and "Turn agent access
// off" send the browser's key itself; its pairing is revoked for every account,
// also for tokens approved before grants existed (legacy, no g) and tokens
// approved signed out.

import type { Sql } from "../db";

export type GrantRow = {
  id: string;
  user_id: string;
  pairing: string;
  client: string;
  client_name: string;
  redirect_host: string | null;
  legacy: boolean;
  without_tab: boolean;
  refresh_seq: number;
  refreshed_at: Date | null;
  created_at: Date;
  last_used: Date | null;
  revoked_at: Date | null;
};

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** last_used is written at most this often per grant */
export const LAST_USED_MS = 10 * 60_000;
/** a refresh with the previous r is still taken this long after the rotation (parallel refreshes of one client) */
export const PARALLEL_REFRESH_MS = 60_000;
/** grants revoked, or unused, this long are deleted (no token of them can be valid any more) */
export const GRANT_KEPT_DAYS = 90;
/** tombstones are kept this long (every legacy token of the pairing ran out by then) */
export const TOMBSTONE_KEPT_DAYS = 180;
/** a live sign-in: a web or install session used within this many days */
export const LIVE_SIGN_IN_DAYS = 30;

/** the name a grant exchanged from a legacy token gets when the client says none */
export const legacyName = (at: Date) => `Agent (allowed before ${at.toISOString().slice(0, 10)})`;

/** the token's claims a grant is checked against */
export type GrantClaims = { g: string; u: string; ae?: number; p: string };

/**
 * The grant of a token, if it is still good (one statement): not revoked, the
 * token's account and pairing, the account's agent_epoch unchanged and not
 * deleted, no tombstone on its pairing. Its last use is noted (at most every
 * LAST_USED_MS).
 */
export const liveGrant = async (sql: Sql, claims: GrantClaims, now = Date.now()): Promise<GrantRow | null> => {
  if (!UUID_RE.test(claims.g) || !UUID_RE.test(claims.u) || typeof claims.p !== "string") {
    return null;
  }
  const at = new Date(now);
  const [row] = await sql<GrantRow[]>`
    with live as (
      select g.* from agent_grants g join users u on u.id = g.user_id
       where g.id = ${claims.g} and g.user_id = ${claims.u} and g.pairing = ${claims.p} and g.revoked_at is null
         and u.deleted_at is null and u.agent_epoch = ${claims.ae ?? -1}
         and not exists (select 1 from revoked_pairings r where r.pairing = g.pairing)
    ), touched as (
      update agent_grants set last_used = ${at}
       where id in (select id from live) and (last_used is null or last_used < ${new Date(now - LAST_USED_MS)})
    )
    select * from live`;
  return row ?? null;
};

/** the pairing was signed out in its browser ("Sign out all agents", "Turn agent access off") */
export const pairingRevoked = async (sql: Sql, pairing: string) => {
  const [row] = await sql<{ revoked: boolean }[]>`select exists (select 1 from revoked_pairings where pairing = ${pairing}) as revoked`;
  return !!row?.revoked;
};

/**
 * A token from before grants (no g): refused when its pairing has a tombstone,
 * or (bound to an account) when its exchanged legacy grant was signed out.
 */
export const legacyRefused = async (sql: Sql, { p, u, c }: { p: string; u?: string; c?: string }) => {
  const [row] = await sql<{ refused: boolean }[]>`
    select exists (select 1 from revoked_pairings where pairing = ${p})
        or (${u ?? null}::uuid is not null and exists (
             select 1 from agent_grants where user_id = ${u ?? null}::uuid and pairing = ${p} and client = ${c ?? ""} and legacy and revoked_at is not null)) as refused`;
  return !!row?.refused;
};

/** a new grant (a code redeemed); null when the pairing has a tombstone */
export const createGrant = async (sql: Sql, grant: { user: string; pairing: string; client: string; name: string; redirectHost: string | null }) => {
  const [row] = await sql<GrantRow[]>`
    insert into agent_grants (user_id, pairing, client, client_name, redirect_host)
    select ${grant.user}, ${grant.pairing}, ${grant.client}, ${grant.name.slice(0, 80) || "An AI agent"}, ${grant.redirectHost}
     where not exists (select 1 from revoked_pairings where pairing = ${grant.pairing})
    returning *`;
  return row ?? null;
};

/**
 * Refresh rotation: the refresh token's r is the grant's refresh_seq (the
 * newest): the next r is issued; the previous one within PARALLEL_REFRESH_MS
 * of the rotation (a parallel refresh): the current r again. null: an older
 * token (refused, invalid_grant).
 */
export const rotateRefresh = async (sql: Sql, grantId: string, r: number, now = Date.now()): Promise<number | null> => {
  if (!Number.isSafeInteger(r)) {
    return null;
  }
  const at = new Date(now);
  const [rotated] = await sql<{ refresh_seq: number }[]>`
    update agent_grants set refresh_seq = refresh_seq + 1, refreshed_at = ${at}
     where id = ${grantId} and refresh_seq = ${r} and revoked_at is null returning refresh_seq`;
  if (rotated) {
    return rotated.refresh_seq;
  }
  const [parallel] = await sql<{ refresh_seq: number }[]>`
    select refresh_seq from agent_grants
     where id = ${grantId} and revoked_at is null and refresh_seq = ${r + 1} and refreshed_at > ${new Date(now - PARALLEL_REFRESH_MS)}`;
  return parallel?.refresh_seq ?? null;
};

/**
 * A legacy refresh token (bound to an account, no g) exchanged into a grant
 * marked legacy, once per (account, pairing, client). A second exchange of
 * the same token within PARALLEL_REFRESH_MS of the first gets the same grant;
 * later, or after the grant was signed out, or with a tombstone: null.
 */
export const exchangeLegacy = async (sql: Sql, legacy: { user: string; pairing: string; client: string; name: string }, now = Date.now()): Promise<GrantRow | null> => {
  const [made] = await sql<GrantRow[]>`
    insert into agent_grants (user_id, pairing, client, client_name, legacy, refreshed_at)
    select ${legacy.user}, ${legacy.pairing}, ${legacy.client}, ${legacy.name.slice(0, 80) || legacyName(new Date(now))}, true, ${new Date(now)}
     where not exists (select 1 from revoked_pairings where pairing = ${legacy.pairing})
    on conflict (user_id, pairing, client) where legacy do nothing
    returning *`;
  if (made) {
    return made;
  }
  const [existing] = await sql<GrantRow[]>`
    select * from agent_grants
     where user_id = ${legacy.user} and pairing = ${legacy.pairing} and client = ${legacy.client} and legacy and revoked_at is null
       and created_at > ${new Date(now - PARALLEL_REFRESH_MS)}
       and not exists (select 1 from revoked_pairings where pairing = ${legacy.pairing})`;
  return existing ?? null;
};

/** "Sign out all agents" of a browser: its pairing's tombstone, every grant of it revoked (any account); the accounts touched */
export const revokePairing = (sql: Sql, pairing: string, now = Date.now()) =>
  sql.begin(async (tx) => {
    const at = new Date(now);
    await tx`insert into revoked_pairings (pairing, revoked_at) values (${pairing}, ${at}) on conflict (pairing) do nothing`;
    const rows = await tx<{ user_id: string }[]>`update agent_grants set revoked_at = ${at} where pairing = ${pairing} and revoked_at is null returning user_id`;
    return { revoked: rows.length, users: [...new Set(rows.map((row) => row.user_id))] };
  }) as Promise<{ revoked: number; users: string[] }>;

/** the account's grants (not revoked), newest first */
export const grantsOf = (sql: Sql, userId: string) =>
  sql<GrantRow[]>`
    select * from agent_grants g
     where g.user_id = ${userId} and g.revoked_at is null
       and not exists (select 1 from revoked_pairings r where r.pairing = g.pairing)
     order by g.created_at desc`;

/** one grant of the account (not revoked); null: none of this account's */
export const grantOf = async (sql: Sql, userId: string, id: string) => {
  if (!UUID_RE.test(id)) {
    return null;
  }
  const [row] = await sql<GrantRow[]>`
    select * from agent_grants g
     where g.id = ${id} and g.user_id = ${userId} and g.revoked_at is null
       and not exists (select 1 from revoked_pairings r where r.pairing = g.pairing)`;
  return row ?? null;
};

/** "may work without an open tab" of one of the account's grants (never for a legacy one: refused by the caller) */
export const setWithoutTab = async (sql: Sql, userId: string, id: string, value: boolean) => {
  const [row] = await sql<GrantRow[]>`
    update agent_grants set without_tab = ${value} where id = ${id} and user_id = ${userId} and revoked_at is null and (not legacy or not ${value}) returning *`;
  return row ?? null;
};

/** "Sign out" of one agent in the agents dialog: true when it was the account's and not revoked yet */
export const revokeGrant = async (sql: Sql, userId: string, id: string, now = Date.now()) => {
  if (!UUID_RE.test(id)) {
    return false;
  }
  return (await sql`update agent_grants set revoked_at = ${new Date(now)} where id = ${id} and user_id = ${userId} and revoked_at is null returning id`).length > 0;
};

/** sign out everywhere: every grant of the account revoked; how many */
export const revokeAllOf = async (sql: Sql, userId: string, now = Date.now()) =>
  (await sql`update agent_grants set revoked_at = ${new Date(now)} where user_id = ${userId} and revoked_at is null returning id`).length;

/** the account has a grant (not legacy, not revoked, pairing alive) allowed to work without a tab */
export const hasWithoutTab = async (sql: Sql, userId: string) => {
  const [row] = await sql<{ yes: boolean }[]>`
    select exists (
      select 1 from agent_grants g
       where g.user_id = ${userId} and g.without_tab and not g.legacy and g.revoked_at is null
         and not exists (select 1 from revoked_pairings r where r.pairing = g.pairing)) as yes`;
  return !!row?.yes;
};

/** the account still has a live sign-in: a web or install session, not run out, used within LIVE_SIGN_IN_DAYS */
export const liveSignIn = async (sql: Sql, userId: string, now = Date.now()) => {
  const [row] = await sql<{ yes: boolean }[]>`
    select exists (
      select 1 from sessions where user_id = ${userId} and kind in ('web', 'install')
         and expires_at > ${new Date(now)} and last_seen > ${new Date(now - LIVE_SIGN_IN_DAYS * 86_400_000)}) as yes`;
  return !!row?.yes;
};

/**
 * The account, if it may have a server tab now: not deleted, agreed to the
 * cloud terms, a live sign-in, a grant allowed without a tab.
 */
export const serverTabAccount = async (sql: Sql, userId: string, now = Date.now()) => {
  if (!UUID_RE.test(userId)) {
    return null;
  }
  const [row] = await sql<{ id: string; sub: string; email: string; name: string | null; avatar: string | null }[]>`
    select u.id, u.google_sub as sub, u.email, u.name, u.avatar from users u
     where u.id = ${userId} and u.deleted_at is null and u.cloud_consent_at is not null
       and exists (
         select 1 from sessions s where s.user_id = u.id and s.kind in ('web', 'install')
            and s.expires_at > ${new Date(now)} and s.last_seen > ${new Date(now - LIVE_SIGN_IN_DAYS * 86_400_000)})
       and exists (
         select 1 from agent_grants g
          where g.user_id = u.id and g.without_tab and not g.legacy and g.revoked_at is null
            and not exists (select 1 from revoked_pairings r where r.pairing = g.pairing))`;
  return row ?? null;
};

/** retention: grants revoked, or not used, for GRANT_KEPT_DAYS; tombstones older than TOMBSTONE_KEPT_DAYS */
export const pruneGrants = async (sql: Sql, now = Date.now()) => {
  const cutoff = new Date(now - GRANT_KEPT_DAYS * 86_400_000);
  const grants = await sql`
    delete from agent_grants
     where revoked_at < ${cutoff} or (revoked_at is null and greatest(created_at, last_used, refreshed_at) < ${cutoff})`;
  const tombstones = await sql`delete from revoked_pairings where revoked_at < ${new Date(now - TOMBSTONE_KEPT_DAYS * 86_400_000)}`;
  return { grants: grants.count, tombstones: tombstones.count };
};

/** the account export: the agents allowed (no pairing, no client tag: those name nothing to the person) */
export const exportGrants = async (sql: Sql, userId: string) =>
  (await sql<GrantRow[]>`select * from agent_grants where user_id = ${userId} order by created_at`).map((row) => ({
    name: row.client_name,
    from: row.redirect_host,
    legacy: row.legacy,
    withoutTab: row.without_tab,
    approvedAt: row.created_at.toISOString(),
    lastUsed: row.last_used?.toISOString() ?? null,
    signedOutAt: row.revoked_at?.toISOString() ?? null,
  }));
