// The Drive backup's place in the server's process (./main.ts): its route in
// the app, its jobs in the jobs container, its exit check on the command line.
// Without DRIVE_TOKEN_KEY (and, for the jobs, GOOGLE_CLIENT_ID and
// GOOGLE_CLIENT_SECRET) the backup is simply not available.

import { checkBackups } from "./driveBackupCheck";
import { backupDepsOf, startDriveBackup } from "./driveBackup";
import { handleDriveBackup } from "./driveBackupApi";
import { tokenKeysOf } from "./driveToken";

import type { IncomingMessage, ServerResponse } from "node:http";

import type { Ctx } from "./api";
import type { Config } from "./config";
import type { Sql } from "./db";
import type { BackupSettings } from "./driveBackup";
import type { EdgeIdentity } from "./edge";
import type { BlobStore } from "./r2";

const keysOf = (config: Config) => (config.driveTokenKey ? tokenKeysOf(config.driveTokenKey, config.driveTokenKeyPrevious) : null);

/** what the jobs need to write to Drive (null: not configured) */
export const backupSettingsOf = (config: Config): BackupSettings | null => {
  const keys = keysOf(config);
  if (!keys || !config.googleClientId || !config.googleClientSecret) {
    return null;
  }
  return { keys, google: { apiBase: config.googleApiBase, clientId: config.googleClientId, clientSecret: config.googleClientSecret } };
};

/** the jobs container: the backup's jobs, if configured */
export const driveBackupJobs = async (sql: Sql, config: Config) => {
  const settings = backupSettingsOf(config);
  if (!settings) {
    console.log("[drive-backup] not configured (DRIVE_TOKEN_KEY, GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET): no backups to Drive");
    return;
  }
  await startDriveBackup(sql, settings);
};

/** the app: GET / PUT / DELETE /api/drive/backup */
export const driveBackupRoute = (ctx: Ctx, config: Config) => {
  const backupCtx = { ...ctx, edgeSecret: config.edgeSecret, tokenKeys: keysOf(config) };
  return (id: EdgeIdentity, req: IncomingMessage, res: ServerResponse, url: URL) => handleDriveBackup(backupCtx, id, req, res, url);
};

/** node server.mjs --drive-backup-check [email]: the exit code (0: every file equals its scene) */
export const driveBackupCheckCli = async (sql: Sql, blobs: BlobStore, config: Config, argv: string[]) => {
  const settings = backupSettingsOf(config);
  if (!settings) {
    console.error("[drive-backup] not configured: DRIVE_TOKEN_KEY, GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET are needed");
    return 2;
  }
  const at = argv.indexOf("--drive-backup-check");
  const email = argv[at + 1] && !argv[at + 1].startsWith("--") ? argv[at + 1] : null;
  return (await checkBackups(sql, blobs, backupDepsOf(sql, blobs, settings), email)) ? 0 : 1;
};
