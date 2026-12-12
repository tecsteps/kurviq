// The account (online/server/src/account.ts): the zip writer of "Download all
// my scenes", safe and unique file names, the confirmation of "Delete my
// account", and (with a real Postgres, KURVIQ_TEST_PG) the export's content
// and what a deletion removes and keeps (and revokes at Google).
//   KURVIQ_TEST_PG=postgres://kurviq@127.0.0.1:55432/postgres
import { EventEmitter } from "node:events";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { randomBytes, randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import { inflateRawSync } from "node:zlib";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { CLOUD_TERMS_VERSION, confirmsAccount, EXPORTS_AT_ONCE, exportFileName, handleAccount, oneExportAt, writerOf } from "../../online/server/src/account";
import { CLOUD_TERMS_VERSION as APP_TERMS_VERSION } from "../src/online/account";
import { connect, migrate } from "../../online/server/src/db";
import { memoryBlobs, fileKey } from "../../online/server/src/r2";
import { boundValid } from "../../online/server/src/agents/oauth";
import { createSession } from "../../online/server/src/sessions";
import { grantRevokerOf, signInSettings } from "../../online/server/src/signIn";
import { publicKey } from "../../online/server/src/publicSnapshot";
import { Rooms, roomStoreOf } from "../../online/server/src/room/rooms";
import { forgetUserCache, unusedFiles, userOf } from "../../online/server/src/store";
import { collectFiles } from "../../online/server/src/filesGc";
import { crc32, cutAt, dosTime, ZipNames, ZipTooLarge, ZipWriter } from "../../online/server/src/zip";

import type { Config } from "../../online/server/src/config";
import type { Sql } from "../../online/server/src/db";

/** the entries of a zip archive, read through its central directory */
const unzip = (zip: Buffer) => {
  const end = zip.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  const count = zip.readUInt16LE(end + 10);
  let at = zip.readUInt32LE(end + 16);
  const files = new Map<string, Buffer>();
  for (let i = 0; i < count; i++) {
    expect(zip.readUInt32LE(at)).toBe(0x02014b50);
    const crc = zip.readUInt32LE(at + 16);
    const compressed = zip.readUInt32LE(at + 20);
    const nameLength = zip.readUInt16LE(at + 28);
    const offset = zip.readUInt32LE(at + 42);
    const name = zip.subarray(at + 46, at + 46 + nameLength).toString("utf8");
    expect(zip.readUInt32LE(offset)).toBe(0x04034b50);
    const start = offset + 30 + zip.readUInt16LE(offset + 26) + zip.readUInt16LE(offset + 28);
    const data = inflateRawSync(zip.subarray(start, start + compressed));
    expect(crc32(data)).toBe(crc);
    files.set(name, data);
    at += 46 + nameLength;
  }
  return files;
};

const zipOf = async (entries: [string, string][]) => {
  const chunks: Uint8Array[] = [];
  const writer = new ZipWriter(async (chunk) => {
    chunks.push(chunk);
  });
  for (const [name, text] of entries) {
    await writer.add(name, Buffer.from(text), new Date(Date.UTC(2026, 11, 10, 13, 45, 30)));
  }
  await writer.finish();
  return Buffer.concat(chunks);
};

describe("the export's zip", () => {
  it("computes CRC-32 as zip does", () => {
    expect(crc32(Buffer.from("123456789"))).toBe(0xcbf43926);
    expect(crc32(new Uint8Array())).toBe(0);
  });

  it("writes an archive whose entries read back (UTF-8 names, deflated, empty files)", async () => {
    const big = JSON.stringify({ elements: Array.from({ length: 2_000 }, (_, i) => ({ id: `e${i}`, x: i })) });
    const zip = await zipOf([
      ["scenes/Plän ✏️.excalidraw", big],
      ["scenes/empty.excalidraw", ""],
      ["account.json", "{}"],
    ]);
    const files = unzip(zip);
    expect([...files.keys()]).toEqual(["scenes/Plän ✏️.excalidraw", "scenes/empty.excalidraw", "account.json"]);
    expect(files.get("scenes/Plän ✏️.excalidraw")!.toString()).toBe(big);
    expect(files.get("scenes/empty.excalidraw")!).toHaveLength(0);
    expect(zip.length).toBeLessThan(big.length); // compressed
  });

  it("stores times as MS-DOS fields", () => {
    const { time, date } = dosTime(new Date(Date.UTC(2026, 11, 10, 13, 45, 30)));
    expect(date).toBe(((2026 - 1980) << 9) | (12 << 5) | 10);
    expect(time).toBe((13 << 11) | (45 << 5) | 15);
    expect(dosTime(new Date(Date.UTC(1970, 0, 1))).date >> 9).toBe(0); // before 1980: 1980
  });

  it("stops before an archive passes what zip without ZIP64 can say", async () => {
    let written = 0;
    const writer = new ZipWriter(async (chunk) => {
      written += chunk.length;
    });
    (writer as unknown as { offset: number }).offset = 0xffffffff - 10;
    await expect(writer.add("a.txt", Buffer.from("hello world"))).rejects.toBeInstanceOf(ZipTooLarge);
    expect(written).toBe(0);
  });

  it("makes scene names safe and unique per folder, whatever their case", () => {
    const names = new ZipNames();
    expect(names.take("scenes", "Plan", ".excalidraw")).toBe("scenes/Plan.excalidraw");
    expect(names.take("scenes", "plan", ".excalidraw")).toBe("scenes/plan (2).excalidraw");
    expect(names.take("trash", "Plan", ".excalidraw")).toBe("trash/Plan.excalidraw");
    expect(names.take("scenes", "a/b:c*?\u0001", ".excalidraw")).toBe("scenes/a_b_c___.excalidraw");
    expect(names.take("scenes", " ..hidden.. ", ".excalidraw")).toBe("scenes/hidden.excalidraw");
    expect(names.take("scenes", "...", ".excalidraw")).toBe("scenes/scene.excalidraw");
    expect(names.take("scenes", "x".repeat(300), ".excalidraw")).toHaveLength("scenes/".length + 150 + ".excalidraw".length);
    // Windows' device names, any case, with or without an extension
    expect(names.take("scenes", "CON", ".excalidraw")).toBe("scenes/_CON.excalidraw");
    expect(names.take("scenes", "nul.backup", ".excalidraw")).toBe("scenes/_nul.backup.excalidraw");
    expect(names.take("scenes", "com1", ".excalidraw")).toBe("scenes/_com1.excalidraw");
    expect(names.take("scenes", "Console", ".excalidraw")).toBe("scenes/Console.excalidraw");
    // an emoji at the cut is left out whole, never halved
    const cut = names.take("scenes", `${"x".repeat(149)}😀tail`, ".excalidraw");
    expect(cut).toBe(`scenes/${"x".repeat(149)}.excalidraw`);
    expect(cut).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/); // no lone high surrogate
    expect(cutAt("ab😀", 3)).toBe("ab");
    expect(cutAt("ab😀", 4)).toBe("ab😀");
  });

  it("stops waiting for a slow download that went away, and runs one export per account, two in all", async () => {
    const res = Object.assign(new EventEmitter(), { destroyed: false, write: () => false });
    const write = writerOf(res as any);
    const waiting = write(Buffer.from("x"));
    res.emit("drain");
    await waiting;
    const stuck = write(Buffer.from("y"));
    res.emit("close");
    await expect(stuck).rejects.toThrow("went away");
    expect(res.listenerCount("drain") + res.listenerCount("close") + res.listenerCount("error")).toBe(0);
    res.destroyed = true;
    await expect(write(Buffer.from("z"))).rejects.toThrow("went away");

    let open!: () => void;
    const held = new Promise<void>((resolve) => {
      open = resolve;
    });
    const first = oneExportAt("ann", () => held);
    await expect(oneExportAt("ann", async () => {})).rejects.toMatchObject({ status: 429 });
    const second = oneExportAt("bob", () => held);
    expect(EXPORTS_AT_ONCE).toBe(2);
    await expect(oneExportAt("cleo", async () => {})).rejects.toMatchObject({ status: 503 });
    open();
    await Promise.all([first, second]);
    await expect(oneExportAt("ann", async () => "again")).resolves.toBe("again");
  });

  it("agrees only to the privacy terms in force, the app's and the server's alike", () => {
    expect(CLOUD_TERMS_VERSION).toBe(APP_TERMS_VERSION);
  });

  it("names the download by the day", () => {
    expect(exportFileName(new Date(Date.UTC(2026, 11, 10, 23)))).toBe("kurviq-scenes-2026-12-10.zip");
  });
});

describe("the confirmation of Delete my account", () => {
  it("is the account's own address, typed", () => {
    expect(confirmsAccount(" Ann@Example.com ", "ann@example.com")).toBe(true);
    expect(confirmsAccount("ann@example.co", "ann@example.com")).toBe(false);
    expect(confirmsAccount("", "ann@example.com")).toBe(false);
    expect(confirmsAccount(undefined, "ann@example.com")).toBe(false);
  });
});

// -----------------------------------------------------------------------------
// with a real Postgres
// -----------------------------------------------------------------------------

const BASE = process.env.KURVIQ_TEST_PG;
const MIGRATIONS = fileURLToPath(new URL("../../online/server/migrations", import.meta.url));

/** a response that keeps what is written */
const fakeResponse = () => {
  const chunks: Buffer[] = [];
  let status = 0;
  let headers: Record<string, string> = {};
  const res = {
    headersSent: false,
    writeHead(code: number, head: Record<string, string>) {
      status = code;
      headers = head;
      this.headersSent = true;
      return this;
    },
    setHeader() {},
    write(chunk: Uint8Array | string) {
      chunks.push(Buffer.from(chunk));
      return true;
    },
    destroy() {},
    end(chunk?: Uint8Array | string) {
      if (chunk) {
        chunks.push(Buffer.from(chunk));
      }
    },
  };
  return { res, result: () => ({ status, headers, body: Buffer.concat(chunks) }) };
};

/** a request carrying a JSON body */
const fakeRequest = (method: string, body?: unknown) => {
  const data = body === undefined ? [] : [Buffer.from(JSON.stringify(body))];
  return Object.assign(Readable.from(data), { method, headers: { "content-type": "application/json" } });
};

describe.skipIf(!BASE)("export and delete in Postgres", () => {
  const dbName = `kurviq_account_test_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
  let admin: Sql;
  let sql: Sql;

  beforeAll(async () => {
    admin = connect(BASE!, 1);
    await admin.unsafe(`create database ${dbName}`);
    const url = new URL(BASE!);
    url.pathname = `/${dbName}`;
    sql = connect(url.toString(), 4);
    await migrate(sql, path.resolve(MIGRATIONS));
  });

  afterAll(async () => {
    await sql?.end();
    await admin?.unsafe(`drop database if exists ${dbName} with (force)`);
    await admin?.end();
  });

  const call = async (ctx: any, who: { sub: string; email: string; signedInAt?: number }, method: string, route: string, body?: unknown) => {
    const { res, result } = fakeResponse();
    const signedIn = who.signedInAt ? { signedInAt: who.signedInAt } : {};
    const handled = await handleAccount(ctx, { user: { sub: who.sub, email: who.email, name: null, avatar: null, verified: true, ...signedIn } } as any, fakeRequest(method, body) as any, res as any, new URL(route, "http://kurviq"));
    expect(handled).toBe(true);
    return result();
  };

  it("exports every own scene with images and comments, and deletes the account without touching others or Drive", async () => {
    forgetUserCache();
    const blobs = memoryBlobs();
    const rooms = new Rooms((sceneId) => roomStoreOf(sql, sceneId));
    const ctx = { sql, rooms, blobs, googleApiBase: "http://google.invalid" };
    const ann = { sub: `ann-${randomUUID()}`, email: `ann-${randomUUID()}@example.test` };
    const bob = { sub: `bob-${randomUUID()}`, email: `bob-${randomUUID()}@example.test` };
    // the accounts exist once they asked something
    expect((await call(ctx, ann, "GET", "/api/account")).status).toBe(200);
    expect((await call(ctx, bob, "GET", "/api/account")).status).toBe(200);
    const [annRow] = await sql<{ id: string }[]>`select id from users where google_sub = ${ann.sub}`;
    const [bobRow] = await sql<{ id: string }[]>`select id from users where google_sub = ${bob.sub}`;

    const scene = async (owner: string, name: string, extra = "") => {
      const [row] = await sql<{ id: string }[]>`insert into scenes (owner_id, name, name_key, seq, public_seq, trashed_at) values (${owner}, ${name}, ${name.toLowerCase()}, 1, ${extra === "public" ? 1 : null}, ${extra === "trash" ? new Date() : null}) returning id`;
      const el = { id: `r-${name}`, type: "image", fileId: `file-${name}`, version: 1, versionNonce: 1, index: "a0", isDeleted: false, x: 0, y: 0 };
      await sql`insert into elements (scene_id, id, seq, version, data) values (${row.id}, ${el.id}, 1, 1, ${sql.json(el)})`;
      await sql`insert into scene_docs (scene_id, seq, doc) values (${row.id}, 1, ${sql.json({ kurviqComments: [{ id: `c-${name}`, text: "hi" }] })})`;
      return row.id;
    };
    const image = async (sceneId: string, fileId: string, sha: string) => {
      await blobs.put(fileKey(sha), Buffer.from(`png-${sha}`), "image/png");
      await sql`insert into file_blobs (sha256, bytes) values (${sha}, 7) on conflict do nothing`;
      await sql`insert into scene_files (scene_id, file_id, sha256, mime, bytes) values (${sceneId}, ${fileId}, ${sha}, 'image/png', 7)`;
    };
    const plan = await scene(annRow.id, "Plan", "public");
    const old = await scene(annRow.id, "Old", "trash");
    const bobs = await scene(bobRow.id, "Bobs");
    await image(plan, "file-Plan", "a".repeat(64));
    await image(old, "file-Old", "b".repeat(64));
    await image(bobs, "file-Bobs", "a".repeat(64)); // the same bytes in Bob's scene
    await blobs.put(publicKey(plan), Buffer.from("{}"), "application/json");
    await sql`insert into scene_members (scene_id, user_id, email, role) values (${plan}, ${bobRow.id}, ${bob.email}, 'write')`;
    await sql`insert into scene_members (scene_id, user_id, email, role) values (${bobs}, ${annRow.id}, ${ann.email}, 'comment')`;
    await sql`insert into drive_accounts (user_id, sealed_refresh_token, backup) values (${annRow.id}, 'v1.sealed', 'own')`;
    await sql`insert into drive_files (user_id, scene_id, drive_file_id, role) values (${annRow.id}, ${plan}, 'drive-file-12345', 'backup')`;
    await sql`insert into jobs (kind, key, payload) values ('drive-backup', ${`drive-backup:${plan}`}, ${sql.json({ user: annRow.id, scene: plan })})`;
    await expect(call(ctx, ann, "PUT", "/api/account/consent", { version: "2026-01-01" })).rejects.toMatchObject({ status: 400 });
    expect((await call(ctx, ann, "PUT", "/api/account/consent", { version: "2026-12-11" })).status).toBe(200);

    // export
    const exported = await call(ctx, ann, "GET", "/api/account/export");
    expect(exported.status).toBe(200);
    expect(exported.headers["Content-Type"]).toBe("application/zip");
    const files = unzip(exported.body);
    expect([...files.keys()].sort((a, b) => a.localeCompare(b))).toEqual(["account.json", "scenes/Plan.excalidraw", "trash/Old.excalidraw"]);
    const planFile = JSON.parse(files.get("scenes/Plan.excalidraw")!.toString());
    expect(planFile.elements.map((el: { id: string }) => el.id)).toEqual(["r-Plan"]);
    expect(planFile.files["file-Plan"].dataURL).toBe(`data:image/png;base64,${Buffer.from(`png-${"a".repeat(64)}`).toString("base64")}`);
    expect(planFile.kurviqComments).toEqual([{ id: "c-Plan", text: "hi" }]);
    const about = JSON.parse(files.get("account.json")!.toString());
    expect(about.account.email).toBe(ann.email);
    expect(about.cloudPrivacyTerms.version).toBe("2026-12-11");
    expect(about.scenes.find((s: { name: string }) => s.name === "Plan").people).toEqual([expect.objectContaining({ email: bob.email, role: "write" })]);
    expect(about.sharedWithMe).toEqual([{ name: "Bobs", owner: bob.email, role: "comment" }]);
    expect(about.driveBackup.on).toBe(true);
    expect(JSON.stringify(about)).not.toContain("v1.sealed");

    // delete: a wrong address changes nothing
    await expect(call(ctx, ann, "DELETE", "/api/account", { email: "someone@example.test" })).rejects.toMatchObject({ status: 400 });
    expect(await sql`select 1 from users where id = ${annRow.id}`).toHaveLength(1);
    const deleted = await call(ctx, ann, "DELETE", "/api/account", { email: ann.email.toUpperCase() });
    expect(deleted.status).toBe(200);
    expect(JSON.parse(deleted.body.toString())).toMatchObject({ deleted: true, scenes: 2, images: 1 });
    // gone: the account, its scenes (trash too), their rows, the token, its jobs, its membership elsewhere
    expect(await sql`select 1 from users where id = ${annRow.id}`).toHaveLength(0);
    expect(await sql`select 1 from scenes where owner_id = ${annRow.id}`).toHaveLength(0);
    expect(await sql`select 1 from elements where scene_id in (${plan}, ${old})`).toHaveLength(0);
    expect(await sql`select 1 from drive_accounts where user_id = ${annRow.id}`).toHaveLength(0);
    expect(await sql`select 1 from scene_members where user_id = ${annRow.id}`).toHaveLength(0);
    // no job for it but the cleanup's (its public snapshot): nothing moves its Drive backup files to the bin (Drive is never touched)
    expect(await sql`select kind from jobs where (payload->>'user' = ${annRow.id} or key like ${`%${plan}%`}) and kind <> 'account-cleanup'`).toHaveLength(0);
    expect(await sql`select 1 from jobs where key = ${`account-cleanup:snapshot:${plan}`}`).toHaveLength(1);
    // R2: its public snapshot is gone; the image only it used is marked unused (files-gc removes it a day later, so
    // someone storing the same bytes meanwhile keeps them); the image Bob also uses stays in use
    expect(await blobs.has(publicKey(plan))).toBe(false);
    expect(await blobs.has(fileKey("b".repeat(64)))).toBe(true);
    expect(await sql`select 1 from file_blobs where sha256 = ${"b".repeat(64)} and unused_since is not null`).toHaveLength(1);
    expect(await sql`select 1 from file_blobs where sha256 = ${"a".repeat(64)} and unused_since is null`).toHaveLength(1);
    expect(await unusedFiles(sql)).not.toContain("b".repeat(64)); // not before a day
    await sql`update file_blobs set unused_since = now() - interval '25 hours' where sha256 = ${"b".repeat(64)}`;
    await collectFiles({ sql, blobs });
    expect(await blobs.has(fileKey("b".repeat(64)))).toBe(false);
    expect(await blobs.has(fileKey("a".repeat(64)))).toBe(true);
    // Bob keeps his scene and his image
    expect(await sql`select 1 from scenes where id = ${bobs}`).toHaveLength(1);
    expect(await sql`select 1 from scene_files where scene_id = ${bobs}`).toHaveLength(1);
    // a request still under way (a tab's refresh right after) doesn't make the account again: 401
    await expect(call(ctx, ann, "GET", "/api/account")).rejects.toMatchObject({ status: 401 });
    expect(await sql`select 1 from users where google_sub = ${ann.sub}`).toHaveLength(0);
    // the same Google account signing in again gets a new, empty account
    await userOf(sql, { sub: ann.sub, email: ann.email, name: null, avatar: null, verified: true }, { signIn: true });
    // (its requests carry that new sign-in's time; one from before the deletion is still refused: the boundary is kept)
    await expect(call(ctx, ann, "GET", "/api/account")).rejects.toMatchObject({ status: 401 });
    const again = await call(ctx, { ...ann, signedInAt: Date.now() + 1 }, "GET", "/api/account");
    expect(JSON.parse(again.body.toString())).toMatchObject({ usage: { scenes: 0 }, consent: null });
  });

  it("revokes the grant its sessions hold at Google (SERVER_STATE on: the sessions go with the account)", async () => {
    forgetUserCache();
    const config = {
      cookieKey: randomBytes(32).toString("base64"),
      driveTokenKey: randomBytes(32).toString("base64"),
      googleClientSecret: "secret",
      googleClientId: "client",
      googleApiBase: "http://google.invalid/fake-google",
    } as unknown as Config;
    const revokedTokens: string[] = [];
    const fakeFetch = (async (url: string, init: RequestInit) => {
      expect(url).toBe("http://google.invalid/fake-google/oauth/revoke");
      revokedTokens.push(new URLSearchParams(String(init.body)).get("token") ?? "");
      return new Response("{}", { status: 200 });
    }) as unknown as typeof fetch;
    const stateCtx = { sql, config, fetch: fakeFetch };
    const ctx = { sql, rooms: new Rooms((sceneId) => roomStoreOf(sql, sceneId)), blobs: memoryBlobs(), googleApiBase: "http://google.invalid", revokeGrant: (userId: string) => grantRevokerOf(stateCtx, userId) };
    const cid = { sub: `cid-${randomUUID()}`, email: `cid-${randomUUID()}@example.test` };
    expect((await call(ctx, cid, "GET", "/api/account")).status).toBe(200);
    const [row] = await sql<{ id: string }[]>`select id from users where google_sub = ${cid.sub}`;
    const keys = signInSettings(config)!.tokenKeys;
    // a browser and the local install, with the same grant (one refresh token is revoked once)
    await createSession(sql, keys, { userId: row.id, kind: "web", origin: null, refreshToken: "1//refresh-cid", drive: true });
    await createSession(sql, keys, { userId: row.id, kind: "install", origin: "http://draw.test", refreshToken: "1//refresh-cid", drive: true });
    // an agent the account allowed (bound to it) works until the deletion, and not a moment after
    const [{ agent_epoch: epoch }] = await sql<{ agent_epoch: number }[]>`select agent_epoch from users where id = ${row.id}`;
    expect(await boundValid(sql, { u: row.id, ae: epoch })).toBe(true);
    const deleted = await call(ctx, cid, "DELETE", "/api/account", { email: cid.email });
    expect(JSON.parse(deleted.body.toString())).toMatchObject({ deleted: true, revoked: true });
    expect(await boundValid(sql, { u: row.id, ae: epoch })).toBe(false);
    expect(revokedTokens).toEqual(["1//refresh-cid"]);
    expect(await sql`select 1 from sessions where user_id = ${row.id}`).toHaveLength(0);
    // an account without sessions on the server (SERVER_STATE off: they are in the Worker): nothing asked here
    const dan = { sub: `dan-${randomUUID()}`, email: `dan-${randomUUID()}@example.test` };
    expect((await call(ctx, dan, "GET", "/api/account")).status).toBe(200);
    const none = await call(ctx, dan, "DELETE", "/api/account", { email: dan.email });
    expect(JSON.parse(none.body.toString())).toMatchObject({ deleted: true, revoked: false });
    expect(revokedTokens).toEqual(["1//refresh-cid"]);
  });
});
