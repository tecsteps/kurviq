// short_link on Kurviq cloud scenes: the tab's side (src/online/cloudShortLink.ts),
// the Worker's with SERVER_STATE off (online/worker/cloud.ts: the server says
// the role, D1 keeps the name, online/worker/pubStore.ts) and the server's
// storage with the Drive files' short links (online/server/src/pubLinks.ts,
// sharing.ts; its route is in the permission matrix: shortLink.read / .change).
//
// The Postgres part needs a Postgres where it may make a scratch database:
//   KURVIQ_TEST_PG=postgres://kurviq@127.0.0.1:55432/postgres
import { DatabaseSync } from "node:sqlite";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { cloudShortLink, cloudShortLinkAnswer } from "../src/online/cloudShortLink";
import { seal } from "../../online/worker/auth";
import { handleCloud } from "../../online/worker/cloud";
import { handlePubApi } from "../../online/worker/pubLinks";
import { handleSharedPage } from "../../online/worker/shared";
import { PRIVATE_PUB } from "../src/online/pubName";
import { connect, migrate } from "../../online/server/src/db";
import { claimPubName, pubNameOf, publicCloudScene } from "../../online/server/src/pubLinks";
import { deleteScene } from "../../online/server/src/store";

import type { CloudShortLinkDeps } from "../src/online/cloudShortLink";
import type { Sql } from "../../online/server/src/db";

// the Worker's modules import Durable Object classes (online/worker/stats.ts)
vi.mock("cloudflare:workers", () => ({ DurableObject: class {} }));

const SCENE = "0f1e2d3c-4b5a-4968-8776-655443322110";
const ORIGIN = "https://kurviq.com";

/** the tab's dependencies, in memory: the server's answers and what was asked */
const tabDeps = (over: Partial<CloudShortLinkDeps> & { role?: "owner" | "write" | "read"; link?: "none" | "read" | "write"; name?: string | null } = {}) => {
  const calls: string[] = [];
  let name = over.name ?? null;
  let link = over.link ?? "none";
  const deps: CloudShortLinkDeps = {
    idOf: async () => SCENE,
    flush: async () => calls.push("flush"),
    isLocalOnly: () => false,
    setLinkAccess: async (_id, access) => {
      calls.push(`link ${access}`);
      link = access as typeof link;
    },
    shortLink: async () => ({ name, role: over.role ?? "owner", linkAccess: link }),
    setShortLink: async (_id, wanted) => {
      calls.push(`short ${wanted}`);
      name = wanted;
      return { name };
    },
    origin: ORIGIN,
    ...over,
  };
  return { deps, calls };
};

describe("short_link on a cloud scene (the tab)", () => {
  it("reads the links without changing anything", async () => {
    const { deps, calls } = tabDeps({ name: "my-talk", link: "read" });
    expect(await cloudShortLink({ name: "Talk" }, deps)).toEqual({
      scene: "Talk",
      shortLink: `${ORIGIN}/pub/my-talk`,
      longLink: `${ORIGIN}/s/${SCENE}/Talk`,
      presentLink: `${ORIGIN}/pub/my-talk?present`,
      generalAccess: "reader",
      yourRole: "owner",
    });
    expect(calls).toEqual([]);
  });

  it("claims a short name, frees it again, and keeps the one it has", async () => {
    const { deps, calls } = tabDeps();
    expect((await cloudShortLink({ name: "Talk", shortName: "my-talk" }, deps)).shortLink).toBe(`${ORIGIN}/pub/my-talk`);
    expect((await cloudShortLink({ name: "Talk", shortName: "my-talk" }, deps)).shortLink).toBe(`${ORIGIN}/pub/my-talk`);
    const freed = await cloudShortLink({ name: "Talk", shortName: null }, deps);
    expect(freed.shortLink).toBeNull();
    expect(freed.presentLink).toBe(`${ORIGIN}/s/${SCENE}/Talk?present`);
    expect(calls).toEqual(["short my-talk", "short null"]);
  });

  it("sets the link access in the cloud's words, and says when only its people can open it", async () => {
    const { deps, calls } = tabDeps();
    const restricted = await cloudShortLink({ name: "Talk" }, deps);
    expect(restricted.generalAccess).toBe("restricted");
    expect(restricted.note).toMatch(/Only people the scene is shared with/);
    expect((await cloudShortLink({ name: "Talk", access: "reader" }, deps)).generalAccess).toBe("reader");
    expect((await cloudShortLink({ name: "Talk", access: "writer" }, deps)).generalAccess).toBe("writer");
    expect((await cloudShortLink({ name: "Talk", access: "restricted" }, deps)).generalAccess).toBe("restricted");
    expect(calls).toEqual(["link read", "link write", "link none"]);
  });

  it("names a commenter link in its own word", () => {
    expect(cloudShortLinkAnswer({ origin: ORIGIN, sceneId: SCENE, scene: "A b", short: null, linkAccess: "comment", role: "write" })).toMatchObject({ generalAccess: "commenter", longLink: `${ORIGIN}/s/${SCENE}/A%20b` });
  });

  it("passes the server's refusals on (a reader's short link, a non-owner's link access)", async () => {
    const refuse = (message: string) => async () => {
      throw new Error(message);
    };
    const reader = tabDeps({ role: "read", setShortLink: refuse("You have read-only access to this scene") });
    await expect(cloudShortLink({ name: "Talk", shortName: "my-talk" }, reader.deps)).rejects.toThrow(/read-only/);
    const editor = tabDeps({ role: "write", setLinkAccess: refuse("Only the scene's owner can do this") });
    await expect(cloudShortLink({ name: "Talk", access: "reader" }, editor.deps)).rejects.toThrow(/owner/);
  });

  it("puts a new scene in the cloud first; a local-only scene has no link", async () => {
    let known: string | null = null;
    const fresh = tabDeps({
      idOf: async () => known,
      flush: async () => {
        known = SCENE;
      },
    });
    expect((await cloudShortLink({ name: "New" }, fresh.deps)).longLink).toBe(`${ORIGIN}/s/${SCENE}/New`);
    const never = tabDeps({ idOf: async () => null });
    await expect(cloudShortLink({ name: "New" }, never.deps)).rejects.toThrow(/not in Kurviq cloud yet/);
    const local = tabDeps({ isLocalOnly: () => true });
    await expect(cloudShortLink({ name: "Mine" }, local.deps)).rejects.toThrow(/kept in this browser only/);
  });
});

/** D1 on node:sqlite (prepare / bind / first / run / batch as a transaction) */
const fakeD1 = () => {
  const db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE pub_links (name TEXT PRIMARY KEY, file_id TEXT NOT NULL UNIQUE, created_at TEXT NOT NULL)");
  const statement = (sql: string, values: unknown[] = []): any => ({
    bind: (...next: unknown[]) => statement(sql, next),
    first: async () => (db.prepare(sql).get(...(values as any[])) as any) ?? null,
    run: async () => db.prepare(sql).run(...(values as any[])),
    all: async () => ({ results: db.prepare(sql).all(...(values as any[])) }),
    exec: () => db.prepare(sql).run(...(values as any[])),
  });
  return {
    prepare: (sql: string) => statement(sql),
    batch: async (statements: any[]) => {
      db.exec("BEGIN");
      try {
        statements.forEach((item) => item.exec());
        db.exec("COMMIT");
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    },
  };
};

describe("a cloud scene's short link in the Worker (SERVER_STATE off: D1)", () => {
  afterEach(() => vi.restoreAllMocks());

  const COOKIE_KEY = Buffer.alloc(32, 9).toString("base64");
  const env = { COOKIE_KEY, CLOUD_SCENES: "on", CLOUD_ORIGIN: "http://server.test", EDGE_SECRET: "edge-secret", SERVER_STATE: "off", FEEDBACK: fakeD1() } as any;

  /** the server: GET /short-link answers the role it has for the person and their own entry's (404: no access) */
  const server = (role: string | null, entry: string | null = role) =>
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input: any, init: any) => {
      const url = new URL(String(input));
      expect(init?.method).toBe("GET"); // only asked, never told to store (that is D1's here)
      if (url.pathname === `/api/scenes/drive/${SCENE}`) {
        return new Response(JSON.stringify({ error: "No public cloud scene for this file" }), { status: 404 }); // not link-readable
      }
      expect(url.pathname).toBe(`/api/scenes/${SCENE}/short-link`);
      return role ? new Response(JSON.stringify({ name: null, role, entry, linkAccess: "read" }), { status: 200 }) : new Response(JSON.stringify({ error: "Scene not found" }), { status: 404 });
    });

  const call = async (method: string, body?: unknown, origin = ORIGIN) => {
    const session = { a: "t", ae: Date.now() + 60_000, r: "r", drive: false, sub: "sub-1", user: { email: "fabian@example.com", name: "Fabian", verified: true } };
    const cookie = `kq_google=${await seal(env, session, "kq_google")}`;
    const url = new URL(`${ORIGIN}/api/scenes/${SCENE}/short-link`);
    const request = new Request(url, { method, headers: { Cookie: cookie, Origin: origin, ...(body ? { "Content-Type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined });
    const res = (await handleCloud(request, env, url))!;
    return { status: res.status, body: (await res.json()) as any };
  };

  it("an editor claims, reads and frees it; the page's lookup finds the scene", async () => {
    server("write");
    expect(await call("PUT", { name: "cloud-talk" })).toEqual({ status: 200, body: { name: "cloud-talk" } });
    expect(await call("GET")).toEqual({ status: 200, body: { name: "cloud-talk", role: "write", entry: "write", linkAccess: "read" } });
    // the lookup names no scene only its people may open (they open it through the page, which asks for them)
    const looked = await handlePubApi(new Request(`${ORIGIN}/api/pub/cloud-talk`), env);
    expect(looked!.status).toBe(404);
    expect(await looked!.text()).not.toContain(SCENE);
    expect(await call("PUT", { name: "Not A Name" })).toMatchObject({ status: 400 });
    expect(await call("DELETE")).toEqual({ status: 200, body: { name: null } });
    expect((await handlePubApi(new Request(`${ORIGIN}/api/pub/cloud-talk`), env))!.status).toBe(404);
  });

  it("a private scene's short link: signed out the lookup and the page say only that it is private (never its id); its people, signed in, get the id", async () => {
    server("write");
    await call("PUT", { name: "team-talk" });
    vi.restoreAllMocks();
    let member = true;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input: any, init: any) => {
      const url = new URL(String(input));
      const signedIn = !!new Headers(init?.headers).get("x-kurviq-user");
      if (url.pathname === `/api/scenes/drive/${SCENE}/scene` && signedIn && member) {
        return new Response(JSON.stringify({ id: SCENE, name: "Team" }), { status: 200 });
      }
      return new Response(JSON.stringify({ error: "No public cloud scene for this file" }), { status: 404 });
    });
    const out = (await handlePubApi(new Request(`${ORIGIN}/api/pub/team-talk`), env))!;
    expect(out.status).toBe(404);
    const outText = await out.text();
    expect(JSON.parse(outText)).toMatchObject({ private: true });
    expect(outText).not.toContain(SCENE);
    const session = { a: "t", ae: Date.now() + 60_000, r: "r", drive: false, sub: "sub-1", user: { email: "fabian@example.com", name: "Fabian", verified: true } };
    const cookie = `kq_google=${await seal(env, session, "kq_google")}`;
    const mine = (await handlePubApi(new Request(`${ORIGIN}/api/pub/team-talk`, { headers: { Cookie: cookie } }), env))!;
    expect({ status: mine.status, body: await mine.json() }).toEqual({ status: 200, body: { fileId: SCENE } });
    member = false;
    const stranger = (await handlePubApi(new Request(`${ORIGIN}/api/pub/team-talk`, { headers: { Cookie: cookie } }), env))!;
    expect(stranger.status).toBe(404);
    expect(await stranger.text()).not.toContain(SCENE);
    // the page (signed out): its meta names the link as private, so the app offers to sign in
    const written: string[] = [];
    vi.stubGlobal(
      "HTMLRewriter",
      class {
        on(_selector: string, handler: { element?: (el: unknown) => void }) {
          handler.element?.({ setInnerContent: () => {}, setAttribute: () => {}, append: (html: string) => written.push(html) });
          return this;
        }
        transform(page: Response) {
          return page;
        }
      },
    );
    const assets = { fetch: async () => new Response("<html><head></head></html>", { headers: { "Content-Type": "text/html" } }) } as any;
    await handleSharedPage(new Request(`${ORIGIN}/pub/team-talk`), env, assets, () => {});
    vi.unstubAllGlobals();
    expect(written.join("")).toContain(`<meta name="kurviq-pub" content="team-talk ${PRIVATE_PUB}">`);
    expect(written.join("")).not.toContain(SCENE);
  });

  it("a name another file holds is taken", async () => {
    await env.FEEDBACK.prepare("INSERT INTO pub_links (name, file_id, created_at) VALUES (?, ?, ?)").bind("drive-talk", "driveFile123456", "x").run();
    server("owner");
    expect(await call("PUT", { name: "drive-talk" })).toMatchObject({ status: 409 });
  });

  it("a reader may read it but not change it; without access the server's 404 stands", async () => {
    server("read");
    expect(await call("GET")).toMatchObject({ status: 200, body: { role: "read" } });
    expect(await call("PUT", { name: "reader-talk" })).toMatchObject({ status: 403, body: { error: "You have read-only access to this scene" } });
    expect(await call("DELETE")).toMatchObject({ status: 403 });
    vi.restoreAllMocks();
    server(null);
    expect(await call("GET")).toMatchObject({ status: 404 });
    expect(await call("PUT", { name: "stranger-talk" })).toMatchObject({ status: 404 });
  });

  it("an editor through the link only (not added) can't change it: the name would outlive the link", async () => {
    server("write", null);
    expect(await call("PUT", { name: "link-talk" })).toMatchObject({ status: 403, body: { error: "Only the owner and people the owner added with edit access can change its short link" } });
    expect(await call("DELETE")).toMatchObject({ status: 403 });
    vi.restoreAllMocks();
    server("write", "read"); // added as Can view, the link gives Can edit
    expect(await call("PUT", { name: "link-talk" })).toMatchObject({ status: 403 });
  });

  it("a refused claim has its body read all the same (unread, wrangler dev broke the connection's next request: a 503)", async () => {
    server(null);
    const session = { a: "t", ae: Date.now() + 60_000, r: "r", drive: false, sub: "sub-1", user: { email: "stranger@example.com", name: "S", verified: true } };
    const url = new URL(`${ORIGIN}/api/scenes/${SCENE}/short-link`);
    const request = new Request(url, {
      method: "PUT",
      headers: { Cookie: `kq_google=${await seal(env, session, "kq_google")}`, Origin: ORIGIN, "Content-Type": "application/json" },
      body: JSON.stringify({ name: "stolen-name" }),
    });
    expect((await handleCloud(request, env, url))!.status).toBe(404);
    expect(request.bodyUsed).toBe(true);
  });

  it("changes come only from Kurviq's pages", async () => {
    server("owner");
    expect(await call("PUT", { name: "evil-talk" }, "https://evil.example")).toMatchObject({ status: 403 });
  });

  it("the Drive short-link API can't claim or free a cloud scene's", async () => {
    const res = await handlePubApi(
      new Request(`${ORIGIN}/api/pub`, { method: "POST", headers: { Origin: ORIGIN, Authorization: "Bearer token-1234567890" }, body: JSON.stringify({ fileId: SCENE, name: "sneaky" }) }),
      env,
    );
    expect(res!.status).toBe(400);
    server("owner");
    await call("PUT", { name: "held-talk" });
    vi.restoreAllMocks();
    const freed = await handlePubApi(new Request(`${ORIGIN}/api/pub/held-talk`, { method: "DELETE", headers: { Origin: ORIGIN, Authorization: "Bearer token-1234567890" } }), env);
    expect(freed!.status).toBe(403);
  });
});

const BASE = process.env.KURVIQ_TEST_PG;
const MIGRATIONS = fileURLToPath(new URL("../../online/server/migrations", import.meta.url));

describe.skipIf(!BASE)("a cloud scene's short link on the server (Postgres)", () => {
  const dbName = `kurviq_shortlink_test_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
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

  const sceneOf = async (link: "none" | "read") => {
    const [user] = await sql<{ id: string }[]>`insert into users (google_sub, email) values (${randomUUID()}, ${`${randomUUID()}@example.test`}) returning id`;
    const [scene] = await sql<{ id: string }[]>`insert into scenes (owner_id, name, name_key, link_access) values (${user.id}, 'Talk', 'talk', ${link}) returning id`;
    return scene.id;
  };

  it("claims one name per scene, refuses a taken one, and names only link-readable scenes", async () => {
    const open = await sceneOf("read");
    const closed = await sceneOf("none");
    expect(await claimPubName(sql, open, "open-talk")).toBe("ok");
    expect(await claimPubName(sql, open, "open-talk-2")).toBe("ok");
    expect(await pubNameOf(sql, open)).toBe("open-talk-2");
    expect(await claimPubName(sql, closed, "open-talk-2")).toBe("taken");
    expect(await claimPubName(sql, closed, "closed-talk")).toBe("ok");
    expect(await publicCloudScene(sql, open)).toEqual({ id: open, name: "Talk" });
    expect(await publicCloudScene(sql, closed)).toBeNull();
  });

  it("frees the name when the scene is deleted for good", async () => {
    const scene = await sceneOf("read");
    await claimPubName(sql, scene, "gone-talk");
    await deleteScene(sql, scene);
    expect(await pubNameOf(sql, scene)).toBeNull();
    expect(await claimPubName(sql, await sceneOf("none"), "gone-talk")).toBe("ok");
  });
});
