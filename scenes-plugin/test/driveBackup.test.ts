// The Drive backup (phase 5): the refresh token's way from the Worker to the
// server (grant, sealing at rest), the backup's rules, Google's answers, the
// jobs against an in-memory database and a fake Drive, the exit check's
// verdicts, the Worker's handover and the tab's helpers.
import { describe, expect, it, vi } from "vitest";

import { openGrant, sealGrant, GRANT_MAX_AGE_MS } from "../../online/server/src/driveGrant";
import { openToken, openTokenWith, sealToken, tokenKeysOf } from "../../online/server/src/driveToken";
import {
  DriveProblem,
  backupFileName,
  driveProblemOf,
  findQuery,
  md5Hex,
  PARK_AFTER,
  multipartBody,
  planBackup,
  retryWaitS,
  timingOf,
  tokenProblemOf,
} from "../../online/server/src/driveBackupRules";
import { accessToken, driveOf, MULTIPART_MAX_BYTES, tokenUrlOf } from "../../online/server/src/driveClient";
import { backupScene, driveDepsOf, trashGone } from "../../online/server/src/driveBackup";
import { backupActive } from "../../online/server/src/driveBackupStore";
import { verdictOf } from "../../online/server/src/driveBackupCheck";
import { checkedOwnership, googleFileAnswer } from "../../online/server/src/googleDrive";
import { backupGrant } from "../../online/worker/driveBackup";
import { seal } from "../../online/worker/auth";
import { backupApi, listNotice, problemText, progressText, searchWithSettings, settingsOpenIn, stopsBackup, stuckText } from "../src/online/driveBackup";

import type { BackupDeps } from "../../online/server/src/driveBackup";
import type { BackupAccount, BackupDb, BackupSceneRow, BackupSceneState } from "../../online/server/src/driveBackupStore";
import type { BackupFile } from "../../online/server/src/driveBackupRules";
import type { Drive } from "../../online/server/src/driveClient";

const SECRET = "edge-secret-for-tests";
const KEY = Buffer.alloc(32, 7).toString("base64");
const OTHER_KEY = Buffer.alloc(32, 9).toString("base64");

describe("the grant (Worker → server)", () => {
  it("carries the refresh token for this user, for two minutes", async () => {
    const value = await sealGrant(SECRET, { sub: "sub-1", refreshToken: "1//refresh", now: 1_000_000 });
    expect(value).not.toContain("refresh");
    expect(await openGrant(SECRET, { sub: "sub-1", value, now: 1_000_000 + GRANT_MAX_AGE_MS })).toBe("1//refresh");
  });

  it("is refused for another user, too late, with another secret, or changed", async () => {
    const value = await sealGrant(SECRET, { sub: "sub-1", refreshToken: "1//refresh", now: 1_000_000 });
    expect(await openGrant(SECRET, { sub: "sub-2", value, now: 1_000_000 })).toBeNull();
    expect(await openGrant(SECRET, { sub: "sub-1", value, now: 1_000_000 + GRANT_MAX_AGE_MS + 1 })).toBeNull();
    expect(await openGrant("another-secret", { sub: "sub-1", value, now: 1_000_000 })).toBeNull();
    const [ts, iv, data] = value.split(".");
    expect(await openGrant(SECRET, { sub: "sub-1", value: `${Number(ts) + 1}.${iv}.${data}`, now: 1_000_000 })).toBeNull();
    // one character of the sealed data changed (always to a different one, so the test never "changes" nothing)
    const changed = data.slice(0, -2) + (data.at(-2) === "A" ? "B" : "A") + data.at(-1);
    expect(await openGrant(SECRET, { sub: "sub-1", value: `${ts}.${iv}.${changed}`, now: 1_000_000 })).toBeNull();
    expect(await openGrant(SECRET, { sub: "sub-1", value: undefined })).toBeNull();
    expect(await openGrant(SECRET, { sub: "sub-1", value: "x.y" })).toBeNull();
  });
});

describe("sealed refresh tokens (DRIVE_TOKEN_KEY)", () => {
  const keys = tokenKeysOf(KEY);
  it("open only for the account they were sealed for", () => {
    const sealed = sealToken(keys, "user-a", "1//secret-refresh");
    expect(sealed.startsWith("v1.")).toBe(true);
    expect(sealed).not.toContain("secret");
    expect(openToken(keys, "user-a", sealed)).toBe("1//secret-refresh");
    expect(openToken(keys, "user-b", sealed)).toBeNull();
    expect(openToken(keys, "user-a", `${sealed.slice(0, -3)}abc`)).toBeNull();
    expect(openToken(keys, "user-a", null)).toBeNull();
    expect(openToken(keys, "user-a", "v2.a.b")).toBeNull();
  });

  it("still open with the previous key after a rotation", () => {
    const sealed = sealToken(tokenKeysOf(OTHER_KEY), "user-a", "1//old");
    expect(openToken(keys, "user-a", sealed)).toBeNull();
    expect(openToken(tokenKeysOf(KEY, OTHER_KEY), "user-a", sealed)).toBe("1//old");
  });

  it("need a 32-byte key", () => {
    expect(() => tokenKeysOf(Buffer.alloc(16).toString("base64"))).toThrow(/32 bytes/);
    expect(() => tokenKeysOf(KEY, "short")).toThrow(/PREVIOUS/);
  });
});

describe("the backup's rules", () => {
  const scene = { seq: 5, name: "Plan", trashed: false };
  const file = (over: Partial<BackupFile> = {}): BackupFile => ({ driveFileId: "f1", pushedSeq: 5, pushedName: "Plan", pushedTrashed: false, ...over });

  it("plans what the file needs", () => {
    expect(planBackup(scene, null)).toEqual({ kind: "content" });
    expect(planBackup(scene, file({ pushedSeq: 4 }))).toEqual({ kind: "content" });
    expect(planBackup(scene, file())).toEqual({ kind: "none" });
    expect(planBackup({ ...scene, name: "Plan 2" }, file())).toEqual({ kind: "meta", name: "Plan 2", trashed: false });
    expect(planBackup(scene, file({ pushedTrashed: true }))).toEqual({ kind: "meta", name: "Plan", trashed: false });
    expect(planBackup({ ...scene, trashed: true }, file())).toEqual({ kind: "meta", name: "Plan", trashed: true });
    expect(planBackup({ ...scene, trashed: true }, file({ pushedTrashed: true }))).toEqual({ kind: "none" });
    expect(planBackup({ ...scene, trashed: true }, null)).toEqual({ kind: "none" });
  });

  it("reads Google's errors", () => {
    const error = (reason: string) => ({ error: { code: 403, message: "nope", errors: [{ reason }] } });
    expect(driveProblemOf(403, error("storageQuotaExceeded")).kind).toBe("quota");
    expect(driveProblemOf(403, error("userRateLimitExceeded")).kind).toBe("busy");
    expect(driveProblemOf(429, null).kind).toBe("busy");
    expect(driveProblemOf(403, error("insufficientPermissions")).kind).toBe("noAccess");
    expect(driveProblemOf(401, null).kind).toBe("revoked");
    expect(driveProblemOf(503, null).kind).toBe("unreachable");
    expect(driveProblemOf(400, error("invalid")).kind).toBe("other");
    expect(driveProblemOf(400, error("invalid")).message).toBe("nope");
    expect(tokenProblemOf(400, { error: "invalid_grant", error_description: "Token has been expired or revoked." })).toMatchObject({ kind: "revoked", message: "Token has been expired or revoked." });
    expect(tokenProblemOf(502, null).kind).toBe("unreachable");
    expect(tokenProblemOf(401, { error: "invalid_client" }).kind).toBe("server");
  });

  it("waits longer after each failure, at most 6 hours", () => {
    expect([0, 1, 2, 3, 4, 5, 6, 20].map(retryWaitS)).toEqual([60, 60, 300, 900, 3_600, 10_800, 21_600, 21_600]);
  });

  it("takes its timing from the environment (else 2 min / 14 min / 30 s)", () => {
    expect(timingOf({})).toEqual({ quietMs: 120_000, maxMs: 840_000, scanMs: 30_000 });
    expect(timingOf({ DRIVE_BACKUP_QUIET_S: "2", DRIVE_BACKUP_MAX_S: "10", DRIVE_BACKUP_SCAN_S: "x" })).toEqual({ quietMs: 2_000, maxMs: 10_000, scanMs: 30_000 });
  });

  it("builds uploads and queries", () => {
    const { body, contentType } = multipartBody({ name: "a.excalidraw" }, '{"type":"excalidraw"}', "b1");
    expect(contentType).toBe("multipart/related; boundary=b1");
    expect(body).toBe('--b1\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n{"name":"a.excalidraw"}\r\n--b1\r\nContent-Type: application/vnd.excalidraw+json\r\n\r\n{"type":"excalidraw"}\r\n--b1--');
    expect(findQuery("fold'er", "id' or 1")).toBe("'folder' in parents and appProperties has { key='kurviqScene' and value='idor1' }");
    expect(backupFileName("Plan")).toBe("Plan.excalidraw");
    expect(md5Hex("abc")).toBe("900150983cd24fb0d6963f7d28e17f72");
  });
});

describe("Google calls", () => {
  const answer = (status: number, body: unknown) => new Response(body === null ? "" : JSON.stringify(body), { status });

  it("finds the token endpoint (the fake Google keeps it next to its Drive)", () => {
    expect(tokenUrlOf("https://www.googleapis.com/")).toBe("https://oauth2.googleapis.com/token");
    expect(tokenUrlOf("http://localhost:8790/fake-google")).toBe("http://localhost:8790/fake-google/oauth/token");
  });

  it("refreshes the access token; a revoked grant or no network are problems", async () => {
    const fetchOk = vi.fn(async () => answer(200, { access_token: "ya29.x", expires_in: 3599 }));
    const app = { apiBase: "http://g", clientId: "id", clientSecret: "secret", fetch: fetchOk as unknown as typeof fetch };
    expect((await accessToken(app, "1//r")).token).toBe("ya29.x");
    const [url, init] = fetchOk.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("http://g/oauth/token");
    expect(String(init.body)).toContain("grant_type=refresh_token");
    const revoked = { ...app, fetch: (async () => answer(400, { error: "invalid_grant" })) as unknown as typeof fetch };
    await expect(accessToken(revoked, "1//r")).rejects.toMatchObject({ kind: "revoked" });
    const offline = { ...app, fetch: (async () => Promise.reject(new TypeError("fetch failed"))) as unknown as typeof fetch };
    await expect(accessToken(offline, "1//r")).rejects.toMatchObject({ kind: "unreachable" });
  });

  it("writes files with multipart uploads; a file gone is null, other errors throw", async () => {
    const calls: { url: string; method: string; body: string }[] = [];
    const replies: Response[] = [answer(200, { id: "new", md5Checksum: "m" }), answer(404, { error: { code: 404 } }), answer(403, { error: { errors: [{ reason: "storageQuotaExceeded" }] } }), answer(200, { id: "f" })];
    const fake = (async (url: string, init: RequestInit) => {
      calls.push({ url, method: String(init.method), body: String(init.body ?? "") });
      return replies.shift()!;
    }) as unknown as typeof fetch;
    const drive = driveOf({ apiBase: "http://g", clientId: "i", clientSecret: "s", fetch: fake }, "tok");
    expect(await drive.createFile("folder", "scene-1", "Plan.excalidraw", "{}")).toEqual({ id: "new", md5: "m" });
    expect(calls[0].url).toBe("http://g/upload/drive/v3/files?uploadType=multipart&fields=id,md5Checksum");
    expect(calls[0].body).toContain('"parents":["folder"]');
    expect(calls[0].body).toContain('"kurviq":"backup"');
    expect(await drive.updateFile("gone", "Plan.excalidraw", "{}")).toBeNull();
    await expect(drive.updateFile("f", "Plan.excalidraw", "{}")).rejects.toMatchObject({ kind: "quota" });
    expect(await drive.setMeta("f", { trashed: true })).toBe(true);
    expect(calls[3]).toMatchObject({ url: "http://g/drive/v3/files/f?fields=id", method: "PATCH", body: '{"trashed":true}' });
  });
});

// -----------------------------------------------------------------------------
// the jobs, against an in-memory database and a fake Drive
// -----------------------------------------------------------------------------

type DriveFileState = { name: string; content: string; trashed: boolean; parent: string; scene: string };

const fakeWorld = () => {
  const scenes = new Map<string, BackupSceneRow>();
  const accounts = new Map<string, BackupAccount>();
  const files = new Map<string, BackupFile & { pushedMd5: string | null }>();
  const imported = new Set<string>();
  const driveFiles = new Map<string, DriveFileState>();
  const folders = new Map<string, { trashed: boolean }>();
  const problems: DriveProblem[] = [];
  const sceneStates = new Map<string, BackupSceneState>();
  /** scenes whose new file Drive refuses (e.g. too big) */
  const refused = new Set<string>();
  const resealed: string[] = [];
  const log: string[] = [];
  let next = 1;
  let failNext: DriveProblem | null = null;
  /** runs in the middle of the next Drive write (another worker, the user, a deletion) */
  let duringWrite: (() => void) | null = null;
  const meanwhile = () => {
    const hook = duringWrite;
    duringWrite = null;
    hook?.();
  };
  const maybeFail = () => {
    if (failNext) {
      const error = failNext;
      failNext = null;
      throw error;
    }
  };
  const drive = {
    folderUsable: async (id: string) => !!folders.get(id) && !folders.get(id)!.trashed,
    makeFolder: async () => {
      meanwhile();
      maybeFail();
      const id = `folder${next++}`;
      folders.set(id, { trashed: false });
      log.push(`makeFolder ${id}`);
      return id;
    },
    findFile: async (folderId: string, sceneId: string) => [...driveFiles.entries()].find(([, file]) => file.parent === folderId && file.scene === sceneId)?.[0] ?? null,
    createFile: async (folderId: string, sceneId: string, name: string, content: string) => {
      meanwhile();
      maybeFail();
      if (refused.has(sceneId)) {
        log.push(`refused ${name}`);
        throw new DriveProblem("other", "Request Too Large", 413);
      }
      const id = `file${next++}`;
      driveFiles.set(id, { name, content, trashed: false, parent: folderId, scene: sceneId });
      log.push(`create ${name}`);
      return { id, md5: md5Hex(content) };
    },
    updateFile: async (id: string, name: string, content: string) => {
      meanwhile();
      maybeFail();
      const file = driveFiles.get(id);
      if (!file) {
        return null;
      }
      Object.assign(file, { name, content, trashed: false });
      log.push(`update ${name}`);
      return { id, md5: md5Hex(content) };
    },
    setMeta: async (id: string, meta: { name?: string; trashed: boolean }) => {
      maybeFail();
      const file = driveFiles.get(id);
      if (!file) {
        return false;
      }
      Object.assign(file, meta.name ? { name: meta.name } : {}, { trashed: meta.trashed });
      log.push(`meta ${file.name} ${meta.trashed ? "binned" : "out"}`);
      return true;
    },
  } as unknown as Drive;
  const db: BackupDb = {
    sceneOf: async (id) => scenes.get(id) ?? null,
    accountOf: async (id) => (accounts.has(id) ? { ...accounts.get(id)! } : null), // a copy, like a row read
    fileOf: async (user, scene) => files.get(`${user}/${scene}`) ?? null,
    isImported: async (id) => imported.has(id),
    saveFile: async (user, scene, file) => {
      if (!scenes.has(scene)) {
        throw new Error("insert or update on table \"drive_files\" violates foreign key constraint"); // like Postgres
      }
      files.set(`${user}/${scene}`, { ...file });
    },
    folder: async (user, check, make, discard) => {
      const account = accounts.get(user)!;
      const before = account.folderId;
      if (before && (await check(before))) {
        return { folderId: before, replaced: false };
      }
      const made = await make();
      if (account.folderId !== before) {
        await discard(made); // another worker stored its folder first
        return { folderId: account.folderId!, replaced: !!before };
      }
      account.folderId = made;
      if (before) {
        for (const key of [...files.keys()].filter((key) => key.startsWith(`${user}/`))) files.delete(key);
      }
      return { folderId: made, replaced: !!before };
    },
    sceneStateOf: async (scene) => sceneStates.get(scene) ?? null,
    recordSuccess: async (user, scene) => {
      if (scene) sceneStates.delete(scene);
      Object.assign(accounts.get(user)!, { errorKind: null, failures: 0, retryAfter: null });
    },
    recordProblem: async (user, problem, sealed) => {
      problems.push(problem);
      const account = accounts.get(user)!;
      if (account.sealed !== sealed) {
        return new Date(); // like the SQL: only while the account has the token the job used
      }
      account.failures++;
      account.errorKind = problem.kind;
      const stops = problem.kind === "revoked" || problem.kind === "noAccess";
      account.retryAfter = stops ? null : new Date(Date.now() + retryWaitS(account.failures) * 1_000);
      if (stops) account.sealed = null;
      return account.retryAfter;
    },
    recordSceneProblem: async (_user, scene, problem) => {
      problems.push(problem);
      const failures = (sceneStates.get(scene.id)?.failures ?? 0) + 1;
      const parked = failures >= PARK_AFTER;
      const retryAfter = parked ? null : new Date(Date.now() + retryWaitS(failures) * 1_000);
      sceneStates.set(scene.id, { failures, retryAfter, parkedSeq: parked ? scene.seq : null });
      return retryAfter;
    },
    resealed: async (user, before, after) => {
      const account = accounts.get(user)!;
      if (account.sealed === before) {
        account.sealed = after;
        resealed.push(after);
      }
    },
  };
  const tokens: boolean[] = [];
  const deps: BackupDeps = {
    db,
    driveFor: async (_account, fresh) => {
      tokens.push(fresh);
      return drive;
    },
    render: async (scene) => ({ text: JSON.stringify({ type: "excalidraw", name: scene.name, seq: scene.seq }), seq: scene.seq }),
  };
  const account = (over: Partial<BackupAccount> = {}): BackupAccount => ({
    userId: "u1",
    backup: "own",
    sealed: "v1.sealed",
    folderId: null,
    errorKind: null,
    lastError: null,
    errorAt: null,
    failures: 0,
    retryAfter: null,
    since: null,
    ...over,
  });
  accounts.set("u1", account());
  scenes.set("s1", { id: "s1", ownerId: "u1", seq: 1, name: "Plan", trashed: false });
  return {
    scenes,
    accounts,
    files,
    imported,
    driveFiles,
    folders,
    problems,
    sceneStates,
    refused,
    resealed,
    log,
    db,
    deps,
    tokens,
    account,
    fail: (problem: DriveProblem) => {
      failNext = problem;
    },
    during: (hook: () => void) => {
      duringWrite = hook;
    },
  };
};

describe("the backup job", () => {
  it("makes the folder and the file once, then only writes what changed", async () => {
    const w = fakeWorld();
    await backupScene(w.deps, "s1");
    expect(w.log).toEqual(["makeFolder folder1", "create Plan.excalidraw"]);
    const [fileId, file] = [...w.driveFiles.entries()][0];
    expect(file).toMatchObject({ parent: "folder1", scene: "s1", trashed: false });
    expect(w.files.get("u1/s1")).toMatchObject({ driveFileId: fileId, pushedSeq: 1, pushedName: "Plan", pushedMd5: md5Hex(file.content) });

    await backupScene(w.deps, "s1"); // nothing changed: nothing written
    expect(w.log).toHaveLength(2);

    w.scenes.get("s1")!.seq = 2;
    await backupScene(w.deps, "s1");
    expect(w.log[2]).toBe("update Plan.excalidraw");
    expect(JSON.parse(w.driveFiles.get(fileId)!.content).seq).toBe(2);
  });

  it("only notes a new version whose file is byte for byte the same", async () => {
    const w = fakeWorld();
    w.deps.render = async (scene) => ({ text: "same bytes", seq: scene.seq });
    await backupScene(w.deps, "s1");
    w.scenes.get("s1")!.seq = 7;
    await backupScene(w.deps, "s1");
    expect(w.log).toEqual(["makeFolder folder1", "create Plan.excalidraw"]);
    expect(w.files.get("u1/s1")!.pushedSeq).toBe(7);
  });

  it("follows rename, trash and restore", async () => {
    const w = fakeWorld();
    await backupScene(w.deps, "s1");
    const scene = w.scenes.get("s1")!;
    scene.name = "Plan B";
    await backupScene(w.deps, "s1");
    scene.trashed = true;
    await backupScene(w.deps, "s1");
    scene.trashed = false;
    await backupScene(w.deps, "s1");
    expect(w.log.slice(2)).toEqual(["meta Plan B.excalidraw out", "meta Plan B.excalidraw binned", "meta Plan B.excalidraw out"]);
    expect(w.files.get("u1/s1")).toMatchObject({ pushedName: "Plan B", pushedTrashed: false });
  });

  it("makes the file again when it was deleted in Drive, and finds a file made but not noted", async () => {
    const w = fakeWorld();
    await backupScene(w.deps, "s1");
    w.driveFiles.clear();
    w.scenes.get("s1")!.seq = 2;
    await backupScene(w.deps, "s1");
    expect(w.log.at(-1)).toBe("create Plan.excalidraw");
    // the database lost the note (a crash after Drive's answer): found by its appProperties
    w.files.clear();
    w.scenes.get("s1")!.seq = 3;
    await backupScene(w.deps, "s1");
    expect(w.log.at(-1)).toBe("update Plan.excalidraw");
    expect(w.driveFiles.size).toBe(1);
  });

  it("starts a new folder when the old one is in Drive's bin", async () => {
    const w = fakeWorld();
    await backupScene(w.deps, "s1");
    w.folders.get("folder1")!.trashed = true;
    w.scenes.get("s1")!.seq = 2;
    await backupScene(w.deps, "s1");
    expect(w.log.slice(2)).toEqual(["makeFolder folder3", "create Plan.excalidraw"]);
  });

  it("never writes an imported original", async () => {
    const w = fakeWorld();
    w.files.set("u1/s1", { driveFileId: "orig", pushedSeq: 0, pushedName: "Plan", pushedTrashed: false, pushedMd5: null });
    w.imported.add("orig");
    await expect(backupScene(w.deps, "s1")).rejects.toThrow(/imported original/);
    expect(w.log).toEqual(["makeFolder folder1"]);
  });

  it("notes a full Drive and tries again later; a revoked token stops it", async () => {
    const w = fakeWorld();
    w.fail(new DriveProblem("quota", "full", 403));
    const result = await backupScene(w.deps, "s1");
    expect(result).toMatchObject({ again: expect.any(Date) });
    expect(w.accounts.get("u1")).toMatchObject({ errorKind: "quota", failures: 1 });
    // still waiting: the job comes back when the account may try again
    expect(await backupScene(w.deps, "s1")).toEqual({ again: w.accounts.get("u1")!.retryAfter });
    w.accounts.get("u1")!.retryAfter = new Date(Date.now() - 1);
    await backupScene(w.deps, "s1");
    expect(w.accounts.get("u1")).toMatchObject({ errorKind: null, failures: 0 });

    w.scenes.get("s1")!.seq = 2;
    w.fail(new DriveProblem("revoked", "Token has been expired or revoked.", 400));
    expect(await backupScene(w.deps, "s1")).toBeUndefined();
    expect(w.accounts.get("u1")).toMatchObject({ errorKind: "revoked", sealed: null });
    expect(backupActive(w.accounts.get("u1")!)).toBe(false);
    const before = w.log.length;
    expect(await backupScene(w.deps, "s1")).toBeUndefined();
    expect(w.log).toHaveLength(before);
  });

  it("tries once more with a new access token after a 401", async () => {
    const w = fakeWorld();
    w.fail(new DriveProblem("revoked", "Invalid Credentials", 401));
    await backupScene(w.deps, "s1");
    expect(w.tokens).toEqual([false, true]);
    expect(w.log).toEqual(["makeFolder folder1", "create Plan.excalidraw"]);
  });

  it("does nothing when the backup is off, or the scene is gone", async () => {
    const w = fakeWorld();
    w.accounts.set("u1", w.account({ backup: "off", sealed: null }));
    await backupScene(w.deps, "s1");
    await backupScene(w.deps, "nope");
    expect(w.log).toEqual([]);
  });

  it("bins the file of a scene deleted for good", async () => {
    const w = fakeWorld();
    await backupScene(w.deps, "s1");
    const fileId = w.files.get("u1/s1")!.driveFileId;
    await trashGone(w.deps, { user: "u1", file: fileId });
    expect(w.driveFiles.get(fileId)!.trashed).toBe(true);
    w.imported.add("orig");
    await expect(trashGone(w.deps, { user: "u1", file: "orig" })).rejects.toThrow(/imported original/);
  });
});

describe("the backup job (review fixes)", () => {
  const twoScenes = () => {
    const w = fakeWorld();
    w.scenes.set("s2", { id: "s2", ownerId: "u1", seq: 1, name: "Big", trashed: false });
    w.refused.add("s2");
    return w;
  };
  const due = (w: ReturnType<typeof fakeWorld>, scene: string) => {
    const state = w.sceneStates.get(scene);
    if (state?.retryAfter) state.retryAfter = new Date(Date.now() - 1); // its wait is over
  };

  it("a scene Drive keeps refusing waits longer each time, even while other scenes succeed, then is parked", async () => {
    const w = twoScenes();
    const waits: number[] = [];
    for (let round = 1; round <= PARK_AFTER; round++) {
      w.scenes.get("s1")!.seq = round; // the other scene changes and is written every round
      await backupScene(w.deps, "s1"); // NOSONAR S9382: rounds in order
      due(w, "s2");
      const result = await backupScene(w.deps, "s2"); // NOSONAR S9382: rounds in order
      const state = w.sceneStates.get("s2")!;
      expect(state.failures).toBe(round);
      if (round < PARK_AFTER) {
        expect(result).toEqual({ again: state.retryAfter });
        waits.push(state.retryAfter!.getTime() - Date.now());
      } else {
        expect(result).toBeUndefined();
        expect(state).toMatchObject({ parkedSeq: 1, retryAfter: null });
      }
    }
    // each wait longer than the one before (1 min … 6 h), never reset by the other scene's success
    expect(waits.every((wait, i) => i === 0 || wait > waits[i - 1])).toBe(true);
    expect(w.accounts.get("u1")).toMatchObject({ errorKind: null, failures: 0, retryAfter: null });
    expect(w.files.get("u1/s1")!.pushedSeq).toBe(PARK_AFTER);
    // parked: no more tries at this version
    const tries = w.log.filter((line) => line.startsWith("refused")).length;
    await backupScene(w.deps, "s2");
    expect(w.log.filter((line) => line.startsWith("refused"))).toHaveLength(tries);
    // a new version is tried once more (and parked again when it fails)
    w.scenes.get("s2")!.seq = 2;
    await backupScene(w.deps, "s2");
    expect(w.log.filter((line) => line.startsWith("refused"))).toHaveLength(tries + 1);
    expect(w.sceneStates.get("s2")).toMatchObject({ parkedSeq: 2 });
    // fixed (smaller): written, its failures forgotten
    w.refused.delete("s2");
    w.scenes.get("s2")!.seq = 3;
    await backupScene(w.deps, "s2");
    expect(w.sceneStates.has("s2")).toBe(false);
    expect(w.files.get("u1/s2")!.pushedSeq).toBe(3);
  });

  it("a token that doesn't open with this server's key is kept and tried again (never deleted)", async () => {
    const w = fakeWorld();
    const sealed = sealToken(tokenKeysOf(KEY), "u1", "1//refresh");
    w.accounts.set("u1", w.account({ sealed }));
    const fetchNever = vi.fn(async () => new Response("{}", { status: 500 }));
    const google = { apiBase: "http://g", clientId: "id", clientSecret: "secret", fetch: fetchNever as unknown as typeof fetch };
    const deps = driveDepsOf(w.db, w.deps.render, { keys: tokenKeysOf(OTHER_KEY), google });
    const result = await backupScene(deps, "s1");
    expect(result).toMatchObject({ again: expect.any(Date) });
    expect(w.accounts.get("u1")).toMatchObject({ sealed, errorKind: "server", failures: 1 });
    expect(backupActive(w.accounts.get("u1")!)).toBe(true);
    expect(fetchNever).not.toHaveBeenCalled();
    // the right key (as the previous one) opens it again: sealed again with the current key
    const keys = tokenKeysOf(OTHER_KEY, KEY);
    const fetchToken = vi.fn(async () => new Response(JSON.stringify({ access_token: "ya29.a", expires_in: 3599 }), { status: 200 }));
    const rotated = driveDepsOf(w.db, w.deps.render, { keys, google: { ...google, fetch: fetchToken as unknown as typeof fetch } });
    const account = w.accounts.get("u1")! as BackupAccount & { sealed: string };
    await rotated.driveFor(account, true);
    const after = w.accounts.get("u1")!.sealed!;
    expect(after).not.toBe(sealed);
    expect(openTokenWith(tokenKeysOf(OTHER_KEY), "u1", after)).toEqual({ token: "1//refresh", previous: false });
    expect(String((fetchToken.mock.calls[0] as unknown as [string, RequestInit])[1].body)).toContain("refresh_token=1%2F%2Frefresh");
  });

  it("a stopping problem deletes only the token the job used: a turn-on meanwhile stays", async () => {
    const w = fakeWorld();
    w.during(() => Object.assign(w.accounts.get("u1")!, { sealed: "v1.new", errorKind: null })); // the user turns it on again
    w.fail(new DriveProblem("revoked", "Token has been expired or revoked.", 400));
    const result = await backupScene(w.deps, "s1");
    expect(w.accounts.get("u1")).toMatchObject({ sealed: "v1.new", errorKind: null });
    expect(result).toMatchObject({ again: expect.any(Date) }); // goes again now, with the new token
  });

  it("bins the file it just wrote when the scene was deleted for good meanwhile", async () => {
    const w = fakeWorld();
    w.during(() => w.scenes.delete("s1"));
    await backupScene(w.deps, "s1");
    const [id, file] = [...w.driveFiles.entries()][0];
    expect(file.trashed).toBe(true);
    expect(w.files.has("u1/s1")).toBe(false);
    expect(w.log).toEqual(["makeFolder folder1", "create Plan.excalidraw", "meta Plan.excalidraw binned"]);
    expect(id).toBeTruthy();
  });

  it("an update of a scene deleted meanwhile is binned again (the trigger's bin came first)", async () => {
    const w = fakeWorld();
    await backupScene(w.deps, "s1");
    const fileId = w.files.get("u1/s1")!.driveFileId;
    w.scenes.get("s1")!.seq = 2;
    w.during(() => {
      w.scenes.delete("s1");
      w.driveFiles.get(fileId)!.trashed = true; // drive-backup-gone ran
    });
    await backupScene(w.deps, "s1");
    expect(w.driveFiles.get(fileId)!.trashed).toBe(true);
  });

  it("two workers making the folder at once keep one (the loser's goes to the bin)", async () => {
    const w = fakeWorld();
    w.during(() => {
      w.accounts.get("u1")!.folderId = "folderOther";
      w.folders.set("folderOther", { trashed: false });
    });
    await backupScene(w.deps, "s1");
    expect(w.accounts.get("u1")!.folderId).toBe("folderOther");
    expect([...w.driveFiles.values()][0].parent).toBe("folderOther");
  });
});

describe("big files", () => {
  it("go up as a resumable upload above 5 MB (session, then one PUT with the content)", async () => {
    const calls: { url: string; method: string; headers: Record<string, string>; size: number }[] = [];
    const fake = (async (url: string, init: RequestInit) => {
      calls.push({ url, method: String(init.method), headers: { ...(init.headers as Record<string, string>) }, size: typeof init.body === "string" ? Buffer.byteLength(init.body) : 0 });
      if (url.includes("uploadType=resumable") && !url.includes("upload_id")) {
        return url.includes("/files/gone") ? new Response(JSON.stringify({ error: { code: 404 } }), { status: 404 }) : new Response(null, { status: 200, headers: { Location: "http://g/upload/drive/v3/files?uploadType=resumable&upload_id=abc" } });
      }
      return new Response(JSON.stringify({ id: "big", md5Checksum: "m" }), { status: 200 });
    }) as unknown as typeof fetch;
    const drive = driveOf({ apiBase: "http://g", clientId: "i", clientSecret: "s", fetch: fake }, "tok");
    const content = "x".repeat(MULTIPART_MAX_BYTES + 1);
    expect(await drive.createFile("folder", "scene-1", "Big.excalidraw", content)).toEqual({ id: "big", md5: "m" });
    expect(calls[0]).toMatchObject({ method: "POST", url: "http://g/upload/drive/v3/files?uploadType=resumable&fields=id,md5Checksum" });
    expect(calls[0].headers["X-Upload-Content-Length"]).toBe(String(MULTIPART_MAX_BYTES + 1));
    expect(calls[0].size).toBeLessThan(1_000); // only the metadata
    expect(calls[1]).toMatchObject({ method: "PUT", url: "http://g/upload/drive/v3/files?uploadType=resumable&upload_id=abc", size: MULTIPART_MAX_BYTES + 1 });
    expect(await drive.updateFile("gone", "Big.excalidraw", content)).toBeNull();
    // up to 5 MB: one multipart upload
    await drive.createFile("folder", "scene-1", "Small.excalidraw", "x".repeat(MULTIPART_MAX_BYTES - 1_000));
    expect(calls.at(-1)!.url).toContain("uploadType=multipart");
  });
});

describe("the exit check's verdicts", () => {
  const now = Date.parse("2026-12-10T12:00:00Z");
  const scene = (over = {}) => ({ id: "s", ownerId: "u", seq: 3, name: "Plan", trashed: false, updatedAt: new Date(now - 60 * 60_000), ...over });
  const facts = (over = {}) => ({ name: "Plan.excalidraw", md5: "abc", trashed: false, ...over });

  it("calls a file equal to its scene ok, and says what differs", () => {
    expect(verdictOf(scene(), { pushedSeq: 3 }, facts(), "abc", now)).toEqual({ state: "ok" });
    expect(verdictOf(scene(), { pushedSeq: 3 }, facts(), "abd", now).state).toBe("different");
    expect(verdictOf(scene(), { pushedSeq: 3 }, null, "abc", now).state).toBe("missing");
    expect(verdictOf(scene(), { pushedSeq: 2 }, facts(), null, now)).toMatchObject({ state: "late" });
    expect(verdictOf(scene({ updatedAt: new Date(now - 60_000) }), { pushedSeq: 2 }, facts(), null, now)).toMatchObject({ state: "pending" });
    expect(verdictOf(scene(), { pushedSeq: 3 }, facts({ name: "Old.excalidraw" }), "abc", now)).toMatchObject({ state: "late" });
    expect(verdictOf(scene({ trashed: true }), { pushedSeq: 3 }, facts({ trashed: true }), null, now)).toEqual({ state: "ok" });
    expect(verdictOf(scene({ trashed: true }), { pushedSeq: 3 }, facts(), null, now).state).toBe("late");
    expect(verdictOf(scene(), null, null, null, now)).toMatchObject({ state: "late", why: "not backed up yet" });
    expect(verdictOf(scene({ trashed: true }), null, null, null, now)).toEqual({ state: "ok" });
  });
});

describe("the import never takes a backup file", () => {
  it("is refused by the server", () => {
    const answer = googleFileAnswer(200, { owners: [{ emailAddress: "me@example.com" }], md5Checksum: "abc", name: "Plan.excalidraw", appProperties: { kurviq: "backup" } });
    expect(() => checkedOwnership(answer, "me@example.com", "abc")).toThrow(expect.objectContaining({ status: 409, extra: { backupFile: true } }));
  });
});

describe("the Worker's handover", () => {
  const env = { COOKIE_KEY: Buffer.alloc(32, 3).toString("base64"), GOOGLE_CLIENT_SECRET: "s", EDGE_SECRET: SECRET };
  const user = { sub: "sub-1", email: "a@example.com", name: null, avatar: null };
  const url = new URL("https://kurviq.com/api/drive/backup");
  const request = async (method: string, drive = true, sub = "sub-1") => {
    const session = { a: "ya29", ae: Date.now() + 3_600_000, r: "1//refresh", user: { email: "a@example.com", name: null, avatarUrl: null }, drive, sub };
    return new Request(url, { method, headers: { Cookie: `kq_google=${await seal(env, session, "kq_google")}` } });
  };

  it("hands the refresh token to the server only when the backup is turned on", async () => {
    expect(await backupGrant(await request("GET"), env, url, user)).toBeNull();
    expect(await backupGrant(await request("DELETE"), env, url, user)).toBeNull();
    expect(await backupGrant(await request("PUT"), env, new URL("https://kurviq.com/api/scenes"), user)).toBeNull();
    const headers = (await backupGrant(await request("PUT"), env, url, user)) as Record<string, string>;
    const value = headers["x-kurviq-drive-grant"];
    expect(value).not.toContain("refresh");
    expect(await openGrant(SECRET, { sub: "sub-1", value })).toBe("1//refresh");
  });

  it("refuses without Drive access, without a session, or for another account", async () => {
    expect(((await backupGrant(await request("PUT", false), env, url, user)) as Response).status).toBe(409);
    expect(((await backupGrant(new Request(url, { method: "PUT" }), env, url, user)) as Response).status).toBe(401);
    expect(((await backupGrant(await request("PUT", true, "sub-2"), env, url, user)) as Response).status).toBe(401);
    expect(((await backupGrant(await request("PUT"), env, url, null)) as Response).status).toBe(401);
  });
});

describe("the tab's side", () => {
  const status = (over = {}) => ({ available: true, backup: "on" as const, since: null, folderUrl: null, scenes: { total: 3, done: 1 }, lastAt: null, error: null, ...over });

  it("names the scenes Drive refused", () => {
    expect(stuckText([])).toBe("");
    const one = { id: "s", name: "Big", kind: "other" as const, message: "Too large", retryAt: null, parked: true };
    expect(stuckText([one])).toMatch(/^One scene couldn't be backed up.*Try again now/);
    expect(stuckText([one, { ...one, id: "t", parked: false }])).toMatch(/^2 scenes/);
    expect(listNotice(status({ stuck: [one] }))).toBeTruthy();
    expect(problemText("server")).toMatch(/our side/);
  });

  it("says how far the backup is and what a problem means", () => {
    expect(progressText(status())).toBe("1 of 3 scenes backed up; the rest follow within a few minutes.");
    expect(progressText(status({ scenes: { total: 3, done: 3 } }))).toBe("All 3 scenes are backed up.");
    expect(progressText(status({ scenes: { total: 1, done: 1 } }))).toBe("Your scene is backed up.");
    expect(progressText(status({ scenes: { total: 0, done: 0 } }))).toBe("You have no cloud scenes yet.");
    expect(progressText(status({ backup: "off" }))).toBe("");
    expect(problemText("quota")).toMatch(/full/);
    expect(problemText("revoked")).toMatch(/Turn the backup on again/);
    expect(stopsBackup("revoked")).toBe(true);
    expect(stopsBackup("quota")).toBe(false);
    expect(listNotice(status())).toBeNull();
    expect(listNotice(status({ error: { kind: "quota", message: "", at: null, retryAt: null } }))).toBe("Backup to Google Drive: a problem");
    expect(listNotice(null)).toBeNull();
  });

  it("keeps Settings in the address", () => {
    expect(settingsOpenIn("?dialog=settings")).toBe(true);
    expect(settingsOpenIn("?dialog=import")).toBe(false);
    expect(searchWithSettings("?x=1", true)).toBe("?x=1&dialog=settings");
    expect(searchWithSettings("?dialog=import&view=report", true)).toBe("?dialog=settings");
    expect(searchWithSettings("?dialog=settings", false)).toBe("");
  });

  it("calls the server as the space's account and passes on why it refused", async () => {
    const calls: [string, RequestInit][] = [];
    const fake = (async (url: string, init: RequestInit) => {
      calls.push([url, init]);
      return init.method === "PUT"
        ? new Response(JSON.stringify({ error: "Allow Kurviq into your Google Drive first", needsDrive: true }), { status: 409 })
        : new Response(JSON.stringify(status()), { status: 200 });
    }) as unknown as typeof fetch;
    const api = backupApi(() => "a@example.com", fake);
    expect((await api.status()).backup).toBe("on");
    await expect(api.turnOn()).rejects.toMatchObject({ needsDrive: true, message: "Allow Kurviq into your Google Drive first" });
    await api.turnOff();
    expect(calls.map(([url, init]) => `${init.method} ${url} ${(init.headers as Record<string, string>)["X-Kurviq-Account"]}`)).toEqual([
      "GET /api/drive/backup a@example.com",
      "PUT /api/drive/backup a@example.com",
      "DELETE /api/drive/backup a@example.com",
    ]);
  });
});
