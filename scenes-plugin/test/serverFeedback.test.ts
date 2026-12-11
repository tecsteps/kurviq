// Phase 6: feedback, contact messages, short links, retention and the one-time
// D1 copy on Kurviq's server (online/server/src/feedback*.ts, contact.ts,
// pubLinks.ts, retention.ts, d1Import.ts; online/d1-export.mjs), and the
// Worker's side with SERVER_STATE on (online/worker/contact.ts, pubLinks.ts,
// retention.ts).
//
// The Postgres part needs a Postgres where it may make a scratch database:
//   KURVIQ_TEST_PG=postgres://kurviq@127.0.0.1:55432/postgres
import { mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { connect, migrate } from "../../online/server/src/db";
import { contactOf, contactSender, markEmailed, saveContact, CONTACT_PER_HOUR } from "../../online/server/src/contact";
import { FEEDBACK_PER_HOUR, feedbackSender, keyedHash, saveFeedback, senderKey, senderSecret } from "../../online/server/src/feedback";
import { handleFeedbackRoutes } from "../../online/server/src/feedbackRoutes";
import { importD1 } from "../../online/server/src/d1Import";
import { mayChange } from "../../online/server/src/pubLinks";
import { runRetention } from "../../online/server/src/retention";
import { keyedHash as workerKeyedHash, senderKey as workerSenderKey } from "../../online/worker/feedback";
import { storeOnServer } from "../../online/worker/contact";
import { pubFile } from "../../online/worker/pubLinks";
import { runRetention as workerRetention } from "../../online/worker/retention";
import { exportTarget, readTable, rowsOfWranglerJson } from "../../online/d1-export.mjs";

import type { Config } from "../../online/server/src/config";
import type { Sql } from "../../online/server/src/db";
import type { StateCtx } from "../../online/server/src/serverState";

// the Worker's modules import Durable Object classes (online/worker/stats.ts)
vi.mock("cloudflare:workers", () => ({ DurableObject: class {} }));

const COOKIE_KEY = Buffer.alloc(32, 7).toString("base64");
const ORIGIN = "https://kurviq.example";

describe("senders on both sides of the switch", () => {
  it("keys an address like the Worker", async () => {
    for (const ip of ["1.2.3.4", "2001:db8::1", "2001:db8:0:0:1::5", "::ffff:1.2.3.4"]) {
      expect(senderKey(ip)).toBe(workerSenderKey(ip));
    }
    const config = { cookieKey: COOKIE_KEY, edgeSecret: "x" };
    expect(await keyedHash(senderSecret(config), "feedback:1.2.3.4")).toBe(await workerKeyedHash(COOKIE_KEY, "feedback:1.2.3.4"));
    expect(await feedbackSender(config, "1.2.3.4")).toBe(await workerKeyedHash(COOKIE_KEY, "feedback:1.2.3.4"));
    expect(await contactSender(config, "2001:db8::9")).toBe(await workerKeyedHash(COOKIE_KEY, `contact:${workerSenderKey("2001:db8::9")}`));
  });

  it("falls back to EDGE_SECRET without a COOKIE_KEY", async () => {
    const a = await feedbackSender({ cookieKey: null, edgeSecret: "one" }, "1.2.3.4");
    const b = await feedbackSender({ cookieKey: null, edgeSecret: "two" }, "1.2.3.4");
    expect(a).toMatch(/^[0-9a-f]{24}$/);
    expect(a).not.toBe(b);
  });
});

describe("contact messages as the server takes them", () => {
  it("checks the shape again", () => {
    expect(contactOf({ name: "Anna", email: "a@example.com", message: "Hello" })).toEqual({ name: "Anna", email: "a@example.com", message: "Hello" });
    expect(contactOf({ email: "a@example.com", message: "Hello" })).toEqual({ name: "", email: "a@example.com", message: "Hello" });
    expect(contactOf({ email: "nope", message: "Hello" })).toBeNull();
    expect(contactOf({ email: "a@example.com", message: "  " })).toBeNull();
    expect(contactOf({ email: "a@example.com", message: "x".repeat(5001) })).toBeNull();
    expect(contactOf({ name: 5, email: "a@example.com", message: "x" })).toBeNull();
    expect(contactOf(null)).toBeNull();
  });
});

describe("may this person change a short link (Drive's word)", () => {
  const ctxWith = (status: number, body: unknown) => ({
    sql: null as unknown as Sql,
    googleApiBase: "http://google.test/fake-google/",
    publicOrigin: ORIGIN,
    fetch: vi.fn(async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch,
  });

  it("claims need edit on a file not in the bin, freeing edit or ownership", async () => {
    expect(await mayChange(ctxWith(200, { capabilities: { canEdit: true } }), "tok", "file-1234567", "claim")).toBe(true);
    expect(await mayChange(ctxWith(200, { capabilities: { canEdit: true }, trashed: true }), "tok", "file-1234567", "claim")).toBe("no-access");
    expect(await mayChange(ctxWith(200, { ownedByMe: true, trashed: true }), "tok", "file-1234567", "free")).toBe(true);
    expect(await mayChange(ctxWith(200, {}), "tok", "file-1234567", "free")).toBe("no-access");
  });

  it("tells Google's trouble from a refusal", async () => {
    expect(await mayChange(ctxWith(401, {}), "tok", "file-1234567", "claim")).toBe("signed-out");
    expect(await mayChange(ctxWith(404, {}), "tok", "file-1234567", "claim")).toBe("no-access");
    expect(await mayChange(ctxWith(503, {}), "tok", "file-1234567", "claim")).toBe("unreachable");
    expect(await mayChange(ctxWith(403, { error: { errors: [{ reason: "userRateLimitExceeded" }] } }), "tok", "file-1234567", "claim")).toBe("unreachable");
    const broken = { ...ctxWith(200, {}), fetch: (async () => Promise.reject(new Error("down"))) as unknown as typeof fetch };
    expect(await mayChange(broken, "tok", "file-1234567", "claim")).toBe("unreachable");
  });

  it("asks Drive under the configured base", async () => {
    const ctx = ctxWith(200, { capabilities: { canEdit: true } });
    await mayChange(ctx, "tok", "file-1234567", "claim");
    expect(String((ctx.fetch as unknown as ReturnType<typeof vi.fn>).mock.calls[0][0])).toMatch(/^http:\/\/google\.test\/fake-google\/drive\/v3\/files\/file-1234567\?fields=/);
  });
});

describe("the D1 export", () => {
  it("reads wrangler's --json answer", () => {
    expect(rowsOfWranglerJson(JSON.stringify([{ results: [{ id: 1 }, { id: 2 }], success: true, meta: {} }]))).toEqual([{ id: 1 }, { id: 2 }]);
    expect(() => rowsOfWranglerJson(JSON.stringify([{ success: false }]))).toThrow(/refused/);
  });

  it("reads a table a page at a time", () => {
    const all = Array.from({ length: 1203 }, (_, i) => ({ id: i + 1 }));
    const asked: string[] = [];
    const rows = readTable("feedback", "id", (sql: string) => {
      asked.push(sql);
      const [, limit, offset] = /LIMIT (\d+) OFFSET (\d+)/.exec(sql)!.map(Number);
      return all.slice(offset, offset + limit);
    });
    expect(rows).toHaveLength(1203);
    expect(asked).toHaveLength(3);
    expect(asked[0]).toBe("SELECT * FROM feedback ORDER BY id LIMIT 500 OFFSET 0");
  });

  it("writes only ~/kurviq-d1-export.json, never through a link", () => {
    const home = mkdtempSync(path.join(tmpdir(), "kq-d1-home-"));
    try {
      expect(exportTarget(home)).toBe(path.join(home, "kurviq-d1-export.json"));
      symlinkSync(path.join(home, "elsewhere.json"), path.join(home, "kurviq-d1-export.json"));
      expect(exportTarget(home)).toBeInstanceOf(Error);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe("the Worker with SERVER_STATE on", () => {
  const env = { SERVER_STATE: "on", CLOUD_ORIGIN: "http://server.test", EDGE_SECRET: "secret" };
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("stores a contact message on the server and notes the email there", async () => {
    const calls: Array<{ url: string; body: string; ip: string | null }> = [];
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      const headers = new Headers(init.headers);
      calls.push({ url, body: init.body ? await new Response(init.body).text() : "", ip: headers.get("x-kurviq-ip") });
      return new Response(JSON.stringify(url.endsWith("/emailed") ? { ok: true } : { id: 41 }), { status: 200, headers: { "Content-Type": "application/json" } });
    });
    const stored = await storeOnServer(env as never, { name: "", email: "a@example.com", message: "Hi" }, "9.9.9.9");
    expect(stored).toMatchObject({ id: 41 });
    await (stored as { emailed: () => Promise<unknown> }).emailed();
    expect(calls.map((call) => call.url)).toEqual(["http://server.test/internal/contact", "http://server.test/internal/contact/41/emailed"]);
    expect(JSON.parse(calls[0].body)).toEqual({ name: "", email: "a@example.com", message: "Hi" });
    expect(calls[0].ip).toBe("9.9.9.9");
  });

  it("says when the server limits or is away", async () => {
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ error: "too many" }), { status: 429, headers: { "Content-Type": "application/json" } }));
    expect(await storeOnServer(env as never, { name: "", email: "a@example.com", message: "Hi" }, "1.1.1.1")).toBe("limited");
    vi.stubGlobal("fetch", async () => Promise.reject(new Error("down")));
    expect(await storeOnServer(env as never, { name: "", email: "a@example.com", message: "Hi" }, "1.1.1.1")).toBe("unavailable");
  });

  it("looks short links up on the server", async () => {
    vi.stubGlobal("fetch", async (url: string) =>
      url.endsWith("/internal/pub/my-talk")
        ? new Response(JSON.stringify({ fileId: "file-1234567" }), { status: 200, headers: { "Content-Type": "application/json" } })
        : new Response("{}", { status: 404 }),
    );
    expect(await pubFile(env as never, "my-talk")).toBe("file-1234567");
    expect(await pubFile(env as never, "other")).toBeNull();
    expect(await pubFile(env as never, "Not A Name")).toBeNull();
  });

  it("leaves D1's retention alone", async () => {
    const prepare = vi.fn();
    expect(await workerRetention({ ...env, FEEDBACK: { prepare, batch: vi.fn() } } as never)).toEqual({ skipped: expect.stringContaining("SERVER_STATE on") });
    expect(prepare).not.toHaveBeenCalled();
  });
});

const BASE = process.env.KURVIQ_TEST_PG;
const MIGRATIONS = fileURLToPath(new URL("../../online/server/migrations", import.meta.url));

describe.skipIf(!BASE)("in Postgres", () => {
  const dbName = `kurviq_feedback_test_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
  let admin: Sql;
  let sql: Sql;
  let ctx: StateCtx;
  let google: ReturnType<typeof vi.fn>;

  beforeAll(async () => {
    admin = connect(BASE!, 1);
    await admin.unsafe(`create database ${dbName}`);
    const url = new URL(BASE!);
    url.pathname = `/${dbName}`;
    sql = connect(url.toString(), 4);
    await migrate(sql, path.resolve(MIGRATIONS));
    google = vi.fn(async () => new Response(JSON.stringify({ capabilities: { canEdit: true } }), { status: 200 }));
    const config = { publicOrigin: ORIGIN, cookieKey: COOKIE_KEY, edgeSecret: "x", googleApiBase: "http://google.test" } as Config;
    ctx = { sql, config, fetch: google as unknown as typeof fetch };
  });

  afterAll(async () => {
    await sql?.end();
    await admin?.unsafe(`drop database if exists ${dbName} with (force)`);
    await admin?.end();
  });

  const call = (method: string, pathname: string, { body, origin = ORIGIN, ip = "1.2.3.4", token }: { body?: unknown; origin?: string | null; ip?: string; token?: string } = {}) => {
    const headers: Record<string, string> = { "cf-connecting-ip": ip };
    if (origin) headers.Origin = origin;
    if (token) headers.Authorization = `Bearer ${token}`;
    if (body !== undefined) headers["Content-Type"] = "application/json";
    return handleFeedbackRoutes(new Request(new URL(pathname, ORIGIN), { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }), ctx);
  };

  const report = (i: number) => ({ kind: "bug", title: `Broken thing ${i}`, text: "It does not work at all, please fix." });

  it("takes feedback from Kurviq's pages, at most 10 per sender and hour", async () => {
    expect((await call("POST", "/api/feedback", { body: report(0), origin: "https://evil.example" }))!.status).toBe(403);
    expect((await call("GET", "/api/feedback"))!.status).toBe(405);
    expect((await call("POST", "/api/feedback", { body: { kind: "bug", title: "x", text: "y" } }))!.status).toBe(400);
    for (let i = 0; i < FEEDBACK_PER_HOUR; i++) {
      const res = await call("POST", "/api/feedback", { body: report(i), ip: "5.5.5.5" }); // NOSONAR S9382: in order on purpose (the quota counts them)
      expect(res!.status).toBe(200);
    }
    const over = await call("POST", "/api/feedback", { body: report(99), ip: "5.5.5.5" });
    expect(over!.status).toBe(429);
    expect((await call("POST", "/api/feedback", { body: report(99), ip: "6.6.6.6" }))!.status).toBe(200);
    const [row] = await sql<{ sender: string; source: string }[]>`select sender, source from feedback order by id limit 1`;
    expect(row.source).toBe("app");
    expect(row.sender).toBe(await workerKeyedHash(COOKIE_KEY, "feedback:5.5.5.5"));
  });

  it("lets parallel requests not pass the quota together", async () => {
    const sender = "parallel-sender";
    const results = await Promise.all(Array.from({ length: 20 }, (_, i) => saveFeedback(sql, report(i), { source: "agent", sender })));
    expect(results.filter((result) => "id" in result)).toHaveLength(FEEDBACK_PER_HOUR);
  });

  it("stores contact messages with their quotas and notes the email", async () => {
    const sender = await contactSender(ctx.config, "7.7.7.7");
    const ids: Array<number | null> = [];
    for (let i = 0; i <= CONTACT_PER_HOUR; i++) {
      ids.push(await saveContact(sql, { name: "", email: "a@example.com", message: `Hello ${i}` }, sender)); // NOSONAR S9382: in order on purpose (the quota counts them)
    }
    expect(ids.slice(0, CONTACT_PER_HOUR).every((id) => typeof id === "number")).toBe(true);
    expect(ids[CONTACT_PER_HOUR]).toBeNull();
    const res = await call("POST", "/internal/contact", { body: { name: "Ben", email: "b@example.com", message: "Hi there" }, ip: "8.8.8.8" });
    const { id } = (await res!.json()) as { id: number };
    expect(res!.status).toBe(200);
    expect((await call("POST", `/internal/contact/${id}/emailed`))!.status).toBe(200);
    expect((await call("POST", "/internal/contact/999999/emailed"))!.status).toBe(404);
    expect((await call("POST", "/internal/contact", { body: { email: "bad", message: "x" } }))!.status).toBe(400);
    const [row] = await sql<{ emailed: number; name: string }[]>`select emailed, name from contact_messages where id = ${id}`;
    expect(row).toEqual({ emailed: 1, name: "Ben" });
    expect(await markEmailed(sql, id)).toBe(true);
  });

  it("serves short links like the Worker did", async () => {
    const fileId = "drivefile-abcdef";
    expect((await call("POST", "/api/pub", { body: { fileId, name: "my-talk" } }))!.status).toBe(401);
    expect((await call("POST", "/api/pub", { body: { fileId, name: "my-talk" }, token: "token-1234567", origin: "https://evil.example" }))!.status).toBe(403);
    expect((await call("POST", "/api/pub", { body: { fileId, name: "My Talk" }, token: "token-1234567" }))!.status).toBe(400);
    const claimed = await call("POST", "/api/pub", { body: { fileId, name: "my-talk" }, token: "token-1234567", origin: "http://draw.test" });
    expect(claimed!.status).toBe(200);
    expect(claimed!.headers.get("Access-Control-Allow-Origin")).toBe("http://draw.test");
    expect(await (await call("GET", "/api/pub/my-talk"))!.json()).toEqual({ fileId });
    expect(await (await call("GET", `/api/pub?file=${fileId}`))!.json()).toEqual({ name: "my-talk" });
    expect((await call("GET", "/api/pub/%zz"))!.status).toBe(400);
    expect((await call("POST", "/api/pub", { body: { fileId: "other-file-123", name: "my-talk" }, token: "token-1234567" }))!.status).toBe(409);
    // a new name frees the old one
    expect((await call("POST", "/api/pub", { body: { fileId, name: "my-new-talk" }, token: "token-1234567" }))!.status).toBe(200);
    expect((await call("GET", "/api/pub/my-talk"))!.status).toBe(404);
    expect(await (await call("GET", "/internal/pub/my-new-talk"))!.json()).toEqual({ fileId });
    expect((await call("GET", "/internal/pub/my-talk"))!.status).toBe(404);
    // the file imported into a link-readable cloud scene: its id (D19)
    const [user] = await sql<{ id: string }[]>`insert into users (google_sub, email) values ('pub-owner', 'o@example.com') returning id`;
    const [scene] = await sql<{ id: string }[]>`insert into scenes (owner_id, name, name_key, link_access) values (${user.id}, 'Talk', 'talk', 'read') returning id`;
    await sql`insert into drive_files (user_id, scene_id, drive_file_id, role) values (${user.id}, ${scene.id}, ${fileId}, 'import')`;
    expect(await (await call("GET", "/api/pub/my-new-talk"))!.json()).toEqual({ fileId: scene.id });
    await sql`update scenes set link_access = 'none' where id = ${scene.id}`;
    expect(await (await call("GET", "/api/pub/my-new-talk"))!.json()).toEqual({ fileId });
    // Drive refuses: the link stays
    google.mockImplementationOnce(async () => new Response("{}", { status: 403 }));
    expect((await call("DELETE", "/api/pub/my-new-talk", { token: "token-1234567" }))!.status).toBe(403);
    expect((await call("DELETE", "/api/pub/my-new-talk", { token: "token-1234567" }))!.status).toBe(200);
    expect((await call("GET", "/api/pub/my-new-talk"))!.status).toBe(404);
    expect((await call("OPTIONS", "/api/pub", { origin: "http://localhost:3001" }))!.status).toBe(204);
    expect(await call("GET", "/api/scenes")).toBeNull();
  });

  it("deletes what is past its retention", async () => {
    const now = Date.now();
    const old = new Date(now - 3 * 365 * 86_400_000);
    const yesterday = new Date(now - 2 * 86_400_000);
    await sql`insert into feedback (created_at, kind, title, text, source, sender) values (${old}, 'bug', 'old one', 'very old report', 'app', 'h1'), (${yesterday}, 'bug', 'recent', 'a recent report', 'app', 'h2')`;
    await sql`insert into contact_messages (created_at, email, message, sender) values (${new Date(now - 400 * 86_400_000)}, 'x@example.com', 'old', 'h3'), (${yesterday}, 'y@example.com', 'new', 'h4')`;
    await sql`insert into oauth_codes_used (code_id, expires_at) values ('gone-code-1234567', ${new Date(now - 1000)}), ('kept-code-1234567', ${new Date(now + 60_000)})`;
    // the trash: 31 days in it goes for good (with its short link), 29 days and not trashed stay
    const [owner] = await sql<{ id: string }[]>`insert into users (google_sub, email) values ('trash-owner', 't@example.com') returning id`;
    const trashed = async (name: string, days: number | null) =>
      (await sql<{ id: string }[]>`insert into scenes (owner_id, name, name_key, trashed_at) values (${owner.id}, ${name}, ${name.toLowerCase()}, ${days === null ? null : new Date(now - days * 86_400_000)}) returning id`)[0].id;
    const expired = await trashed("Expired", 31);
    await trashed("Recent", 29);
    await trashed("Kept", null);
    await sql`insert into pub_links (name, file_id) values ('expired-talk', ${expired})`;
    const done = await runRetention(sql, now);
    expect(done.trash).toBe("deleted 1");
    expect((await sql<{ name: string }[]>`select name from scenes where owner_id = ${owner.id} order by name`).map((row) => row.name)).toEqual(["Kept", "Recent"]);
    expect(await sql`select 1 from pub_links where name = 'expired-talk'`).toHaveLength(0);
    expect(done.feedback).toMatch(/^deleted 1, sender removed from /);
    expect(done.contact_messages).toMatch(/^deleted 1, /);
    expect(await sql`select 1 from feedback where title = 'old one'`).toHaveLength(0);
    expect((await sql<{ sender: string }[]>`select sender from feedback where title = 'recent'`)[0].sender).toBe("");
    expect((await sql<{ sender: string }[]>`select sender from contact_messages where message = 'new'`)[0].sender).toBe("");
    expect((await sql<{ code_id: string }[]>`select code_id from oauth_codes_used`).map((row) => row.code_id)).toEqual(["kept-code-1234567"]);
  });

  it("copies D1 once: again copies nothing, ids and sequences carry on", async () => {
    const data = {
      feedback: [{ id: 5000, created_at: "2026-11-01T10:00:00.000Z", kind: "change", title: "From D1", text: "copied from d1", scene: null, source: "agent", sender: "", status: "planned", note: "later" }],
      contact_messages: [{ id: 7000, created_at: "2026-11-02T10:00:00.000Z", name: null, email: "c@example.com", message: "from d1", sender: "", emailed: 1, status: "answered" }],
      pub_links: [{ name: "from-d1", file_id: "d1-file-123456", created_at: "2026-10-01T00:00:00.000Z" }],
      stats_hourly: [
        { hour: "2026-11-01T10", metric: "views", dim: "app", value: 12 },
        { hour: "2026-11-01T10", metric: "views_country", dim: "DE", value: 7 },
      ],
      stats_daily: [{ day: "2026-11-01", metric: "visitors", dim: "all", value: 9 }],
    };
    const first = await importD1(sql, data);
    expect(first).toEqual({
      feedback: { rows: 1, copied: 1 },
      contact_messages: { rows: 1, copied: 1 },
      pub_links: { rows: 1, copied: 1 },
      stats_hourly: { rows: 2, copied: 2 },
      stats_daily: { rows: 1, copied: 1 },
    });
    const second = await importD1(sql, data);
    expect(Object.values(second).every((table) => table.copied === 0)).toBe(true);
    const [fb] = await sql<{ status: string; note: string; created_at: Date }[]>`select status, note, created_at from feedback where id = 5000`;
    expect(fb.status).toBe("planned");
    expect(fb.created_at.toISOString()).toBe("2026-11-01T10:00:00.000Z");
    const saved = await saveFeedback(sql, report(1), { source: "app", sender: "after-import" });
    expect("id" in saved && saved.id).toBeGreaterThan(5000);
    const contact = await saveContact(sql, { name: "", email: "d@example.com", message: "after" }, "after-import");
    expect(contact).toBeGreaterThan(7000);
    expect((await sql<{ value: number }[]>`select value from stats_hourly where hour = '2026-11-01T10' and metric = 'views'`)[0].value).toBe(12);
  });

  it("a D1 row whose id the server gave to another row meanwhile gets a new id and is reported, once", async () => {
    // the server stored a report under 9000 before the (late) import; D1 has a different 9000 and the same 9001
    await sql`insert into feedback (id, created_at, kind, title, text, source, sender) values (9000, now(), 'bug', 'server one', 'stored by the server', 'app', '')`;
    await sql`insert into feedback (id, created_at, kind, title, text, source, sender) values (9001, '2026-11-05T10:00:00Z', 'bug', 'same', 'the same report', 'app', '')`;
    const data = {
      feedback: [
        { id: 9000, created_at: "2026-11-04T10:00:00.000Z", kind: "bug", title: "D1 one", text: "stored by the Worker", scene: null, source: "app", sender: "", status: "new", note: null },
        { id: 9001, created_at: "2026-11-05T10:00:00.000Z", kind: "bug", title: "same", text: "the same report", scene: null, source: "app", sender: "", status: "done", note: null },
      ],
    };
    const first = await importD1(sql, data);
    expect(first.feedback.copied).toBe(1);
    expect(first.feedback.renumbered).toHaveLength(1);
    const { from, to } = first.feedback.renumbered![0];
    expect(from).toBe(9000);
    expect(to).toBeGreaterThan(9001);
    expect((await sql<{ title: string }[]>`select title from feedback where id = ${to}`)[0].title).toBe("D1 one");
    expect((await sql<{ title: string }[]>`select title from feedback where id = 9000`)[0].title).toBe("server one");
    const again = await importD1(sql, data);
    expect(again.feedback).toEqual({ rows: 2, copied: 0 });
    expect(await sql`select 1 from feedback where title = 'D1 one'`).toHaveLength(1);
  });
});
