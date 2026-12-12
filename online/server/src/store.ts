// Everything the server reads from and writes to Postgres (the schema:
// ../migrations). The rooms (./room/room.ts) are the only writers of a scene's
// content; these functions do one statement or one transaction each.

import { HttpError } from "./http";
import { BatchRefused } from "./room/core";
import { serverSidAlive } from "./serverTabSessions";

import type { Sql } from "./db";
import type { EdgeUser } from "./edge";
import type { Accepted, Doc, El, SceneState } from "./room/core";

export type Role = "read" | "comment" | "write" | "owner";
export type LinkAccess = "none" | "read" | "comment" | "write";

export type UserRow = { id: string; email: string; name: string | null; avatar: string | null };

export type SceneRow = {
  id: string;
  owner_id: string;
  name: string;
  name_key: string;
  seq: number;
  link_access: LinkAccess;
  updated_at: Date;
  created_at: Date;
  trashed_at: Date | null;
  bytes: number;
  /** false: the people added by email have no access (migration 003) */
  members_enabled?: boolean;
  /** the seq of the public snapshot (null: none) */
  public_seq?: number | null;
};

/** the key that keeps names unique per owner: case and surrounding spaces don't count */
export const nameKey = (name: string) => name.trim().toLowerCase();

/**
 * The moment before which an account's sign-ins don't count any more (ms; 0:
 * none): its last "sign out everywhere" (users.signed_out_at) or its deletion
 * (account_deletions, migration 011), whichever is later. Both live in the
 * database, so they hold after a restart and whatever signs in since.
 */
type Boundary = { notBefore: number; deleted: boolean };

const userCache = new Map<string, { row: UserRow; seen: string; boundary: Boundary }>();

const boundaryOf = (signedOutAt: Date | null | undefined, deletedAt: Date | null | undefined): Boundary => {
  const signedOut = signedOutAt?.getTime() ?? 0;
  const deleted = deletedAt?.getTime() ?? 0;
  return deleted >= signedOut ? { notBefore: deleted, deleted: deleted > 0 } : { notBefore: signedOut, deleted: false };
};

/** a request whose sign-in is older than the account's boundary: 401 (a session the Worker still had cached, a request under way) */
const refuseStale = ({ signedInAt }: EdgeUser, boundary: Boundary) => {
  if ((signedInAt ?? 0) >= boundary.notBefore) {
    return;
  }
  if (boundary.deleted) {
    throw new HttpError(401, "This account was deleted", { notConnected: true, accountDeleted: true });
  }
  throw new HttpError(401, "You signed out everywhere: sign in again", { notConnected: true });
};

/** the account's boundary as the database has it */
const boundaryIn = async (sql: Sql, sub: string) => {
  const [row] = await sql<{ signed_out_at: Date | null; deleted_at: Date | null }[]>`
    select (select signed_out_at from users where google_sub = ${sub}) as signed_out_at,
           (select deleted_at from account_deletions where google_sub = ${sub}) as deleted_at`;
  return boundaryOf(row?.signed_out_at, row?.deleted_at);
};

/**
 * Serializes, per Google account, what decides about its row: making or
 * updating it here, its deletion (./accountStore.ts) and "sign out
 * everywhere" (./sessions.ts). Taken first in their transaction (a
 * transaction-level advisory lock): a lookup that started before a deletion
 * committed reads the boundary after it, never makes the account again.
 */
export const lockAccount = async (tx: Sql, sub: string) => {
  const key = `kurviq-account:${sub}`;
  await tx`select pg_advisory_xact_lock(hashtextextended(${key}, 0))`;
};

/** the same lock, for an account known by its id (nothing to lock when it is gone) */
export const lockAccountById = async (tx: Sql, userId: string) => {
  await tx`select pg_advisory_xact_lock(hashtextextended('kurviq-account:' || google_sub, 0)) from users where id = ${userId}`;
};

/**
 * Bumped by every forgetUser: a lookup that began before one doesn't put its
 * (maybe stale) answer into the cache. (One counter for all accounts: they
 * are forgotten rarely, and a lookup that isn't cached is only read again.)
 */
let forgets = 0;

/** the boundary check and the account's row, in one transaction under the account's lock */
const lookUp = (sql: Sql, user: EdgeUser, signIn: boolean) =>
  sql.begin(async (raw) => {
    const tx = raw as unknown as Sql;
    await lockAccount(tx, user.sub);
    const boundary = await boundaryIn(tx, user.sub);
    if (!signIn) {
      refuseStale(user, boundary);
    }
    const verified = user.verified === true;
    const [row] = await tx<UserRow[]>`
      insert into users (google_sub, email, email_verified, name, avatar) values (${user.sub}, ${user.email}, ${verified}, ${user.name}, ${user.avatar})
      on conflict (google_sub) do update set email = excluded.email, email_verified = excluded.email_verified, name = excluded.name, avatar = excluded.avatar
      returning id, email, name, avatar`;
    // pending invitations to this address become this account's: only when Google verified the address, and not in a scene
    // where the account has an entry already (under its old address: the pending one stays as it is)
    if (verified) {
      await tx`
        update scene_members set user_id = ${row.id}
         where user_id is null and lower(email) = ${row.email.toLowerCase()}
           and not exists (select 1 from scene_members mine where mine.scene_id = scene_members.scene_id and mine.user_id = ${row.id})`;
    }
    await acceptInvites(tx, row.id);
    return { row, boundary };
  }) as Promise<{ row: UserRow; boundary: Boundary }>;

/**
 * The account of a signed-in user (made on first sight, name and picture kept
 * current). A sign-in older than the account's last "sign out everywhere" or
 * its deletion (user.signedInAt; unknown counts as old) answers 401 and makes
 * nothing. `signIn`: a Google sign-in completed just now (./signIn.ts), the
 * only thing that makes a deleted account again.
 */
export const userOf = async (sql: Sql, user: EdgeUser, { signIn = false }: { signIn?: boolean } = {}): Promise<UserRow> => {
  const seen = JSON.stringify({ ...user, signedInAt: undefined, sid: undefined }); // what is stored (each device's sign-in is not)
  const cached = userCache.get(user.sub);
  if (cached && !signIn) {
    refuseStale(user, cached.boundary);
  }
  if (cached?.seen === seen) {
    return cached.row;
  }
  const generation = forgets;
  const { row, boundary } = await lookUp(sql, user, signIn);
  if (generation === forgets) {
    userCache.set(user.sub, { row, seen, boundary });
    if (userCache.size > 10_000) {
      userCache.delete(userCache.keys().next().value!);
    }
  }
  return row;
};

export const forgetUserCache = () => {
  forgets++;
  userCache.clear();
};

/** an account deleted (./account.ts) or signed out everywhere (./signIn.ts): its next request reads its boundary again */
export const forgetUser = (sub: string) => {
  forgets++;
  userCache.delete(sub);
};

/**
 * Whether the request's sign-in still counts, read from the database now
 * (never the cache): the account exists and neither signed out everywhere nor
 * was deleted since `signedInAt`, and the session it came with (`sid`,
 * SERVER_STATE on) was not signed out on that device and hasn't run out. Asked again after a request waited for its
 * turn (../api.ts), before something that can't be undone. Signed out
 * (no user): true (nothing to check).
 */
export const stillSignedIn = async (sql: Sql, id: { user: EdgeUser | null }): Promise<boolean> => {
  if (!id.user) {
    return true;
  }
  // a server tab: its session lives in memory (./serverTabSessions.ts), never in the sessions table
  if (id.user.kind === "server" && !serverSidAlive(id.user.sid, { sub: id.user.sub })) {
    return false;
  }
  const sid = id.user.kind === "server" ? null : (id.user.sid ?? null);
  const [row] = await sql<{ signed_out_at: Date | null; deleted_at: Date | null; present: boolean; session: boolean }[]>`
    select (select signed_out_at from users where google_sub = ${id.user.sub}) as signed_out_at,
           (select deleted_at from account_deletions where google_sub = ${id.user.sub}) as deleted_at,
           exists (select 1 from users where google_sub = ${id.user.sub}) as present,
           (${sid}::text is null
             or exists (select 1 from sessions s join users u on u.id = s.user_id
                         where s.id_hash = decode(${sid ?? ""}, 'hex') and u.google_sub = ${id.user.sub} and s.expires_at > now())) as session`;
  return !!row?.present && row.session && (id.user.signedInAt ?? 0) >= boundaryOf(row.signed_out_at, row.deleted_at).notBefore;
};

/** the person's own sign-in has seen their invitations: from now on the owner sees their name and picture (../sharing.ts) */
export const acceptInvites = async (sql: Sql, userId: string) => {
  await sql`update scene_members set accepted_at = now() where user_id = ${userId} and accepted_at is null`;
};

/**
 * The account an invitation to `email` belongs to right now: the one whose
 * current sign-in address it is, verified by Google; null when there is none,
 * or more than one (an address that moved between accounts: it binds when its
 * owner signs in next).
 */
export const inviteeOf = async (sql: Sql, email: string): Promise<string | null> => {
  const rows = await sql<{ id: string }[]>`
    select id from users where lower(email) = ${email.toLowerCase()} and email_verified and deleted_at is null limit 2`;
  return rows.length === 1 ? rows[0].id : null;
};

export const sceneById = async (sql: Sql, id: string): Promise<SceneRow | null> => {
  if (!/^[0-9a-f-]{36}$/.test(id)) {
    return null;
  }
  const [row] = await sql<SceneRow[]>`select * from scenes where id = ${id}`;
  return row ?? null;
};

export const ownSceneByName = async (sql: Sql, ownerId: string, name: string): Promise<SceneRow | null> => {
  const [row] = await sql<SceneRow[]>`select * from scenes where owner_id = ${ownerId} and name_key = ${nameKey(name)} and trashed_at is null`;
  return row ?? null;
};

// roles: one module decides (./access.ts); these stay importable from here
export { atLeast, higherRole, linkRole, roleOf } from "./access";

export type ListedRow = SceneRow & { role: Role; owner_email: string; owner_name: string | null };

/** a user's scenes and the scenes shared with them (not in the trash) */
export const scenesOf = (sql: Sql, userId: string): Promise<ListedRow[]> =>
  sql<ListedRow[]>`
    select s.*, 'owner' as role, u.email as owner_email, u.name as owner_name
      from scenes s join users u on u.id = s.owner_id
     where s.owner_id = ${userId} and s.trashed_at is null
    union all
    select s.*, m.role, u.email as owner_email, u.name as owner_name
      from scene_members m join scenes s on s.id = m.scene_id join users u on u.id = s.owner_id
     where m.user_id = ${userId} and s.trashed_at is null and s.owner_id <> ${userId} and s.members_enabled
     order by name`;

/** how long a scene stays in the trash before it is deleted for good (./retention.ts) */
export const TRASH_DAYS = 30;

export const trashedScenesOf = (sql: Sql, userId: string): Promise<SceneRow[]> =>
  sql<SceneRow[]>`select * from scenes where owner_id = ${userId} and trashed_at is not null order by trashed_at desc`;

export const createScene = async (sql: Sql, ownerId: string, name: string): Promise<SceneRow> => {
  const [row] = await sql<SceneRow[]>`
    insert into scenes (owner_id, name, name_key) values (${ownerId}, ${name}, ${nameKey(name)}) returning *`;
  return row;
};

/**
 * A read of several statements from one consistent snapshot (repeatable read,
 * read only): a commit or a retention run in between can't mix two states.
 */
const snapshotRead = <T>(sql: Sql, read: (tx: Sql) => Promise<T>): Promise<T> =>
  sql.begin("isolation level repeatable read read only", (tx) => read(tx as unknown as Sql)) as Promise<T>;

/** the scene's state at its newest seq (seq, elements and doc of the same moment) */
export const loadState = (sql: Sql, sceneId: string): Promise<SceneState> =>
  snapshotRead(sql, async (tx) => {
    const [scene] = await tx<{ seq: number }[]>`select seq from scenes where id = ${sceneId}`;
    const rows = await tx<{ data: El }[]>`select data from elements where scene_id = ${sceneId}`;
    const [doc] = await tx<{ doc: Doc }[]>`select doc from scene_docs where scene_id = ${sceneId} order by seq desc limit 1`;
    return { seq: scene?.seq ?? 0, elements: new Map(rows.map((row) => [row.data.id, row.data])), doc: doc?.doc ?? {} };
  });

/** whether the history still reaches back to `seq` (retention keeps the scene at the oldest kept change - 1) */
const historyReaches = (seq: number, oldest: number | null | undefined) => seq >= 0 && (seq === 0 || oldest === null || oldest === undefined || seq >= oldest - 1);

/**
 * The scene as it was at `seq` (null: not kept any more). Every element's
 * newest version at or before it; elements made later don't exist then. The
 * check that the history reaches back that far and the rows read are one
 * snapshot (a retention run in between can't leave half a drawing).
 */
export const stateAt = (sql: Sql, sceneId: string, seq: number): Promise<SceneState | null> =>
  snapshotRead(sql, async (tx) => {
    const [oldest] = await tx<{ seq: number | null }[]>`select min(seq) as seq from ops where scene_id = ${sceneId}`;
    if (!historyReaches(seq, oldest?.seq)) {
      return null;
    }
    const rows = await tx<{ data: El }[]>`
      select distinct on (id) data from element_versions
       where scene_id = ${sceneId} and seq <= ${seq}
       order by id, seq desc`;
    const [doc] = await tx<{ doc: Doc }[]>`select doc from scene_docs where scene_id = ${sceneId} and seq <= ${seq} order by seq desc limit 1`;
    return { seq, elements: new Map(rows.map((row) => [row.data.id, row.data])), doc: doc?.doc ?? {} };
  });

/** rows per bulk insert: the Postgres driver binds at most 65,534 parameters per statement (7 per element row) */
export const INSERT_CHUNK = 5_000;

/** `rows` in slices of at most `size` (one statement each) */
export const chunked = <T>(rows: readonly T[], size = INSERT_CHUNK): T[][] => {
  const out: T[][] = [];
  for (let i = 0; i < rows.length; i += size) {
    out.push(rows.slice(i, i + size));
  }
  return out;
};

/**
 * Store an accepted batch as the scene's next seq (one transaction): its
 * elements (current and as versions), the doc if it changed, the op. Throws
 * when the scene's seq isn't `expected` any more (another writer: a bug).
 */
export const commitBatch = (
  sql: Sql,
  { sceneId, expected, accepted, doc, by, kind, batchId }: { sceneId: string; expected: number; accepted: Accepted; doc: Doc; by: string; kind: "user" | "agent" | "import" | "restore"; batchId: string },
): Promise<number> =>
  sql.begin(async (tx) => {
    const [row] = await tx<{ seq: number }[]>`
      update scenes set seq = seq + 1, updated_at = now() where id = ${sceneId} and seq = ${expected} and trashed_at is null returning seq`;
    if (!row) {
      const [scene] = await tx<{ trashed: boolean }[]>`select trashed_at is not null as trashed from scenes where id = ${sceneId}`;
      if (!scene || scene.trashed) {
        throw new BatchRefused("This scene is in the trash"); // nothing lands in a trashed (or deleted) scene
      }
      throw new Error(`scene ${sceneId}: seq is not ${expected} any more`);
    }
    const seq = row.seq;
    if (accepted.elements.length) {
      // in slices (the driver's parameter limit), all in this transaction: a failure in any of them stores nothing
      for (const part of chunked(accepted.elements)) {
        const current = part.map((el) => ({ scene_id: sceneId, id: el.id, seq, version: el.version, deleted: !!el.isDeleted, data: el as any, by }));
        const upsert = tx`
          insert into elements ${tx(current, "scene_id", "id", "seq", "version", "deleted", "data", "by")}
          on conflict (scene_id, id) do update set seq = excluded.seq, version = excluded.version, deleted = excluded.deleted, data = excluded.data, by = excluded.by`;
        await upsert; // NOSONAR S9382: one slice after the other, in the transaction
        const versions = part.map((el) => ({ scene_id: sceneId, id: el.id, seq, data: el as any }));
        await tx`insert into element_versions ${tx(versions, "scene_id", "id", "seq", "data")}`; // NOSONAR S9382: in order, in the transaction
      }
    }
    if (Object.keys(accepted.doc).length) {
      await tx`insert into scene_docs (scene_id, seq, doc) values (${sceneId}, ${seq}, ${tx.json(doc as any)})`;
    }
    await tx`
      insert into ops (scene_id, seq, batch_id, by, kind, changed)
      values (${sceneId}, ${seq}, ${batchId}, ${by}, ${kind}, ${tx.json({ elements: accepted.changed, doc: Object.keys(accepted.doc) } as any)})`;
    return seq;
  });

/**
 * Which of these batch ids were committed (a reconnecting tab's unanswered
 * batches): in the kept history (ops) or, for changes older than it, in
 * landed_batches (retention keeps a batch's id there for LANDED_DAYS, ./retention.ts).
 */
export const landedBatches = async (sql: Sql, sceneId: string, batchIds: readonly string[]): Promise<Set<string>> => {
  const ids = sql.array([...batchIds]);
  const rows = await sql<{ batch_id: string }[]>`
    select batch_id from ops where scene_id = ${sceneId} and batch_id = any(${ids})
    union select batch_id from landed_batches where scene_id = ${sceneId} and batch_id = any(${ids})`;
  return new Set(rows.map((row) => row.batch_id));
};

/** the seq a batch id was committed as (a batch sent again after a reconnect; history or landed_batches), or null */
export const seqOfBatch = async (sql: Sql, sceneId: string, batchId: string): Promise<number | null> => {
  const [row] = await sql<{ seq: number }[]>`
    select seq from ops where scene_id = ${sceneId} and batch_id = ${batchId}
    union all select seq from landed_batches where scene_id = ${sceneId} and batch_id = ${batchId}
    limit 1`;
  return row?.seq ?? null;
};

export type OpRow = { seq: number; by: string | null; kind: string; changed: { elements: Record<string, string[]>; doc: string[] }; at: Date; by_name: string | null; by_email: string | null };

/** the ops after `since` (what changed, by whom), oldest first */
export const opsSince = (sql: Sql, sceneId: string, since: number, limit = 5_000): Promise<OpRow[]> =>
  sql<OpRow[]>`
    select o.seq, o.by, o.kind, o.changed, o.at, u.name as by_name, u.email as by_email
      from ops o left join users u on u.id = o.by
     where o.scene_id = ${sceneId} and o.seq > ${since}
     order by o.seq limit ${limit}`;

/**
 * A new name and/or out of the trash, in one statement: both happen or
 * neither (a name taken meanwhile: Postgres' unique name per owner refuses it,
 * 23505). Restoring a scene that isn't in the trash changes nothing.
 */
export const changeSceneRow = (sql: Sql, sceneId: string, { name, restore }: { name: string | null; restore: boolean }) =>
  sql`
    update scenes set
      name = coalesce(${name}::text, name),
      name_key = coalesce(${name === null ? null : nameKey(name)}::text, name_key),
      updated_at = case when ${name}::text is null then updated_at else now() end,
      trashed_at = case when ${restore} then null else trashed_at end
     where id = ${sceneId}`;

/** to the trash (base: only while the scene is at that version); false: it had moved on */
export const trashScene = async (sql: Sql, sceneId: string, base: number | null = null) =>
  (await sql`update scenes set trashed_at = now() where id = ${sceneId} and (${base}::bigint is null or seq = ${base}) returning id`).length > 0;


/** delete a scene for good (its rows and its short link go with it; its images are collected a day later by the job "files-gc", ./filesGc.ts) */
export const deleteScene = async (sql: Sql, sceneId: string) => {
  await sql.begin(async (tx) => {
    await tx`delete from pub_links where file_id = ${sceneId}`;
    await tx`delete from scenes where id = ${sceneId}`;
  });
};

/** images (by hash) no scene has used for a day */
export const unusedFiles = async (sql: Sql, limit = 500) =>
  (await sql<{ sha256: string }[]>`
    select g.sha256 from file_blobs g
     where g.unused_since is not null and g.unused_since < now() - interval '1 day'
       and not exists (select 1 from scene_files f where f.sha256 = g.sha256)
     limit ${limit}`).map((row) => row.sha256);

/**
 * Bytes about to be stored or reused as f/<sha256> (before looking whether
 * R2 has them): an image no scene uses gets a fresh day before files-gc may
 * take it. Waits while files-gc is removing that image (its row lock), so
 * the caller then finds the bytes gone and stores them again.
 */
export const claimFile = async (sql: Sql, sha256: string, bytes: number) => {
  await sql`
    insert into file_blobs (sha256, bytes, unused_since) values (${sha256}, ${bytes}, now())
    on conflict (sha256) do update set unused_since = now() where file_blobs.unused_since is not null`;
};

/**
 * One image no scene has used for a day removed (`remove`: its bytes in R2,
 * then its row), with its row locked: an upload claiming the same bytes
 * meanwhile (claimFile) waits for it. False: used or claimed again, kept.
 */
export const dropUnusedFile = (sql: Sql, sha256: string, remove: () => Promise<void>) =>
  sql.begin(async (tx) => {
    const [row] = await tx`
      select 1 from file_blobs g
       where g.sha256 = ${sha256} and g.unused_since < now() - interval '1 day'
         and not exists (select 1 from scene_files f where f.sha256 = g.sha256)
       for update`;
    if (!row) {
      return false;
    }
    await remove();
    await tx`delete from file_blobs where sha256 = ${sha256}`;
    return true;
  });

/** what one user stores: image bytes over all their scenes, and how many scenes */
export const usageOf = async (sql: Sql, userId: string) => {
  const [row] = await sql<{ bytes: number; scenes: number }[]>`
    select coalesce(sum(bytes), 0)::bigint as bytes, count(*)::int as scenes from scenes where owner_id = ${userId}`;
  return row;
};

export type FileRow = { file_id: string; sha256: string; mime: string; bytes: number };

export const filesOf = (sql: Sql, sceneId: string): Promise<FileRow[]> =>
  sql<FileRow[]>`select file_id, sha256, mime, bytes from scene_files where scene_id = ${sceneId}`;

export const fileOf = async (sql: Sql, sceneId: string, fileId: string): Promise<FileRow | null> => {
  const [row] = await sql<FileRow[]>`select file_id, sha256, mime, bytes from scene_files where scene_id = ${sceneId} and file_id = ${fileId}`;
  return row ?? null;
};

export const addFile = async (sql: Sql, sceneId: string, file: FileRow, by: string | null) => {
  await sql`insert into file_blobs (sha256, bytes) values (${file.sha256}, ${file.bytes}) on conflict (sha256) do update set unused_since = null`;
  await sql`
    insert into scene_files (scene_id, file_id, sha256, mime, bytes, by) values (${sceneId}, ${file.file_id}, ${file.sha256}, ${file.mime}, ${file.bytes}, ${by})
    on conflict (scene_id, file_id) do nothing`;
  await sql`update scenes set bytes = (select coalesce(sum(bytes), 0) from scene_files where scene_id = ${sceneId}) where id = ${sceneId}`;
};

/**
 * The account's quota lock, held to the end of the transaction: its quota
 * checks and the write that follows them happen one at a time per account,
 * so parallel requests can't each see room for one more.
 */
const lockQuota = (tx: Sql, userId: string) => {
  const key = `quota:${userId}`;
  return tx`select pg_advisory_xact_lock(hashtextextended(${key}, 0))`;
};

/** a scene of the account, if it has fewer than `max` (the trash counts); null: it has as many as it may */
export const createSceneWithin = (sql: Sql, ownerId: string, name: string, max: number): Promise<SceneRow | null> =>
  sql.begin(async (tx) => {
    await lockQuota(tx, ownerId);
    const [{ n }] = await tx<{ n: number }[]>`select count(*)::int as n from scenes where owner_id = ${ownerId}`;
    return n >= max ? null : createScene(tx, ownerId, name);
  });

/**
 * An image of a scene, if it fits the scene's and its owner's image space;
 * what it doesn't fit ("scene", "account"), else null (added, or the scene
 * had it already). A refused image's bytes (already in R2) are marked unused,
 * so files-gc takes them away like any other.
 */
export const addFileWithin = (
  sql: Sql,
  scene: { id: string; owner_id: string },
  file: FileRow,
  by: string | null,
  limits: { sceneBytes: number; userBytes: number },
): Promise<"scene" | "account" | null> =>
  sql.begin(async (tx) => {
    await lockQuota(tx, scene.owner_id);
    if (await fileOf(tx, scene.id, file.file_id)) {
      return null;
    }
    const [row] = await tx<{ bytes: number }[]>`select bytes from scenes where id = ${scene.id}`;
    const [{ bytes: total }] = await tx<{ bytes: number }[]>`select coalesce(sum(bytes), 0)::bigint as bytes from scenes where owner_id = ${scene.owner_id}`;
    let over: "scene" | "account" | null = null;
    if (Number(row?.bytes ?? 0) + file.bytes > limits.sceneBytes) {
      over = "scene";
    } else if (Number(total) + file.bytes > limits.userBytes) {
      over = "account";
    }
    if (over) {
      await tx`insert into file_blobs (sha256, bytes, unused_since) values (${file.sha256}, ${file.bytes}, now()) on conflict (sha256) do nothing`;
      return over;
    }
    await addFile(tx, scene.id, file, by);
    return null;
  });

/** the history of a scene: one entry per hour that had changes (newest first), with who changed it */
export const historyOf = (sql: Sql, sceneId: string, limit = 200) =>
  sql<{ seq: number; at: Date; by_name: string | null; by_email: string | null; kind: string }[]>`
    select distinct on (date_trunc('hour', o.at)) o.seq, o.at, u.name as by_name, u.email as by_email, o.kind
      from ops o left join users u on u.id = o.by
     where o.scene_id = ${sceneId}
     order by date_trunc('hour', o.at) desc, o.seq desc
     limit ${limit}`;
