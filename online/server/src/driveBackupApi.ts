// The Drive backup's setting (behind the Worker's proxy, ./edge.ts says who asks):
//
//   GET    /api/drive/backup   the setting and how far the backup is: {available, backup: "off" | "on", since,
//                              folderUrl, scenes: {total, done}, lastAt, error: {kind, message, at, retryAt} | null,
//                              stuck: [{id, name, kind, message, retryAt, parked}] (scenes whose file Drive refused)}
//   PUT    /api/drive/backup   turn it on (again): the Worker adds the user's Google refresh token, encrypted
//                              for this one request (./driveGrant.ts); sealed here with DRIVE_TOKEN_KEY
//   DELETE /api/drive/backup   turn it off: the token is deleted, waiting jobs removed, the files in Drive stay
//
// The work is done by the jobs container (./driveBackup.ts).

import { requireUser } from "./api";
import { GRANT_HEADER, openGrant } from "./driveGrant";
import { accountOf, backupCounts, stuckScenes, turnOff, turnOn, wakeScan } from "./driveBackupStore";
import { sealToken } from "./driveToken";
import { HttpError, json } from "./http";
import { SCAN_JOB } from "./driveBackup";

import type { IncomingMessage, ServerResponse } from "node:http";

import type { Ctx } from "./api";
import type { EdgeIdentity } from "./edge";
import type { TokenKeys } from "./driveToken";

export type BackupApiCtx = Ctx & {
  edgeSecret: string;
  /** null: DRIVE_TOKEN_KEY isn't set on this server (the backup can't be turned on) */
  tokenKeys: TokenKeys | null;
};

const PATH = "/api/drive/backup";

const folderUrl = (folderId: string | null) => (folderId ? `https://drive.google.com/drive/folders/${encodeURIComponent(folderId)}` : null);

const iso = (date: Date | null) => (date ? date.toISOString() : null);

/** the setting as the Settings view shows it */
export const backupStatus = async (ctx: BackupApiCtx, userId: string) => {
  const account = await accountOf(ctx.sql, userId);
  const on = account?.backup === "own";
  const counts = on ? await backupCounts(ctx.sql, userId) : null;
  const stuck = on ? await stuckScenes(ctx.sql, userId) : [];
  return {
    available: !!ctx.tokenKeys,
    backup: on ? "on" : "off",
    since: iso(account?.since ?? null),
    folderUrl: folderUrl(account?.folderId ?? null),
    scenes: counts ? { total: counts.total, done: counts.done } : null,
    lastAt: iso(counts?.lastAt ?? null),
    error:
      on && account?.errorKind
        ? { kind: account.errorKind, message: account.lastError ?? "", at: iso(account.errorAt), retryAt: iso(account.retryAfter) }
        : null,
    stuck: stuck.map((scene) => ({ ...scene, retryAt: iso(scene.retryAt) })),
  };
};

const turnOnRoute = async (ctx: BackupApiCtx, id: EdgeIdentity, req: IncomingMessage, userId: string) => {
  if (!ctx.tokenKeys) {
    throw new HttpError(503, "The Google Drive backup is not set up on Kurviq's server yet");
  }
  const header = req.headers[GRANT_HEADER];
  const refreshToken = await openGrant(ctx.edgeSecret, { sub: id.user!.sub, value: Array.isArray(header) ? header[0] : header });
  if (!refreshToken) {
    throw new HttpError(400, "Kurviq couldn't take over your Google sign-in: sign in again, then turn the backup on", { needsSignIn: true });
  }
  await turnOn(ctx.sql, userId, sealToken(ctx.tokenKeys, userId, refreshToken));
  await wakeScan(ctx.sql, SCAN_JOB);
};

export const handleDriveBackup = async (ctx: BackupApiCtx, id: EdgeIdentity, req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> => {
  if (url.pathname !== PATH && url.pathname !== `${PATH}/`) {
    return false;
  }
  const me = await requireUser(ctx, id);
  const method = req.method ?? "GET";
  if (method === "PUT") {
    await turnOnRoute(ctx, id, req, me.id);
  } else if (method === "DELETE") {
    await turnOff(ctx.sql, me.id);
  } else if (method !== "GET") {
    throw new HttpError(405, "Not allowed");
  }
  json(res, 200, await backupStatus(ctx, me.id));
  return true;
};
