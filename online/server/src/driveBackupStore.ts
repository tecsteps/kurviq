// The Drive backup's rows (migrations 001 and 004): drive_accounts (the
// setting, the sealed refresh token, the folder, the last problem) and
// drive_files with role 'backup' (which Drive file holds which scene, and
// what was written to it last). One statement or transaction each.

import { PARK_AFTER, retryWaitS, STOPS } from "./driveBackupRules";

import type { Sql } from "./db";
import type { BackupFile, DriveProblem, ProblemKind } from "./driveBackupRules";

export type BackupAccount = {
  userId: string;
  backup: "off" | "own";
  sealed: string | null;
  folderId: string | null;
  errorKind: ProblemKind | null;
  lastError: string | null;
  errorAt: Date | null;
  failures: number;
  retryAfter: Date | null;
  since: Date | null;
};

export type BackupSceneRow = { id: string; ownerId: string; seq: number; name: string; trashed: boolean };

/** a scene's own failures (drive_backup_scenes): its wait, or the version it is parked at */
export type BackupSceneState = { failures: number; retryAfter: Date | null; parkedSeq: number | null };

/** the backup writes for this account (on, a token, not stopped by a problem) */
export const backupActive = (account: BackupAccount | null): account is BackupAccount & { sealed: string } =>
  !!account && account.backup === "own" && !!account.sealed && !(account.errorKind && STOPS.has(account.errorKind));

/** what the backup jobs read and write (in Postgres here; in memory in the unit tests) */
export interface BackupDb {
  sceneOf(sceneId: string): Promise<BackupSceneRow | null>;
  accountOf(userId: string): Promise<BackupAccount | null>;
  fileOf(userId: string, sceneId: string): Promise<(BackupFile & { pushedMd5: string | null }) | null>;
  /** an imported original (never written) */
  isImported(driveFileId: string): Promise<boolean>;
  /** throws when the scene is gone (its row can't be written) */
  saveFile(userId: string, sceneId: string, file: BackupFile & { pushedMd5: string | null }): Promise<void>;
  /**
   * The account's folder. `check` says whether a known folder is still usable
   * (Google's answer, no lock held meanwhile). A new folder is made without a
   * lock too, then stored only if no other worker stored one first (else it is
   * `discard`ed and theirs is used); a new folder forgets the account's backup
   * files (they are made again in it).
   */
  folder(
    userId: string,
    check: (folderId: string) => Promise<boolean>,
    make: () => Promise<string>,
    discard: (folderId: string) => Promise<unknown>,
  ): Promise<{ folderId: string; replaced: boolean }>;
  /** the scene's own failures, if any */
  sceneStateOf(sceneId: string): Promise<BackupSceneState | null>;
  /** a scene written: its failures forgotten, and the account's problem (it works again) */
  recordSuccess(userId: string, sceneId: string | null): Promise<void>;
  /**
   * The account's problem, noted only while the account still has the token
   * the job used (`sealed`): a token given meanwhile (turned on again) is
   * neither deleted nor marked. When the jobs try again (null: stopped until
   * turned on again).
   */
  recordProblem(userId: string, problem: DriveProblem, sealed: string): Promise<Date | null>;
  /** one scene's problem: when it is tried again (null: parked at this version) */
  recordSceneProblem(userId: string, scene: { id: string; seq: number }, problem: DriveProblem): Promise<Date | null>;
  /** the token sealed again with the current key (it opened with DRIVE_TOKEN_KEY_PREVIOUS), if it is still the account's */
  resealed(userId: string, before: string, after: string): Promise<void>;
}

type AccountRow = {
  user_id: string;
  backup: "off" | "own";
  sealed_refresh_token: string | null;
  folder_id: string | null;
  error_kind: ProblemKind | null;
  last_error: string | null;
  error_at: Date | null;
  failures: number;
  retry_after: Date | null;
  backup_since: Date | null;
};

const accountFrom = (row: AccountRow): BackupAccount => ({
  userId: row.user_id,
  backup: row.backup,
  sealed: row.sealed_refresh_token,
  folderId: row.folder_id,
  errorKind: row.error_kind,
  lastError: row.last_error,
  errorAt: row.error_at,
  failures: row.failures,
  retryAfter: row.retry_after,
  since: row.backup_since,
});

const UUID = /^[0-9a-f-]{36}$/;

export const accountOf = async (sql: Sql, userId: string): Promise<BackupAccount | null> => {
  if (!UUID.test(userId)) {
    return null;
  }
  const [row] = await sql<AccountRow[]>`select * from drive_accounts where user_id = ${userId}`;
  return row ? accountFrom(row) : null;
};

export const sqlBackupDb = (sql: Sql): BackupDb => ({
  sceneOf: async (sceneId) => {
    if (!UUID.test(sceneId)) {
      return null;
    }
    const [row] = await sql<{ id: string; owner_id: string; seq: number; name: string; trashed: boolean }[]>`
      select id, owner_id, seq, name, trashed_at is not null as trashed from scenes where id = ${sceneId}`;
    return row ? { id: row.id, ownerId: row.owner_id, seq: row.seq, name: row.name, trashed: row.trashed } : null;
  },
  accountOf: (userId) => accountOf(sql, userId),
  fileOf: async (userId, sceneId) => {
    const [row] = await sql<{ drive_file_id: string; pushed_seq: number | null; pushed_md5: string | null; pushed_name: string | null; pushed_trashed: boolean }[]>`
      select drive_file_id, pushed_seq, pushed_md5, pushed_name, pushed_trashed from drive_files
       where user_id = ${userId} and scene_id = ${sceneId} and role = 'backup'`;
    return row ? { driveFileId: row.drive_file_id, pushedSeq: row.pushed_seq, pushedMd5: row.pushed_md5, pushedName: row.pushed_name, pushedTrashed: row.pushed_trashed } : null;
  },
  isImported: async (driveFileId) => (await sql`select 1 from drive_files where drive_file_id = ${driveFileId} and role = 'import'`).length > 0,
  saveFile: async (userId, sceneId, file) => {
    await sql`
      insert into drive_files (user_id, scene_id, drive_file_id, role, pushed_seq, pushed_md5, pushed_name, pushed_trashed, pushed_at)
      values (${userId}, ${sceneId}, ${file.driveFileId}, 'backup', ${file.pushedSeq}, ${file.pushedMd5}, ${file.pushedName}, ${file.pushedTrashed}, now())
      on conflict (user_id, scene_id, role) do update set drive_file_id = excluded.drive_file_id, pushed_seq = excluded.pushed_seq,
        pushed_md5 = excluded.pushed_md5, pushed_name = excluded.pushed_name, pushed_trashed = excluded.pushed_trashed, pushed_at = now()`;
  },
  folder: async (userId, check, make, discard) => {
    const [row] = await sql<{ folder_id: string | null }[]>`select folder_id from drive_accounts where user_id = ${userId}`;
    const before = row?.folder_id ?? null;
    if (before && (await check(before))) {
      return { folderId: before, replaced: false };
    }
    const made = await make(); // Google's call: no row locked meanwhile
    const stored = await sql.begin(async (tx) => {
      const won = await tx`update drive_accounts set folder_id = ${made} where user_id = ${userId} and folder_id is not distinct from ${before} returning 1`;
      if (won.length && before) {
        await tx`delete from drive_files where user_id = ${userId} and role = 'backup'`;
      }
      return won.length > 0;
    });
    if (stored) {
      return { folderId: made, replaced: !!before };
    }
    // another worker stored a folder first: ours goes to the bin, theirs is used
    await discard(made);
    const [now] = await sql<{ folder_id: string | null }[]>`select folder_id from drive_accounts where user_id = ${userId}`;
    if (!now?.folder_id) {
      throw new Error("drive-backup: the account's folder vanished");
    }
    return { folderId: now.folder_id, replaced: !!before };
  },
  sceneStateOf: async (sceneId) => {
    if (!UUID.test(sceneId)) {
      return null;
    }
    const [row] = await sql<{ failures: number; retry_after: Date | null; parked_seq: number | null }[]>`
      select failures, retry_after, parked_seq from drive_backup_scenes where scene_id = ${sceneId}`;
    return row ? { failures: row.failures, retryAfter: row.retry_after, parkedSeq: row.parked_seq } : null;
  },
  recordSuccess: async (userId, sceneId) => {
    if (sceneId) {
      await sql`delete from drive_backup_scenes where scene_id = ${sceneId}`;
    }
    await sql`
      update drive_accounts set error_kind = null, last_error = null, error_at = null, failures = 0, retry_after = null
       where user_id = ${userId} and (failures > 0 or error_kind is not null)`;
  },
  recordProblem: async (userId, problem, sealed) => {
    const [row] = await sql<{ failures: number }[]>`select failures from drive_accounts where user_id = ${userId}`;
    const failures = (row?.failures ?? 0) + 1;
    const stops = STOPS.has(problem.kind);
    const retryAfter = stops ? null : new Date(Date.now() + retryWaitS(failures) * 1_000);
    // a token Google no longer takes (or one without Drive access) is of no use: deleted. Only the token the
    // job used: one given since (turned on again) is the user's new grant and stays, without this problem.
    const noted = await sql`
      update drive_accounts set error_kind = ${problem.kind}, last_error = ${problem.message.slice(0, 500)}, error_at = now(), failures = ${failures},
             retry_after = ${retryAfter}, sealed_refresh_token = case when ${stops} then null else sealed_refresh_token end
       where user_id = ${userId} and sealed_refresh_token = ${sealed}
      returning 1`;
    return noted.length ? retryAfter : new Date(); // not noted: the job goes again now, with the new token
  },
  recordSceneProblem: async (userId, scene, problem) => {
    const [row] = await sql<{ failures: number }[]>`select failures from drive_backup_scenes where scene_id = ${scene.id}`;
    const failures = (row?.failures ?? 0) + 1;
    const parked = failures >= PARK_AFTER;
    const retryAfter = parked ? null : new Date(Date.now() + retryWaitS(failures) * 1_000);
    await sql`
      insert into drive_backup_scenes (scene_id, user_id, failures, error_kind, last_error, error_at, retry_after, parked_seq)
      select ${scene.id}, ${userId}, ${failures}, ${problem.kind}, ${problem.message.slice(0, 500)}, now(), ${retryAfter}, ${parked ? scene.seq : null}
       where exists (select 1 from scenes where id = ${scene.id})
      on conflict (scene_id) do update set failures = excluded.failures, error_kind = excluded.error_kind, last_error = excluded.last_error,
        error_at = excluded.error_at, retry_after = excluded.retry_after, parked_seq = excluded.parked_seq`;
    return retryAfter;
  },
  resealed: async (userId, before, after) => {
    await sql`update drive_accounts set sealed_refresh_token = ${after} where user_id = ${userId} and sealed_refresh_token = ${before}`;
  },
});

// -----------------------------------------------------------------------------
// the setting (./driveBackupApi.ts)
// -----------------------------------------------------------------------------

/** turn on with a (new) sealed token: problems forgotten, waiting jobs due now, the folder and files kept */
export const turnOn = async (sql: Sql, userId: string, sealed: string) => {
  await sql`
    insert into drive_accounts (user_id, sealed_refresh_token, backup, backup_since, updated_at)
    values (${userId}, ${sealed}, 'own', now(), now())
    on conflict (user_id) do update set sealed_refresh_token = excluded.sealed_refresh_token, backup = 'own',
      backup_since = case when drive_accounts.backup = 'own' then drive_accounts.backup_since else now() end,
      error_kind = null, last_error = null, error_at = null, failures = 0, retry_after = null, updated_at = now()`;
  // scenes waiting or parked after their own problems are tried again too
  await sql`delete from drive_backup_scenes where user_id = ${userId}`;
  // jobs waiting after a problem try again now ("Try again now"); a running one is left alone
  await sql`
    update jobs set run_after = now(), attempts = 0 where id in (
      select j.id from jobs j
       where j.kind in ('drive-backup', 'drive-backup-gone') and j.payload->>'user' = ${userId} and j.run_after > now()
       for update skip locked)`;
};

/** turn off: the token deleted, waiting jobs removed (a running one finishes); the files in Drive stay */
export const turnOff = async (sql: Sql, userId: string) => {
  await sql`
    update drive_accounts set backup = 'off', sealed_refresh_token = null, error_kind = null, last_error = null, error_at = null,
           failures = 0, retry_after = null, updated_at = now()
     where user_id = ${userId}`;
  await sql`delete from drive_backup_scenes where user_id = ${userId}`;
  await sql`
    delete from jobs where id in (
      select j.id from jobs j
       where (j.kind = 'drive-backup' and j.payload->>'user' = ${userId}) or (j.kind = 'drive-backup-gone' and j.payload->>'user' = ${userId})
       for update skip locked)`;
};

/** how many of the user's scenes (not in the trash) their backup files hold as they are now, and when the last was written */
export const backupCounts = async (sql: Sql, userId: string) => {
  const [row] = await sql<{ total: number; done: number; last_at: Date | null }[]>`
    select count(*)::int as total,
           count(*) filter (where f.pushed_seq = s.seq and f.pushed_name = s.name and not f.pushed_trashed)::int as done,
           max(f.pushed_at) as last_at
      from scenes s left join drive_files f on f.scene_id = s.id and f.user_id = s.owner_id and f.role = 'backup'
     where s.owner_id = ${userId} and s.trashed_at is null`;
  return { total: row?.total ?? 0, done: row?.done ?? 0, lastAt: row?.last_at ?? null };
};

/** the user's scenes (not in the trash) whose files Drive refused lately: waiting, or parked after the last wait */
export const stuckScenes = async (sql: Sql, userId: string, limit = 20) => {
  const rows = await sql<{ id: string; name: string; error_kind: string | null; last_error: string | null; retry_after: Date | null; parked: boolean }[]>`
    select s.id, s.name, b.error_kind, b.last_error, b.retry_after, b.parked_seq is not null as parked
      from drive_backup_scenes b join scenes s on s.id = b.scene_id
     where b.user_id = ${userId} and s.trashed_at is null
     order by s.name, s.id limit ${limit}`;
  return rows.map((row) => ({ id: row.id, name: row.name, kind: row.error_kind ?? "other", message: row.last_error ?? "", retryAt: row.retry_after, parked: row.parked }));
};

// -----------------------------------------------------------------------------
// the scan: which scenes are due (debounced), as jobs
// -----------------------------------------------------------------------------

/**
 * Jobs for the scenes whose backup file is behind: content changed and quiet
 * for `quietMs` (or the first change not backed up is `maxMs` old), or renamed,
 * or into / out of the trash. Only accounts whose backup is on and not
 * waiting after a problem. A scene with a job already (waiting, running or
 * retrying) gets none, nor one waiting after its own problem or parked at
 * this version. The number of jobs made.
 */
export const scheduleDue = async (sql: Sql, { quietMs, maxMs }: { quietMs: number; maxMs: number }, limit = 500) => {
  const rows = await sql<{ key: string }[]>`
    insert into jobs (kind, key, payload)
    select 'drive-backup', 'drive-backup:' || s.id, jsonb_build_object('scene', s.id::text, 'user', s.owner_id::text)
      from scenes s
      join drive_accounts d on d.user_id = s.owner_id
      left join drive_files f on f.user_id = s.owner_id and f.scene_id = s.id and f.role = 'backup'
     where d.backup = 'own' and d.sealed_refresh_token is not null
       and (d.error_kind is null or d.error_kind not in ('revoked', 'noAccess'))
       and (d.retry_after is null or d.retry_after <= now())
       and (
         (s.trashed_at is null and f.pushed_seq is distinct from s.seq
           and (s.updated_at < now() - ${quietMs} * interval '1 millisecond'
                or coalesce((select min(o.at) from ops o where o.scene_id = s.id and o.seq > coalesce(f.pushed_seq, 0)), s.created_at)
                   < now() - ${maxMs} * interval '1 millisecond'))
         or (f.drive_file_id is not null and (f.pushed_name is distinct from s.name or f.pushed_trashed <> (s.trashed_at is not null)))
       )
       and not exists (select 1 from jobs j where j.key = 'drive-backup:' || s.id)
       and not exists (select 1 from drive_backup_scenes b where b.scene_id = s.id and (b.retry_after > now() or b.parked_seq = s.seq))
     limit ${limit}
    on conflict (key) do nothing
    returning key`;
  return rows.length;
};

/** the scan runs now (the backup was just turned on); never waits for a running scan */
export const wakeScan = async (sql: Sql, key: string) => {
  await sql`update jobs set run_after = now() where id in (select id from jobs where key = ${key} for update skip locked)`;
};
