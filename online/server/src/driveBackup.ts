// The Drive backup (phase 5; specs/2026-12-10-cloud-scenes-concept.html,
// "Drive backup & import"): each user who turned it on gets their own cloud
// scenes written as .excalidraw files (today's file format: comments as
// kurviqComments, images embedded) into a folder "Kurviq backup" in their
// Google Drive. One way: Drive is never read back, imported originals are
// never written.
//
// It runs in the jobs container only (KURVIQ_ROLE=jobs), never in the process
// carrying the sockets:
//   drive-backup-scan   every 30 s: makes a job per scene that is due (changed
//                       and quiet for 2 min, or 14 min after its first change
//                       not backed up; renamed; into or out of the trash)
//   drive-backup        one scene: writes, renames or bins its file
//   drive-backup-gone   a scene deleted for good: its file to Drive's bin
//                       (made by a trigger, migrations/004_drive_backup.sql)
// Idempotent: drive_files (role 'backup') holds what each file got last
// (seq, MD5, name, bin); a job with nothing to do does nothing, and a file
// made but not noted (a crash in between) is found again by its
// appProperties instead of made twice. Failures of the account (Drive full,
// Google away, Kurviq's own setup) are noted on the account; a file Drive
// refuses is that scene's own failure (drive_backup_scenes), so the other
// scenes go on. Both are tried again with a growing wait (1 min … 6 h); a
// scene still failing after that is parked until it changes. All of it is
// shown in Settings. A revoked token or missing Drive access stops the backup
// until the user turns it on again; a token that doesn't open with
// DRIVE_TOKEN_KEY is the operator's problem: kept, logged, tried again.

import { accessToken, driveOf } from "./driveClient";
import { backupFileName, DriveProblem, md5Hex, planBackup, SCENE_KINDS, timingOf } from "./driveBackupRules";
import { backupActive, scheduleDue, sqlBackupDb } from "./driveBackupStore";
import { openTokenWith, sealToken } from "./driveToken";
import { registerJob, scheduleJob } from "./jobs";
import { renderSceneFile } from "./sceneFile";
import { loadState } from "./store";
import { logSafe } from "./http";
import { countStat } from "./stats";

import type { Sql } from "./db";
import type { Drive, GoogleApp } from "./driveClient";
import type { BackupFile, BackupPlan, BackupTiming } from "./driveBackupRules";
import type { BackupAccount, BackupDb, BackupSceneRow } from "./driveBackupStore";
import type { TokenKeys } from "./driveToken";
import type { JobCtx } from "./jobs";
import type { BlobStore } from "./r2";

export const SCAN_JOB = "drive-backup-scan";
export const SCENE_JOB = "drive-backup";
export const GONE_JOB = "drive-backup-gone";

/** a scene's file as the backup writes it: the same as GET /api/scenes/<id> (./api.ts) */
export const renderScene = async (sql: Sql, blobs: BlobStore, scene: Pick<BackupSceneRow, "id" | "name">) => {
  const state = await loadState(sql, scene.id);
  return { ...(await renderSceneFile({ sql, blobs }, scene.id, state, scene.name)), seq: state.seq };
};

/** the backup's render: a scene whose images Kurviq doesn't all have is not backed up (a failed attempt of the scene, tried again later) */
export const completeScene = async (sql: Sql, blobs: BlobStore, scene: Pick<BackupSceneRow, "id" | "name">) => {
  const { text, seq, missing } = await renderScene(sql, blobs, scene);
  if (missing.length) {
    throw new DriveProblem("other", `${missing.length} image${missing.length === 1 ? "" : "s"} of this scene ${missing.length === 1 ? "is" : "are"} missing in Kurviq's storage (${missing.slice(0, 3).join(", ")})`);
  }
  return { text, seq };
};

/** what a backup job needs: the rows, a Drive with the account's token, the scene's file */
export type BackupDeps = {
  db: BackupDb;
  /** Drive calls for an account (`fresh`: not the cached access token) */
  driveFor(account: BackupAccount & { sealed: string }, fresh: boolean): Promise<Drive>;
  render(scene: BackupSceneRow): Promise<{ text: string; seq: number }>;
};

/** the work with the account's Drive; a 401 once more with a new access token (an old one may have been revoked) */
const withDrive = async <T>(deps: BackupDeps, account: BackupAccount & { sealed: string }, work: (drive: Drive) => Promise<T>): Promise<T> => {
  try {
    return await work(await deps.driveFor(account, false));
  } catch (error) {
    if (error instanceof DriveProblem && error.status === 401) {
      return work(await deps.driveFor(account, true));
    }
    throw error;
  }
};

type Target = { account: BackupAccount & { sealed: string }; scene: BackupSceneRow; file: Awaited<ReturnType<BackupDb["fileOf"]>> };

/** never an imported original (they are only read, ever) */
const refuseImported = async (deps: BackupDeps, driveFileId: string) => {
  if (await deps.db.isImported(driveFileId)) {
    throw new Error(`backup: ${driveFileId} is an imported original, never written`);
  }
};

/**
 * What was written, noted. A scene deleted for good meanwhile can't be noted
 * (its rows are gone, and the trigger that bins its file found none, or found
 * the file before this write took it out of the bin): the file goes to the
 * bin here, so no backup of a deleted scene stays.
 */
const noteWritten = async (deps: BackupDeps, drive: Drive, { account, scene }: Target, file: BackupFile & { pushedMd5: string | null }) => {
  try {
    await deps.db.saveFile(account.userId, scene.id, file);
  } catch (error) {
    if (await deps.db.sceneOf(scene.id)) {
      throw error;
    }
    if (!file.pushedTrashed) {
      await drive.setMeta(file.driveFileId, { trashed: true });
    }
  }
};

/** write the scene's content into its file (update, else find it again, else make it) */
const writeContent = async (deps: BackupDeps, drive: Drive, target: Target) => {
  const { account, scene, file } = target;
  const { folderId, replaced } = await deps.db.folder(account.userId, drive.folderUsable, drive.makeFolder, (id) => drive.setMeta(id, { trashed: true }));
  const known = replaced ? null : file;
  const { text, seq } = await deps.render(scene);
  const md5 = md5Hex(text);
  const name = backupFileName(scene.name);
  const noted = { pushedSeq: seq, pushedMd5: md5, pushedName: scene.name, pushedTrashed: false };
  if (known && known.pushedMd5 === md5 && known.pushedName === scene.name && !known.pushedTrashed) {
    // the same bytes (a change that doesn't show in the file): only noted
    await noteWritten(deps, drive, target, { driveFileId: known.driveFileId, ...noted });
    return;
  }
  const existing = known?.driveFileId ?? (await drive.findFile(folderId, scene.id));
  if (existing) {
    await refuseImported(deps, existing);
  }
  const written = (existing && (await drive.updateFile(existing, name, text))) || (await drive.createFile(folderId, scene.id, name, text));
  countStat("backups");
  await noteWritten(deps, drive, target, { driveFileId: written.id, ...noted });
};

/** rename the file, or move it into / out of Drive's bin; a file gone meanwhile is made again (or, binned, forgotten) */
const writeMeta = async (deps: BackupDeps, drive: Drive, target: Target, plan: Extract<BackupPlan, { kind: "meta" }>) => {
  const { file } = target;
  await refuseImported(deps, file!.driveFileId);
  const done = await drive.setMeta(file!.driveFileId, { name: backupFileName(plan.name), trashed: plan.trashed });
  if (done || plan.trashed) {
    await noteWritten(deps, drive, target, { ...file!, pushedName: plan.name, pushedTrashed: plan.trashed });
    return;
  }
  await writeContent(deps, drive, { ...target, file: null });
};

/**
 * A problem with Google: one scene's (its file refused) noted on the scene,
 * the others on the account. When to try again (none: stopped, or the scene
 * parked; a file of a deleted scene that Drive refuses is given up).
 */
const noteProblem = async (deps: BackupDeps, account: BackupAccount & { sealed: string }, error: unknown, scene: BackupSceneRow | null) => {
  if (!(error instanceof DriveProblem)) {
    throw error; // a bug: the jobs table retries it, its message is logged there
  }
  let again: Date | null = null;
  let after = " (stopped until turned on again)";
  if (SCENE_KINDS.has(error.kind)) {
    again = scene ? await deps.db.recordSceneProblem(account.userId, scene, error) : null;
    after = scene ? " (the scene is parked until it changes)" : " (given up)";
  } else {
    again = await deps.db.recordProblem(account.userId, error, account.sealed);
  }
  const where = scene ? ` scene ${scene.id}` : "";
  const next = again ? ` (again at ${again.toISOString()})` : after;
  console.warn(`[drive-backup] ${error.kind}${where}: ${logSafe(error.message, 300)}${next}`);
  return again ? { again } : undefined;
};

/** the scene waits after its own problem (its date), or is parked at this version (true); false: go on */
const sceneWaits = async (deps: BackupDeps, scene: BackupSceneRow): Promise<Date | boolean> => {
  const state = await deps.db.sceneStateOf(scene.id);
  if (state?.parkedSeq === scene.seq) {
    return true;
  }
  return state?.retryAfter && state.retryAfter.getTime() > Date.now() ? state.retryAfter : false;
};

/** the job "drive-backup" for one scene */
export const backupScene = async (deps: BackupDeps, sceneId: string): Promise<void | { again: Date }> => {
  const scene = await deps.db.sceneOf(sceneId);
  const account = scene ? await deps.db.accountOf(scene.ownerId) : null;
  if (!scene || !backupActive(account)) {
    return; // deleted, or the backup is off or stopped: nothing to do
  }
  if (account.retryAfter && account.retryAfter.getTime() > Date.now()) {
    return { again: account.retryAfter }; // the account waits after a problem
  }
  const waits = await sceneWaits(deps, scene);
  if (waits !== false) {
    return waits === true ? undefined : { again: waits };
  }
  const file = await deps.db.fileOf(account.userId, scene.id);
  const plan = planBackup(scene, file);
  if (plan.kind === "none") {
    return;
  }
  try {
    await withDrive(deps, account, (drive) => (plan.kind === "content" ? writeContent(deps, drive, { account, scene, file }) : writeMeta(deps, drive, { account, scene, file }, plan)));
    await deps.db.recordSuccess(account.userId, scene.id);
  } catch (error) {
    return noteProblem(deps, account, error, scene);
  }
};

/** the job "drive-backup-gone": a deleted scene's file to Drive's bin */
export const trashGone = async (deps: BackupDeps, { user, file }: { user: string; file: string }): Promise<void | { again: Date }> => {
  const account = await deps.db.accountOf(user);
  if (!backupActive(account)) {
    return;
  }
  if (account.retryAfter && account.retryAfter.getTime() > Date.now()) {
    return { again: account.retryAfter };
  }
  try {
    await refuseImported(deps, file);
    await withDrive(deps, account, (drive) => drive.setMeta(file, { trashed: true }));
  } catch (error) {
    return noteProblem(deps, account, error, null);
  }
};

// -----------------------------------------------------------------------------
// in the jobs container
// -----------------------------------------------------------------------------

export type BackupSettings = { keys: TokenKeys; google: GoogleApp; timing?: BackupTiming };

/** access tokens of this process, per account (an hour each; never stored, never logged) */
const accessCache = new Map<string, { sealed: string; token: string; expiresAt: number }>();

export const backupDepsOf = (sql: Sql, blobs: BlobStore, settings: BackupSettings): BackupDeps => driveDepsOf(sqlBackupDb(sql), (scene) => completeScene(sql, blobs, scene), settings);

/**
 * The deps over a database: `driveFor` opens the account's sealed token
 * (sealing it again with the current key after a rotation, which updates
 * `account.sealed` for the rest of the job) and keeps access tokens in memory.
 */
export const driveDepsOf = (db: BackupDb, render: BackupDeps["render"], { keys, google }: BackupSettings): BackupDeps => ({
  db,
  render,
  driveFor: async (account, fresh) => {
    const cached = accessCache.get(account.userId);
    if (!fresh && cached?.sealed === account.sealed && cached.expiresAt - Date.now() > 5 * 60_000) {
      return driveOf(google, cached.token);
    }
    accessCache.delete(account.userId);
    const opened = openTokenWith(keys, account.userId, account.sealed);
    if (!opened) {
      // Kurviq's setup, not the user's grant: the token is kept and tried again (DRIVE_TOKEN_KEY changed
      // without DRIVE_TOKEN_KEY_PREVIOUS?). Never deleted: the right key opens it again.
      throw new DriveProblem("server", "The stored Google sign-in doesn't open with this server's DRIVE_TOKEN_KEY (or DRIVE_TOKEN_KEY_PREVIOUS)");
    }
    if (opened.previous) {
      // sealed before a key rotation: sealed again with the current key (the account's row, if still this token)
      const resealed = sealToken(keys, account.userId, opened.token);
      await db.resealed(account.userId, account.sealed, resealed);
      account.sealed = resealed;
    }
    const access = await accessToken(google, opened.token);
    accessCache.set(account.userId, { sealed: account.sealed, ...access });
    return driveOf(google, access.token);
  },
});

/** register the backup's jobs and make sure the scan is scheduled (on start of the jobs container) */
export const startDriveBackup = async (sql: Sql, settings: BackupSettings) => {
  const timing = settings.timing ?? timingOf(process.env);
  const depsOf = (ctx: JobCtx) => backupDepsOf(ctx.sql, ctx.blobs, settings);
  registerJob(SCAN_JOB, async (ctx) => {
    await scheduleDue(ctx.sql, timing);
    return { again: new Date(Date.now() + timing.scanMs) };
  });
  registerJob(SCENE_JOB, (ctx, payload) => backupScene(depsOf(ctx), String(payload?.scene ?? "")));
  registerJob(GONE_JOB, (ctx, payload) => trashGone(depsOf(ctx), { user: String(payload?.user ?? ""), file: String(payload?.file ?? "") }));
  const [row] = await sql`select 1 from jobs where key = ${SCAN_JOB}`;
  if (!row) {
    await scheduleJob(sql, { kind: SCAN_JOB, key: SCAN_JOB });
  }
  console.log(`[drive-backup] on (quiet ${timing.quietMs / 1_000} s, at most ${timing.maxMs / 1_000} s, scan every ${timing.scanMs / 1_000} s)`);
};
