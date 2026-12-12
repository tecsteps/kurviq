// What the account routes (./account.ts) read and write in Postgres: the
// agreement to the cloud's privacy terms, what an export lists, and deleting
// an account with everything it owns.

import { lockAccountById } from "./store";

import type { Sql } from "./db";
import type { SceneRow } from "./store";

export type Consent = { at: Date; version: string };

/** the account's agreement to the cloud's privacy terms (null: not given) */
export const consentOf = async (sql: Sql, userId: string): Promise<Consent | null> => {
  const [row] = await sql<{ at: Date | null; version: string | null }[]>`
    select cloud_consent_at as at, cloud_consent_version as version from users where id = ${userId}`;
  return row?.at ? { at: row.at, version: row.version ?? "" } : null;
};

/** the account agrees (again: the newest version and time are kept) */
export const setConsent = async (sql: Sql, userId: string, version: string): Promise<Consent> => {
  const [row] = await sql<{ at: Date; version: string }[]>`
    update users set cloud_consent_at = now(), cloud_consent_version = ${version} where id = ${userId}
    returning cloud_consent_at as at, cloud_consent_version as version`;
  return row;
};

/** the scenes an account owns (the trash too), oldest first by name */
export const ownedScenes = (sql: Sql, userId: string) =>
  sql<SceneRow[]>`select * from scenes where owner_id = ${userId} order by trashed_at nulls first, name_key, id`;

/** what the account itself is, for its export */
export const accountRow = async (sql: Sql, userId: string) => {
  const [row] = await sql<{ email: string; name: string | null; avatar: string | null; created_at: Date; email_verified: boolean }[]>`
    select email, name, avatar, created_at, email_verified from users where id = ${userId}`;
  return row ?? null;
};

/** the people added to the account's scenes (its access lists), per scene */
export const peopleOfOwnScenes = (sql: Sql, userId: string) =>
  sql<{ scene_id: string; email: string; role: string; created_at: Date }[]>`
    select m.scene_id, m.email, m.role, m.created_at from scene_members m join scenes s on s.id = m.scene_id
     where s.owner_id = ${userId} order by m.created_at`;

/** the scenes others shared with the account (name, owner, role) */
export const sharedWithAccount = (sql: Sql, userId: string) =>
  sql<{ name: string; owner: string; role: string }[]>`
    select s.name, u.email as owner, m.role from scene_members m join scenes s on s.id = m.scene_id join users u on u.id = s.owner_id
     where m.user_id = ${userId} and s.owner_id <> ${userId} order by s.name_key`;

/** the account's Drive backup setting and its imports (no tokens) */
export const driveOfAccount = async (sql: Sql, userId: string) => {
  const [backup] = await sql<{ backup: string; backup_since: Date | null; folder_id: string | null }[]>`
    select backup, backup_since, folder_id from drive_accounts where user_id = ${userId}`;
  const imports = await sql<{ name: string; drive_file_id: string; status: string; detail: string | null; at: Date }[]>`
    select name, drive_file_id, status, detail, at from imports where user_id = ${userId} order by at`;
  return { backup: backup ?? null, imports };
};

/** what an account's deletion has to clean up outside its rows (R2, open rooms), read before the rows go */
export type DeletionPlan = {
  /** scenes it owns (their rooms close; those that have or may have a public snapshot lose it: written, begun, or link-readable) */
  scenes: { id: string; public: boolean }[];
  /** images its scenes use (removed from R2 by files-gc a day after no scene uses them) */
  files: string[];
  /** scenes of others it was added to (their open sockets of this account close) */
  memberOf: string[];
};

export const deletionPlan = async (sql: Sql, userId: string): Promise<DeletionPlan> => {
  const scenes = await sql<{ id: string; public: boolean }[]>`select id, (public_seq is not null or link_access <> 'none') as public from scenes where owner_id = ${userId}`;
  const files = await sql<{ sha256: string }[]>`
    select distinct f.sha256 from scene_files f join scenes s on s.id = f.scene_id where s.owner_id = ${userId}`;
  const memberOf = await sql<{ scene_id: string }[]>`
    select m.scene_id from scene_members m join scenes s on s.id = m.scene_id where m.user_id = ${userId} and s.owner_id <> ${userId}`;
  return { scenes: [...scenes], files: files.map((row) => row.sha256), memberOf: memberOf.map((row) => row.scene_id) };
};

/** the job that finishes an account's deletion outside the database (./account.ts accountCleanupJob) */
export const ACCOUNT_CLEANUP_JOB = "account-cleanup";

/**
 * How long after the deletion the cleanup job first runs: after any write of
 * a public snapshot that was under way (its request ends within 5 minutes),
 * so the object it may still write is removed too. The request itself tries
 * at once (./account.ts deleteAccount).
 */
export const CLEANUP_DELAY_S = 10 * 60;

/**
 * What one cleanup job does: revoke these grants at Google (still sealed,
 * bound to their session's id), remove these public snapshots. A deletion
 * queues one job per grant and per snapshot (each step retried on its own);
 * a job queued before with several steps is split into such jobs when it runs.
 */
export type CleanupPayload = { grants: { id: string; sealed: string }[]; snapshots: string[] };

/** one job per step: its key (unique per step: a session's id, a scene's id) and payload */
export const cleanupSteps = (payload: Partial<CleanupPayload>) => [
  ...(payload.grants ?? []).map((grant) => ({ key: `${ACCOUNT_CLEANUP_JOB}:grant:${grant.id}`, payload: { grants: [grant], snapshots: [] } })),
  ...(payload.snapshots ?? []).map((sceneId) => ({ key: `${ACCOUNT_CLEANUP_JOB}:snapshot:${sceneId}`, payload: { grants: [], snapshots: [sceneId] } })),
];

/** the steps queued as jobs (moved to `runAfter` when queued before) */
export const queueCleanupSteps = async (sql: Sql, payload: Partial<CleanupPayload>, runAfter: Date | null) => {
  for (const step of cleanupSteps(payload)) {
    const queue = sql`
      insert into jobs (kind, key, payload, run_after)
      values (${ACCOUNT_CLEANUP_JOB}, ${step.key}, ${sql.json(step.payload)}, coalesce(${runAfter}, now() + ${CLEANUP_DELAY_S} * interval '1 second'))
      on conflict (key) do update set payload = excluded.payload, run_after = excluded.run_after, attempts = 0, last_error = null, claim = null, claimed_until = null`;
    await queue; // NOSONAR S9382: few steps, in the caller's transaction
  }
};

/**
 * The cleanup, queued in the deletion's own transaction (it commits with it,
 * or not at all): the sealed refresh tokens of the account's sessions (they
 * stay sealed, as in the sessions table) and its scenes that have or may have
 * a public snapshot, one job each. Nothing to do: no job.
 */
const queueCleanup = async (tx: Sql, userId: string) => {
  const grants = await tx<{ id: string; sealed: string }[]>`
    select encode(id_hash, 'hex') as id, sealed_refresh_token as sealed from sessions where user_id = ${userId}`;
  const snapshots = await tx<{ id: string }[]>`
    select id from scenes where owner_id = ${userId} and (public_seq is not null or link_access <> 'none')`;
  await queueCleanupSteps(tx, { grants: [...grants], snapshots: snapshots.map((row) => row.id) }, null);
};

/**
 * The account's rows, in one transaction: first its Drive setting (the sealed
 * token; and so the trigger of migration 004 queues no "move the backup file
 * to Drive's bin" for its scenes: Kurviq doesn't touch Drive files when an
 * account goes), then its waiting jobs, its scenes (their elements, versions,
 * comments, ops, images rows, members and Drive records go with them, by
 * cascade), and the account (its memberships in others' scenes, read marks,
 * imports by cascade; "added by" in others' lists becomes empty). The work
 * outside the database (the grant at Google, public snapshots in R2) is
 * queued as a job in the same transaction, so it is done even when the
 * request's own attempt fails or the process stops.
 * The Google account id of the row (to forget its cache), null when it was gone.
 */
export const deleteAccountRows = (sql: Sql, userId: string): Promise<string | null> =>
  sql.begin(async (tx) => {
    // a row lock held elsewhere (a running job's write) is waited for 5 s at most, never forever: the delete is tried again
    await tx`set local lock_timeout = '5s'`;
    // after a lookup of the account under way (./store.ts userOf): it can't make the account again behind the deletion
    await lockAccountById(tx as unknown as Sql, userId);
    const [user] = await tx<{ google_sub: string }[]>`select google_sub from users where id = ${userId} for update`;
    if (!user) {
      return null;
    }
    await tx`delete from drive_accounts where user_id = ${userId}`;
    // jobs are claimed with a lease (./jobs.ts), never held locked while they run: a running one's row goes too (its end changes nothing)
    await tx`
      delete from jobs where payload->>'user' = ${userId}
         or key in (select 'drive-backup:' || s.id::text from scenes s where s.owner_id = ${userId})`;
    await queueCleanup(tx as unknown as Sql, userId);
    await tx`delete from pub_links where file_id in (select id::text from scenes where owner_id = ${userId})`;
    await tx`delete from scenes where owner_id = ${userId}`;
    await tx`delete from users where id = ${userId}`;
    return user.google_sub;
  });

/** Postgres' "lock not available" (lock_timeout): the deletion met a lock held elsewhere and is tried again later */
export const isLockTimeout = (error: unknown) => (error as { code?: string } | null)?.code === "55P03";

/**
 * How many of the images the account's scenes used no scene uses any more:
 * marked unused by the deletion (trigger of migration 001) and removed from R2
 * by files-gc a day later, like any other image, so a scene of someone else
 * storing the same bytes meanwhile keeps them.
 */
export const imagesLeft = async (sql: Sql, shas: string[]) => {
  if (!shas.length) {
    return 0;
  }
  const [row] = await sql<{ n: number }[]>`select count(*)::int as n from file_blobs where sha256 in ${sql(shas)} and unused_since is not null`;
  return row?.n ?? 0;
};
