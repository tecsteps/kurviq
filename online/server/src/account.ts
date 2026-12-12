// The account (phase 7, "Export and delete" and the launch banner):
//
//   GET    /api/account           who I am, what I store, the limits, my agreement to the cloud's privacy terms
//   PUT    /api/account/consent   {version}: I agree to the cloud's privacy terms (the launch banner)
//   GET    /api/account/export    "Download all my scenes": a zip of my scenes (.excalidraw, images
//                                 embedded, comments included; the trash in trash/) and account.json
//   DELETE /api/account           {email}: delete my account (the email typed as confirmation)
//
// Deleting removes at once: the account's rows, the scenes it owns (with
// everyone's access to them), their public snapshots, the sealed Drive token
// and the account's waiting jobs; what lies outside the database (the grant
// at Google, the public snapshots) is tried at once and queued as a job in the
// deletion's transaction, which does it again until it is done (a failure, a
// restart, a snapshot write under way); images no scene uses any more go from R2 a
// day later (files-gc, like any other). Encrypted database
// backups keep it until they expire (15 days). Google Drive files are never
// touched (imported originals and the "Kurviq backup" folder stay). Comments
// it wrote in others' scenes stay there.


import { QUOTA, refreshRoles, requireUser } from "./api";
import {
  accountRow,
  cleanupSteps,
  consentOf,
  deleteAccountRows,
  deletionPlan,
  driveOfAccount,
  imagesLeft,
  isLockTimeout,
  ownedScenes,
  peopleOfOwnScenes,
  queueCleanupSteps,
  setConsent,
  sharedWithAccount,
} from "./accountStore";
import { exportGrants } from "./agents/grants";
import { HttpError, json, logSafe, readJson } from "./http";
import { MAX_IMAGE_BYTES } from "./scenesJson";
import { servedSceneFile } from "./sceneFile";
import { publicKey } from "./publicSnapshot";
import { accountLimits } from "./rateLimit";
import { LIMITS } from "./room/core";
import { forgetUser, loadState, usageOf } from "./store";

import type { CleanupPayload } from "./accountStore";
import type { JobHandler } from "./jobs";
import { ZipNames, ZipWriter } from "./zip";

import type { IncomingMessage, ServerResponse } from "node:http";

import type { Ctx } from "./api";
import type { EdgeIdentity } from "./edge";
import type { UserRow } from "./store";

/** what one account may keep, as the app shows it */
export const limitsOf = () => ({
  scenes: QUOTA.scenes,
  imageBytes: QUOTA.userImageBytes,
  sceneImageBytes: QUOTA.sceneImageBytes,
  imageFileBytes: MAX_IMAGE_BYTES,
  sceneElements: LIMITS.elementsPerScene,
  sceneBytes: LIMITS.sceneBytes,
});

const sendAccount = async (ctx: Ctx, me: UserRow, res: ServerResponse) => {
  const usage = await usageOf(ctx.sql, me.id);
  const consent = await consentOf(ctx.sql, me.id);
  json(res, 200, {
    email: me.email,
    name: me.name,
    usage: { scenes: Number(usage.scenes), imageBytes: Number(usage.bytes) },
    limits: limitsOf(),
    consent: consent ? { at: consent.at.toISOString(), version: consent.version } : null,
  });
};

/** the cloud's privacy terms in force (the app's CLOUD_TERMS_VERSION, scenes-plugin/src/online/account.ts): only these can be agreed to */
export const CLOUD_TERMS_VERSION = "2026-12-11";

const consent = async (ctx: Ctx, me: UserRow, req: IncomingMessage, res: ServerResponse) => {
  const body = await readJson<{ version?: unknown }>(req);
  if (body.version !== CLOUD_TERMS_VERSION) {
    throw new HttpError(400, "These are not the privacy terms in force: reload the page and read them again", { version: CLOUD_TERMS_VERSION });
  }
  const given = await setConsent(ctx.sql, me.id, body.version);
  json(res, 200, { consent: { at: given.at.toISOString(), version: given.version } });
};

/** the download went away (closed, or the connection failed): the export stops */
class ExportGone extends Error {}

/**
 * The archive's bytes to the response, waiting when the connection is slower
 * than the server; a download that went away while waiting ends the wait
 * (and the export) instead of keeping it forever.
 */
export const writerOf = (res: Pick<ServerResponse, "write" | "once" | "off" | "destroyed">) => async (chunk: Uint8Array) => {
  if (res.destroyed) {
    throw new ExportGone("the download went away");
  }
  if (res.write(chunk)) {
    return;
  }
  await new Promise<void>((resolve, reject) => {
    const settle = (gone: boolean) => () => {
      res.off("drain", drained);
      res.off("close", closed);
      res.off("error", closed);
      if (gone) {
        reject(new ExportGone("the download went away"));
      } else {
        resolve();
      }
    };
    const drained = settle(false);
    const closed = settle(true);
    res.once("drain", drained);
    res.once("close", closed);
    res.once("error", closed);
  });
};

/** exports running now: one per account, and at most EXPORTS_AT_ONCE in all (each reads every scene of an account) */
const exporting = new Set<string>();
export const EXPORTS_AT_ONCE = 2;

/** run one export of the account, unless one of it (or too many in all) is running */
export const oneExportAt = async <T>(userId: string, run: () => Promise<T>): Promise<T> => {
  if (exporting.has(userId)) {
    throw new HttpError(429, "Your download is still being made: wait for it to finish");
  }
  if (exporting.size >= EXPORTS_AT_ONCE) {
    throw new HttpError(503, "Kurviq is making other downloads right now: try again in a minute", { busy: true });
  }
  exporting.add(userId);
  try {
    return await run();
  } finally {
    exporting.delete(userId);
  }
};

const iso = (at: Date | null | undefined) => (at ? at.toISOString() : null);

/** the export's name: kurviq-scenes-<date>.zip */
export const exportFileName = (at: Date) => `kurviq-scenes-${at.toISOString().slice(0, 10)}.zip`;

const exportAll = (ctx: Ctx, me: UserRow, res: ServerResponse) =>
  oneExportAt(me.id, async () => {
    accountLimits.check("export", me.id);
    const scenes = await ownedScenes(ctx.sql, me.id);
    const now = new Date();
    res.writeHead(200, {
      "Content-Type": "application/zip",
      "Content-Disposition": `attachment; filename="${exportFileName(now)}"`,
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    });
    try {
      await writeExport(ctx, me, res, scenes, now);
      res.end();
    } catch (error) {
      // the 200 went out: the only honest end is a broken download (never a zip cut short that looks whole)
      res.destroy();
      if (!(error instanceof ExportGone)) {
        console.error("[account] the export failed", error);
      }
    }
  });

const writeExport = async (ctx: Ctx, me: UserRow, res: ServerResponse, scenes: Awaited<ReturnType<typeof ownedScenes>>, now: Date) => {
  const zip = new ZipWriter(writerOf(res));
  const names = new ZipNames();
  const listed = [];
  for (const scene of scenes) {
    if (res.destroyed) {
      throw new ExportGone("the download went away"); // nobody is waiting for the rest
    }
    // one scene at a time (memory): its newest committed state, images embedded, comments in kurviqComments
    const state = await loadState(ctx.sql, scene.id); // NOSONAR S9382: one scene at a time (memory)
    const text = await servedSceneFile(ctx, scene.id, state, scene.name); // NOSONAR S9382: one scene at a time
    const file = names.take(scene.trashed_at ? "trash" : "scenes", scene.name, ".excalidraw");
    await zip.add(file, Buffer.from(text), scene.updated_at); // NOSONAR S9382: the archive's entries in order
    listed.push({ id: scene.id, name: scene.name, file, createdAt: iso(scene.created_at), updatedAt: iso(scene.updated_at), trashedAt: iso(scene.trashed_at), linkAccess: scene.link_access, version: scene.seq });
  }
  const people = await peopleOfOwnScenes(ctx.sql, me.id);
  const account = await accountRow(ctx.sql, me.id);
  const given = await consentOf(ctx.sql, me.id);
  const drive = await driveOfAccount(ctx.sql, me.id);
  const about = {
    exportedAt: now.toISOString(),
    from: "https://kurviq.com",
    account: account && { email: account.email, emailVerified: account.email_verified, name: account.name, picture: account.avatar, createdAt: iso(account.created_at) },
    cloudPrivacyTerms: given && { agreedAt: iso(given.at), version: given.version },
    scenes: listed.map((scene) => ({ ...scene, people: people.filter((person) => person.scene_id === scene.id).map((person) => ({ email: person.email, role: person.role, addedAt: iso(person.created_at) })) })),
    sharedWithMe: await sharedWithAccount(ctx.sql, me.id),
    driveBackup: drive.backup && { on: drive.backup.backup === "own", since: iso(drive.backup.backup_since), folderId: drive.backup.folder_id },
    driveImports: drive.imports.map((row) => ({ name: row.name, driveFileId: row.drive_file_id, status: row.status, detail: row.detail, at: iso(row.at) })),
    // the agents allowed for the account (./agents/grants.ts): name, from where, when, whether without a tab
    agents: await exportGrants(ctx.sql, me.id),
  };
  await zip.add("account.json", Buffer.from(JSON.stringify(about, null, 2)), now);
  await zip.finish();
};

/** the address typed as confirmation is the account's (case and spaces don't count) */
export const confirmsAccount = (typed: unknown, email: string) => typeof typed === "string" && typed.trim().toLowerCase() === email.trim().toLowerCase();

/** the account routes' context: `revokeGrant` reads the account's grant at Google before a deletion, its answer revokes it after (./signIn.ts grantRevokerOf) */
export type AccountCtx = Ctx & {
  revokeGrant?: (userId: string) => Promise<() => Promise<boolean>>;
  /** the account is gone: its server tab stops (./agents/serverTabs.ts; its agent grants went with its row) */
  accountDeleted?: (userId: string) => void;
  snapshots?: Ctx["snapshots"] & { removeSnapshot?: (sceneId: string) => Promise<void> };
};

/**
 * One cleanup step after the account's rows are gone: a failure is logged and
 * noted, the next steps still run (the deletion is committed either way).
 */
const cleanup = async (failed: string[], step: string, work: () => Promise<unknown>) => {
  try {
    await work();
  } catch (error) {
    failed.push(step);
    console.error(`[account] deletion: ${step} failed: ${logSafe((error as Error).message ?? error, 300)}`);
  }
};

/**
 * A deleted scene's public snapshot removed: in the snapshots' one-write-per-
 * scene line when there is one (a write under way finishes first, then the
 * object goes: ./publicSnapshot.ts removeSnapshot), else directly. The
 * cleanup job removes it again later in any case.
 */
const removeSnapshot = async (ctx: AccountCtx, sceneId: string) => {
  if (ctx.snapshots?.removeSnapshot) {
    await ctx.snapshots.removeSnapshot(sceneId);
  } else {
    await ctx.blobs.remove(publicKey(sceneId));
  }
};

/**
 * A job a deletion queued (../accountStore.ts queueCleanup), in the jobs
 * container: one step, a public snapshot removed or a grant revoked at Google
 * (`revoke`: ./signIn.ts revokeSealedGrant, false or an error: not done).
 * A failing step fails only its own job: it is tried again later
 * (./jobs.ts), the other steps go on; one that keeps failing shows in
 * /api/health (./health.ts). A job queued before with several steps is split
 * into one job per step first.
 */
export const accountCleanupJob =
  (revoke: (grant: { id: string; sealed: string }) => Promise<boolean>): JobHandler =>
  async ({ sql, blobs }, payload: Partial<CleanupPayload>) => {
    if (cleanupSteps(payload).length > 1) {
      await queueCleanupSteps(sql, payload, new Date());
      return;
    }
    // one step left (split above): a snapshot or a grant
    const [sceneId] = payload.snapshots ?? [];
    if (sceneId) {
      await blobs.remove(publicKey(sceneId));
    }
    const [grant] = payload.grants ?? [];
    if (grant && !(await revoke(grant))) {
      throw new Error("Google didn't take the revocation: tried again later");
    }
  };

/** delete the account now (see the top); what was removed */
export const deleteAccount = async (ctx: AccountCtx, me: UserRow) => {
  const plan = await deletionPlan(ctx.sql, me.id);
  // the sessions (SERVER_STATE on) go with the account: the grant they hold is read first, revoked at the end
  const revokeGrant = await ctx.revokeGrant?.(me.id);
  // the rooms close first (nothing more lands), and again after (a tab that came back in between)
  for (const scene of plan.scenes) {
    ctx.rooms.drop(scene.id, "This scene was deleted");
  }
  let sub: string | null;
  try {
    sub = await deleteAccountRows(ctx.sql, me.id);
  } catch (error) {
    if (isLockTimeout(error)) {
      throw new HttpError(503, "Kurviq is busy with your account right now (a backup is being written). Try again in a minute.", { busy: true });
    }
    throw error;
  }
  // deleted: from here on every step runs, whatever an earlier one did (security first: access, sockets, the grant)
  if (sub) {
    forgetUser(sub);
  }
  // its tabs in any scene (others' too, link access included) stop for good (4403 is final in the app)
  ctx.rooms.closeUser(me.id, 4403, "This account was deleted");
  ctx.accountDeleted?.(me.id);
  const failed: string[] = [];
  for (const scene of plan.scenes) {
    ctx.rooms.drop(scene.id, "This scene was deleted");
  }
  // its open tabs in others' scenes: closed (it isn't a member any more)
  for (const sceneId of plan.memberOf) {
    await cleanup(failed, "closing its tabs in others' scenes", () => refreshRoles(ctx, sceneId)); // NOSONAR S9382: few scenes, one at a time
  }
  let revoked = false;
  await cleanup(failed, "revoking the grant at Google", async () => {
    revoked = revokeGrant ? await revokeGrant() : false;
  });
  for (const scene of plan.scenes.filter((one) => one.public)) {
    await cleanup(failed, "removing a public snapshot", () => removeSnapshot(ctx, scene.id)); // NOSONAR S9382: one object at a time
  }
  // images no scene uses now: removed from R2 by files-gc a day later (another account storing the same bytes meanwhile keeps them)
  let images = 0;
  await cleanup(failed, "counting its images", async () => {
    images = await imagesLeft(ctx.sql, plan.files);
  });
  return { scenes: plan.scenes.length, images, revoked, ...(failed.length ? { cleanupFailed: failed } : {}) };
};

const removeAccount = async (ctx: AccountCtx, me: UserRow, req: IncomingMessage, res: ServerResponse) => {
  accountLimits.check("deleteAccount", me.id);
  const body = await readJson<{ email?: unknown }>(req);
  if (!confirmsAccount(body.email, me.email)) {
    throw new HttpError(400, "Type your account's email address to confirm", { confirm: true });
  }
  const removed = await deleteAccount(ctx, me);
  console.log(`[account] deleted an account: ${removed.scenes} scenes, ${removed.images} images${removed.revoked ? ", grant revoked at Google" : ""}${removed.cleanupFailed ? ", cleanup incomplete (logged above)" : ""}`); // no id, no address in the log
  json(res, 200, { deleted: true, ...removed });
};

export const handleAccount = async (ctx: AccountCtx, id: EdgeIdentity, req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> => {
  const path = url.pathname.replace(/\/$/, "");
  if (path !== "/api/account" && !path.startsWith("/api/account/")) {
    return false;
  }
  const me = await requireUser(ctx, id);
  const route = `${req.method ?? "GET"} ${path}`;
  switch (route) {
    case "GET /api/account":
      await sendAccount(ctx, me, res);
      return true;
    case "PUT /api/account/consent":
      await consent(ctx, me, req, res);
      return true;
    case "GET /api/account/export":
      await exportAll(ctx, me, res);
      return true;
    case "DELETE /api/account":
      await removeAccount(ctx, me, req, res);
      return true;
    default:
      throw new HttpError(path === "/api/account" || ["/api/account/consent", "/api/account/export"].includes(path) ? 405 : 404, "Not allowed");
  }
};
