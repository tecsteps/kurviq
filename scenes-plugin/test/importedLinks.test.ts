// Old links of a Drive file imported into Kurviq cloud (concept, "Import": "/s/<driveFileId>/…
// redirects to the scene imported by the file's owner"): the Worker's shared page
// (online/worker/shared.ts, cloud.ts importedSceneFor) sends whoever may read the cloud scene
// there and names it to nobody else; the server's GET /api/scenes/drive/<id>/scene
// (online/server/src/sharing.ts) answers only those who may read it (with KURVIQ_TEST_PG).
import { randomUUID } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { seal } from "../../online/worker/auth";
import { handleSharedPage } from "../../online/worker/shared";
import { connect, migrate } from "../../online/server/src/db";
import { HttpError } from "../../online/server/src/http";
import { handleSharing } from "../../online/server/src/sharing";

import type { Sql } from "../../online/server/src/db";

// the Worker's modules import Durable Object classes (online/worker/stats.ts)
vi.mock("cloudflare:workers", () => ({ DurableObject: class {} }));

const ORIGIN = "https://kurviq.com";
const DRIVE_ID = "1c9OH6gnf_-lMXn9WYgm9TcZT0_aknwhQ";
const SCENE = "0f1e2d3c-4b5a-4968-8776-655443322110";
const PAGE = `<!doctype html><html><head><title>Kurviq</title><meta name="description" content=""></head><body></body></html>`;

/**
 * Cloudflare's HTMLRewriter, enough for the shared page: whatever a handler writes (title, meta
 * contents, what it appends to <head>) is added to the page, so a test sees everything it names.
 */
class FakeRewriter {
  private readonly handlers: Array<{ element?: (el: unknown) => void }> = [];
  on(_selector: string, handler: { element?: (el: unknown) => void }) {
    this.handlers.push(handler);
    return this;
  }
  transform(response: Response) {
    const handlers = this.handlers;
    const body = new ReadableStream({
      async start(controller) {
        const written: string[] = [];
        const el = { setInnerContent: (text: string) => written.push(text), setAttribute: (_name: string, value: string) => written.push(value), append: (html: string) => written.push(html) };
        for (const handler of handlers) {
          handler.element?.(el);
        }
        controller.enqueue(new TextEncoder().encode(`${await response.text()}\n${written.join("\n")}`));
        controller.close();
      },
    });
    return new Response(body, response);
  }
}

describe("an old Drive link of an imported scene (the Worker's shared page)", () => {
  beforeAll(() => vi.stubGlobal("HTMLRewriter", FakeRewriter));
  afterAll(() => vi.unstubAllGlobals());
  afterEach(() => vi.restoreAllMocks());

  const COOKIE_KEY = Buffer.alloc(32, 7).toString("base64");
  const env = { COOKIE_KEY, CLOUD_SCENES: "on", CLOUD_ORIGIN: "http://server.test", EDGE_SECRET: "edge-secret", SERVER_STATE: "off", GOOGLE_API_KEY: "key" } as any;
  const assets = { fetch: async () => new Response(PAGE, { headers: { "Content-Type": "text/html; charset=utf-8" } }) } as any;

  /**
   * The server and Drive: the public lookup answers `open` (the link-readable scene), the signed
   * one `mine` (what this person may read); Drive knows no public file. What was asked, with
   * whether it carried a person.
   */
  const world = ({ open = false, mine = false } = {}) => {
    const asked: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input: any, init: any) => {
      const url = new URL(String(input));
      const signedIn = !!new Headers(init?.headers).get("x-kurviq-user");
      asked.push(`${url.host}${url.pathname}${signedIn ? " (signed in)" : ""}`);
      const found = new Response(JSON.stringify({ id: SCENE, name: "My Scene" }), { status: 200 });
      if (url.pathname === `/api/scenes/drive/${DRIVE_ID}`) {
        return open ? found : new Response("{}", { status: 404 });
      }
      if (url.pathname === `/api/scenes/drive/${DRIVE_ID}/scene`) {
        return mine && signedIn ? found : new Response("{}", { status: 404 });
      }
      return new Response("{}", { status: 404 }); // Drive: not a public file
    });
    return asked;
  };

  const open = async (pathname: string, signedIn: boolean) => {
    const session = { a: "t", ae: Date.now() + 60_000, r: "r", drive: true, sub: "sub-1", user: { email: "fabian@example.com", name: "Fabian", verified: true } };
    const headers = signedIn ? { Cookie: `kq_google=${await seal(env, session, "kq_google")}` } : {};
    const res = (await handleSharedPage(new Request(`${ORIGIN}${pathname}`, { headers }), env, assets, () => {}))!;
    return { status: res.status, location: res.headers.get("Location"), body: res.status === 200 ? await res.text() : "" };
  };

  it("the owner (or anyone who may read it) is sent to the cloud scene's link, the query kept", async () => {
    const asked = world({ mine: true });
    const res = await open(`/s/${DRIVE_ID}/MyScene?present`, true);
    expect(res).toMatchObject({ status: 302, location: `/s/${SCENE}/My%20Scene?present` });
    expect(asked).toContain(`server.test/api/scenes/drive/${DRIVE_ID}/scene (signed in)`);
  });

  it("someone signed in without access gets the Drive page as before, naming no cloud scene", async () => {
    world();
    const res = await open(`/s/${DRIVE_ID}/MyScene`, true);
    expect(res.status).toBe(200);
    expect(res.body).not.toContain(SCENE);
    expect(res.body).not.toContain("My Scene");
  });

  it("signed out: never asked for a person's scene; a link-readable one is open to everyone", async () => {
    const asked = world();
    expect((await open(`/s/${DRIVE_ID}/MyScene`, false)).status).toBe(200);
    expect(asked.some((entry) => entry.includes(`${DRIVE_ID}/scene`))).toBe(false);
    vi.restoreAllMocks();
    world({ open: true });
    expect(await open(`/s/${DRIVE_ID}/MyScene`, false)).toMatchObject({ status: 302, location: `/s/${SCENE}/My%20Scene` });
  });

  it("a cloud scene's own link is not redirected; cloud scenes off: nothing is asked of the server", async () => {
    world({ open: true, mine: true });
    expect((await open(`/s/${SCENE}/MyScene`, true)).status).toBe(200);
    vi.restoreAllMocks();
    const asked = world({ open: true, mine: true });
    const off = { ...env, CLOUD_SCENES: "off" };
    const res = (await handleSharedPage(new Request(`${ORIGIN}/s/${DRIVE_ID}/MyScene`), off, assets, () => {}))!;
    expect(res.status).toBe(200);
    expect(asked.some((entry) => entry.startsWith("server.test"))).toBe(false);
  });
});

const BASE = process.env.KURVIQ_TEST_PG;
const MIGRATIONS = fileURLToPath(new URL("../../online/server/migrations", import.meta.url));

describe.skipIf(!BASE)("GET /api/scenes/drive/<driveFileId>/scene on the server (Postgres)", () => {
  const dbName = `kurviq_imported_test_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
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

  const person = () => ({ sub: randomUUID(), email: `${randomUUID()}@example.test`, name: "P", avatar: null, verified: true });

  /** an imported scene: its owner (an edge user), the Drive file id, the scene's id */
  const imported = async (link: "none" | "read" = "none", trashed = false) => {
    const owner = person();
    const [user] = await sql<{ id: string }[]>`insert into users (google_sub, email, email_verified) values (${owner.sub}, ${owner.email}, true) returning id`;
    const [scene] = await sql<{ id: string }[]>`
      insert into scenes (owner_id, name, name_key, link_access, trashed_at) values (${user.id}, 'Plan', 'plan', ${link}, ${trashed ? new Date() : null}) returning id`;
    const driveFileId = `drive${randomUUID().replaceAll("-", "")}`;
    await sql`insert into drive_files (user_id, scene_id, drive_file_id, role) values (${user.id}, ${scene.id}, ${driveFileId}, 'import')`;
    return { owner, userId: user.id, driveFileId, sceneId: scene.id };
  };

  /** the route's answer for `who` (null: signed out): status and body */
  const ask = async (driveFileId: string, who: ReturnType<typeof person> | null) => {
    const res: any = { status: 0, body: null, writeHead(status: number) { this.status = status; }, end(text: string) { this.body = JSON.parse(text); } };
    try {
      await handleSharing({ sql } as any, { user: who, ip: "" }, { method: "GET" } as any, res, new URL(`http://x/api/scenes/drive/${driveFileId}/scene`));
    } catch (error) {
      return { status: (error as HttpError).status, body: null };
    }
    return { status: res.status, body: res.body };
  };

  it("names the scene to its owner, to people added and, link-readable, to anyone", async () => {
    const plan = await imported();
    expect(await ask(plan.driveFileId, plan.owner)).toEqual({ status: 200, body: { id: plan.sceneId, name: "Plan" } });
    const member = person();
    const [row] = await sql<{ id: string }[]>`insert into users (google_sub, email, email_verified) values (${member.sub}, ${member.email}, true) returning id`;
    await sql`insert into scene_members (scene_id, email, user_id, role, accepted_at) values (${plan.sceneId}, ${member.email}, ${row.id}, 'read', now())`;
    expect((await ask(plan.driveFileId, member)).status).toBe(200);
    const open = await imported("read");
    expect((await ask(open.driveFileId, person())).status).toBe(200);
    expect((await ask(open.driveFileId, null)).status).toBe(200);
  });

  it("everyone else gets the same 404 as for a file never imported (no id, no name)", async () => {
    const plan = await imported();
    const never = await ask("driveNeverImported123", person());
    expect(never.status).toBe(404);
    expect(await ask(plan.driveFileId, person())).toEqual(never);
    expect(await ask(plan.driveFileId, null)).toEqual(never);
    const trashed = await imported("read", true);
    expect(await ask(trashed.driveFileId, trashed.owner)).toEqual(never);
    expect((await ask("abc", plan.owner)).status).toBe(404);
  });
});
