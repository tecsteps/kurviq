// The Drive backup's rules, without I/O (./driveBackup.ts does the work):
// what a scene's backup file needs, what Google's answers mean, how long to
// wait after a failure, the multipart body of an upload.

import { createHash } from "node:crypto";

/** the folder in the user's Drive the backup writes to (a new one: imported originals are never written) */
export const FOLDER_NAME = "Kurviq backup";
export const FOLDER_MIME = "application/vnd.google-apps.folder";
/** the scene file's type in Drive (the same as the Drive home's scene files) */
export const SCENE_MIME = "application/vnd.excalidraw+json";
export const DESCRIPTION = "Backup from Kurviq. Changes here are overwritten.";
/** appProperties of backup files: the import never offers them, the backup finds its own file again */
export const BACKUP_PROPERTY = "kurviq";
export const BACKUP_VALUE = "backup";
export const SCENE_PROPERTY = "kurviqScene";

export const backupFileName = (sceneName: string) => `${sceneName}.excalidraw`;

/** the MD5 Google Drive gives a file (md5Checksum): only compared with it, never used for security */
export const md5Hex = (text: string | Uint8Array) => createHash("md5").update(text).digest("hex"); // NOSONAR S4790: compared with Google Drive's md5Checksum, not used for security

// -----------------------------------------------------------------------------
// what a scene's backup file needs
// -----------------------------------------------------------------------------

export type BackupScene = { seq: number; name: string; trashed: boolean };
export type BackupFile = { driveFileId: string; pushedSeq: number | null; pushedName: string | null; pushedTrashed: boolean };

export type BackupPlan =
  /** nothing to do: the file is what the scene is */
  | { kind: "none" }
  /** write the scene's content (and name, out of the bin): update the file, or make it */
  | { kind: "content" }
  /** only rename the file or move it into / out of Drive's bin */
  | { kind: "meta"; name: string; trashed: boolean };

export const planBackup = (scene: BackupScene, file: BackupFile | null): BackupPlan => {
  if (scene.trashed) {
    // a scene in the trash: its file goes to Drive's bin (never made for a scene that never had one)
    return file?.pushedTrashed === false ? { kind: "meta", name: scene.name, trashed: true } : { kind: "none" };
  }
  if (!file || file.pushedSeq !== scene.seq) {
    return { kind: "content" };
  }
  if (file.pushedName !== scene.name || file.pushedTrashed) {
    return { kind: "meta", name: scene.name, trashed: false };
  }
  return { kind: "none" };
};

// -----------------------------------------------------------------------------
// Google's answers
// -----------------------------------------------------------------------------

/**
 * Why a backup failed, as the user sees it:
 *   revoked     Google no longer accepts the grant (access removed, signed out everywhere): stops until turned on again
 *   noAccess    the grant lacks drive.file (Drive access unticked): stops until turned on again
 *   quota       the user's Drive is full: tried again later
 *   unreachable Google's 5xx, a timeout, no network: tried again later
 *   busy        Google's rate limits: tried again later
 *   server      Kurviq's own setup (DRIVE_TOKEN_KEY doesn't open the stored token, Google refuses
 *               Kurviq's OAuth client): tried again later, the token is kept, the operator is told in the log
 *   other       anything else (one scene's file refused, e.g. too big): that scene waits and tries
 *               again later; after the last wait it is parked until it changes or the user says "Try again now"
 */
export type ProblemKind = "revoked" | "noAccess" | "quota" | "unreachable" | "busy" | "server" | "other";

/** kinds that stop the backup until the user turns it on again (no retries; the token is deleted) */
export const STOPS = new Set<ProblemKind>(["revoked", "noAccess"]);

/** kinds that are one scene's problem (the account goes on with its other scenes) */
export const SCENE_KINDS = new Set<ProblemKind>(["other"]);

/** after this many failures in a row a scene is parked (no more tries until it changes, or "Try again now") */
export const PARK_AFTER = 7;

export class DriveProblem extends Error {
  constructor(
    readonly kind: ProblemKind,
    message: string,
    readonly status = 0,
  ) {
    super(message);
  }
}

const reasonsOf = (body: unknown): string[] => {
  const errors = (body as { error?: { errors?: { reason?: unknown }[] } } | null)?.error?.errors;
  return Array.isArray(errors) ? errors.map((error) => (typeof error?.reason === "string" ? error.reason : "")) : [];
};

const messageOf = (body: unknown, status: number) => {
  const error = (body as { error?: unknown; error_description?: unknown } | null) ?? {};
  if (typeof error.error === "object" && error.error && typeof (error.error as { message?: unknown }).message === "string") {
    return String((error.error as { message: string }).message).slice(0, 300);
  }
  if (typeof error.error_description === "string") {
    return error.error_description.slice(0, 300);
  }
  return `Google answered ${status}`;
};

const QUOTA_REASONS = new Set(["storageQuotaExceeded", "quotaExceeded", "teamDriveFileLimitExceeded"]);
const BUSY_REASONS = new Set(["rateLimitExceeded", "userRateLimitExceeded", "sharingRateLimitExceeded"]);

/** what a Drive API error answer means (not for 404: the caller knows what was gone) */
export const driveProblemOf = (status: number, body: unknown): DriveProblem => {
  const reasons = reasonsOf(body);
  const message = messageOf(body, status);
  if (status === 401) {
    return new DriveProblem("revoked", message, status);
  }
  if (reasons.some((reason) => QUOTA_REASONS.has(reason))) {
    return new DriveProblem("quota", message, status);
  }
  if (status === 429 || reasons.some((reason) => BUSY_REASONS.has(reason))) {
    return new DriveProblem("busy", message, status);
  }
  if (status === 403 && reasons.includes("insufficientPermissions")) {
    return new DriveProblem("noAccess", message, status);
  }
  if (status >= 500 || status === 0) {
    return new DriveProblem("unreachable", message, status);
  }
  return new DriveProblem("other", message, status);
};

/** what an answer of Google's token endpoint (refresh) means */
export const tokenProblemOf = (status: number, body: unknown): DriveProblem => {
  const code = (body as { error?: unknown } | null)?.error;
  if (code === "invalid_grant") {
    return new DriveProblem("revoked", messageOf(body, status), status);
  }
  if (status >= 500 || status === 0) {
    return new DriveProblem("unreachable", messageOf(body, status), status);
  }
  // invalid_client and the like: Kurviq's own settings (GOOGLE_CLIENT_ID / _SECRET), tried again
  return new DriveProblem("server", messageOf(body, status), status);
};

/** waits after 1, 2, 3, … failures in a row (seconds): 1 min, 5 min, 15 min, 1 h, 3 h, then 6 h */
export const RETRY_WAITS_S = [60, 300, 900, 3_600, 3 * 3_600, 6 * 3_600];

export const retryWaitS = (failures: number) => RETRY_WAITS_S[Math.min(Math.max(failures, 1), RETRY_WAITS_S.length) - 1];

// -----------------------------------------------------------------------------
// timing: debounced after changes
// -----------------------------------------------------------------------------

export type BackupTiming = {
  /** a scene is written once it had no change for this long */
  quietMs: number;
  /** … or at the latest this long after its first change not backed up yet */
  maxMs: number;
  /** how often the jobs look for scenes that are due */
  scanMs: number;
};

/** the defaults (2 min quiet, 14 min at most, scan every 30 s: within 15 min of an edit); tests set shorter ones */
export const timingOf = (env: Record<string, string | undefined>): BackupTiming => {
  const seconds = (name: string, fallback: number) => {
    const value = Number(env[name]);
    return Number.isFinite(value) && value > 0 ? value * 1_000 : fallback * 1_000;
  };
  return { quietMs: seconds("DRIVE_BACKUP_QUIET_S", 120), maxMs: seconds("DRIVE_BACKUP_MAX_S", 840), scanMs: seconds("DRIVE_BACKUP_SCAN_S", 30) };
};

// -----------------------------------------------------------------------------
// uploads
// -----------------------------------------------------------------------------

/** a multipart/related body: the metadata (JSON), then the content */
export const multipartBody = (metadata: Record<string, unknown>, content: string, boundary: string, contentType = SCENE_MIME) => ({
  contentType: `multipart/related; boundary=${boundary}`,
  body:
    `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(metadata)}\r\n` +
    `--${boundary}\r\nContent-Type: ${contentType}\r\n\r\n${content}\r\n--${boundary}--`,
});

/** the query that finds a scene's backup file in the folder (after a crash between Drive's answer and the database) */
export const findQuery = (folderId: string, sceneId: string) =>
  `'${folderId.replaceAll(/[^\w-]/g, "")}' in parents and appProperties has { key='${SCENE_PROPERTY}' and value='${sceneId.replaceAll(/[^\w-]/g, "")}' }`;
