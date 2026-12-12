// The tabs service (online/tabs): the control API the server's hub calls (bearer,
// strict input, status codes), the browser manager with a fake Chromium (one
// isolated context per tab, the fixed URL, cookie and localStorage seed before the
// first document, the service worker blocked, user agent, limits, stop / reset,
// a dying browser), and the settings.
import type { AddressInfo } from "node:net";

import { afterEach, describe, expect, it, vi } from "vitest";

import { createControlServer, parseTabRequest } from "../../online/tabs/src/control.mjs";
import { parseOrigin, proxyConfig, tabsConfig } from "../../online/tabs/src/config.mjs";
import { chromiumArgs } from "../../online/tabs/src/launch.mjs";
import { createTabManager, relaunchDelay } from "../../online/tabs/src/manager.mjs";
import { isBlockedRequest, seedEntries, seedPage, tabCookie, tabUrl } from "../../online/tabs/src/page.mjs";

const SECRET = "s".repeat(40);
const ORIGIN = "https://kurviq.com";
const COOKIE = "AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-";

type Handler = (...args: any[]) => void;
class Emitter {
  handlers = new Map<string, Handler[]>();
  on(event: string, fn: Handler) {
    this.handlers.set(event, [...(this.handlers.get(event) ?? []), fn]);
    return this;
  }
  once(event: string, fn: Handler) {
    const wrapped = (...args: any[]) => {
      this.handlers.set(event, (this.handlers.get(event) ?? []).filter((h) => h !== wrapped));
      fn(...args);
    };
    return this.on(event, wrapped);
  }
  emit(event: string, ...args: any[]) {
    for (const fn of this.handlers.get(event) ?? []) fn(...args);
  }
}

class FakePage extends Emitter {
  calls: [string, ...any[]][] = [];
  gotoResult: () => Promise<unknown> = () => Promise.resolve(null);
  self = { type: () => "page" };
  target() {
    return this.self;
  }
  async setUserAgent(ua: string) {
    this.calls.push(["setUserAgent", ua]);
  }
  async setBypassServiceWorker(on: boolean) {
    this.calls.push(["setBypassServiceWorker", on]);
  }
  async evaluateOnNewDocument(fn: unknown, ...args: unknown[]) {
    this.calls.push(["evaluateOnNewDocument", fn, ...args]);
  }
  async setCookie(cookie: unknown) {
    this.calls.push(["setCookie", cookie]);
  }
  async setRequestInterception(on: boolean) {
    this.calls.push(["setRequestInterception", on]);
  }
  goto(url: string, options: unknown) {
    this.calls.push(["goto", url, options]);
    return this.gotoResult();
  }
  async close() {
    this.calls.push(["close"]);
  }
}

class FakeContext extends Emitter {
  closed = 0;
  pages: FakePage[] = [];
  constructor(
    public options: unknown,
    private readonly makePage: () => FakePage,
  ) {
    super();
  }
  async newPage() {
    const page = this.makePage();
    this.pages.push(page);
    return page;
  }
  async close() {
    this.closed++;
  }
}

class FakeBrowser extends Emitter {
  contexts: FakeContext[] = [];
  closed = 0;
  makePage = () => new FakePage();
  async userAgent() {
    return "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/143.0.0.0 Safari/537.36";
  }
  async createBrowserContext(options: unknown) {
    const context = new FakeContext(options, () => this.makePage());
    this.contexts.push(context);
    return context;
  }
  async close() {
    this.closed++;
  }
}

const setup = (options: { max?: number; origin?: string } = {}) => {
  const browsers: FakeBrowser[] = [];
  const scheduled: [() => void, number][] = [];
  const log = vi.fn();
  const launch = vi.fn(async () => {
    const browser = new FakeBrowser();
    browsers.push(browser);
    return browser;
  });
  const manager = createTabManager({
    launch,
    origin: options.origin ?? ORIGIN,
    max: options.max ?? 2,
    log,
    schedule: (fn: () => void, ms: number) => scheduled.push([fn, ms]),
  });
  return { manager, browsers, launch, scheduled, log };
};

const tab = (id = "tab-1", email = "Anna@Example.test") => ({ id, cookie: COOKIE, email });
const flush = () => new Promise((resolve) => setImmediate(resolve));

let servers: { close: () => void }[] = [];
afterEach(() => {
  for (const server of servers) server.close();
  servers = [];
});

const serve = async (manager: ReturnType<typeof createTabManager>) => {
  const server = createControlServer({ secret: SECRET, manager });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  servers.push(server);
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return (path: string, init: RequestInit & { auth?: string | null } = {}) => {
    const headers: Record<string, string> = { ...(init.headers as Record<string, string>) };
    if (init.auth !== null) headers.authorization = init.auth ?? `Bearer ${SECRET}`;
    return fetch(base + path, { ...init, headers });
  };
};
const post = (body: unknown, extra: Record<string, string> = {}) => ({
  method: "POST",
  headers: { "content-type": "application/json", ...extra },
  body: typeof body === "string" ? body : JSON.stringify(body),
});
const validBody = (id = "tab-1") => ({ id, cookie: COOKIE, seed: { email: "anna@example.test" } });

describe("control API: auth", () => {
  it("refuses every route without the right bearer (401, nothing done)", async () => {
    const { manager } = setup();
    const open = vi.spyOn(manager, "open");
    const closeAll = vi.spyOn(manager, "closeAll");
    const call = await serve(manager);
    for (const auth of [null, "", `Bearer ${SECRET}x`, `bearer ${SECRET}`, SECRET, `Bearer ${SECRET.slice(1)}`, "Basic abc"]) {
      expect((await call("/health", { auth })).status).toBe(401);
      expect((await call("/tabs", { ...post(validBody()), auth })).status).toBe(401);
      expect((await call("/tabs", { method: "DELETE", auth })).status).toBe(401);
      expect((await call("/tabs/tab-1", { method: "DELETE", auth })).status).toBe(401);
    }
    expect(open).not.toHaveBeenCalled();
    expect(closeAll).not.toHaveBeenCalled();
  });

  it("health with the bearer: tabs, max, browser state; no secrets", async () => {
    const { manager } = setup({ max: 3 });
    const call = await serve(manager);
    const res = await call("/health");
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.json()).toEqual({ tabs: 0, max: 3, browser: "starting" });
    await manager.start();
    expect(await (await call("/health")).json()).toEqual({ tabs: 0, max: 3, browser: "up" });
  });
});

describe("control API: strict input", () => {
  const invalid: [string, unknown][] = [
    ["not an object", [validBody()]],
    ["an extra key", { ...validBody(), url: "https://evil.example/" }],
    ["an extra seed key", { ...validBody(), seed: { email: "a@b.c", space: "x" } }],
    ["no seed", { id: "t", cookie: COOKIE }],
    ["seed not an object", { id: "t", cookie: COOKIE, seed: "a@b.c" }],
    ["id too long", validBody("a".repeat(65))],
    ["id with a slash", validBody("a/b")],
    ["id with a dot", validBody("a.b")],
    ["empty id", validBody("")],
    ["id not a string", { ...validBody(), id: 5 }],
    ["cookie too short", { ...validBody(), cookie: "abc" }],
    ["cookie with ;", { ...validBody(), cookie: `${COOKIE};Domain=evil` }],
    ["cookie with a space", { ...validBody(), cookie: `${COOKIE} x` }],
    ["cookie too long", { ...validBody(), cookie: "a".repeat(4097) }],
    ["email without @", { ...validBody(), seed: { email: "anna" } }],
    ["email with a quote", { ...validBody(), seed: { email: 'a"@b.c' } }],
    ["email with a newline", { ...validBody(), seed: { email: "a@b.c\n" } }],
    ["email with a line separator", { ...validBody(), seed: { email: "a@b\u2028c" } }],
    ["email with a slash", { ...validBody(), seed: { email: "a/b@c.d" } }],
    ["email with two @", { ...validBody(), seed: { email: "a@b@c.d" } }],
    ["email too long", { ...validBody(), seed: { email: `${"a".repeat(200)}@${"b".repeat(60)}` } }],
  ];
  it.each(invalid)("400 for %s", async (_what, body) => {
    const { manager } = setup();
    const open = vi.spyOn(manager, "open");
    const call = await serve(manager);
    const res = await call("/tabs", post(body));
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "invalid" });
    expect(open).not.toHaveBeenCalled();
  });

  it("400 for no JSON, another content type, and a body over 8 KiB", async () => {
    const { manager } = setup();
    const call = await serve(manager);
    expect((await call("/tabs", post("{nope"))).status).toBe(400);
    expect((await call("/tabs", { method: "POST", headers: { "content-type": "text/plain" }, body: JSON.stringify(validBody()) })).status).toBe(400);
    const big = { ...validBody(), seed: { email: "a@b.c" }, pad: "x".repeat(9000) };
    expect((await call("/tabs", post(big))).status).toBe(400);
  });

  it("parseTabRequest keeps exactly id, cookie and the email", () => {
    expect(parseTabRequest(validBody())).toEqual({ id: "tab-1", cookie: COOKIE, email: "anna@example.test" });
    expect(parseTabRequest(null)).toBeNull();
    expect(parseTabRequest(JSON.parse(`{"id":"tab-1","cookie":"${COOKIE}","seed":{"email":"a@b.c"},"__proto__":{}}`))).toBeNull();
  });

  it("404 for other paths, 405 for other methods", async () => {
    const { manager } = setup();
    const call = await serve(manager);
    expect((await call("/")).status).toBe(404);
    expect((await call("/tabs/a/b", { method: "DELETE" })).status).toBe(404);
    expect((await call("/tabs")).status).toBe(405);
    expect((await call("/tabs/x")).status).toBe(405);
    expect((await call("/health", { method: "POST" })).status).toBe(405);
  });
});

describe("control API: start, stop, reset", () => {
  it("201 {id}, then 409 for the same id, 503 busy at TABS_MAX; DELETE frees the slot", async () => {
    const { manager, browsers } = setup({ max: 2 });
    const call = await serve(manager);
    const first = await call("/tabs", post(validBody("a")));
    expect(first.status).toBe(201);
    expect(await first.json()).toEqual({ id: "a" });
    expect((await call("/tabs", post(validBody("a")))).status).toBe(409);
    expect((await call("/tabs", post(validBody("b")))).status).toBe(201);
    const busy = await call("/tabs", post(validBody("c")));
    expect(busy.status).toBe(503);
    expect(await busy.json()).toEqual({ error: "busy" });
    expect(await (await call("/health")).json()).toMatchObject({ tabs: 2, max: 2 });

    expect((await call("/tabs/a", { method: "DELETE" })).status).toBe(204);
    expect(browsers[0].contexts[0].closed).toBe(1);
    expect((await call("/tabs/unknown", { method: "DELETE" })).status).toBe(204);
    expect((await call("/tabs", post(validBody("c")))).status).toBe(201);
    expect((await call("/tabs", { method: "DELETE" })).status).toBe(204);
    expect(browsers[0].contexts.map((context) => context.closed)).toEqual([1, 1, 1]);
    expect(await (await call("/health")).json()).toMatchObject({ tabs: 0 });
    // one Chromium for all of it
    expect(browsers).toHaveLength(1);
  });

  it("502 when the page doesn't load; the context is closed and the slot free", async () => {
    const { manager, browsers, log } = setup();
    await manager.start();
    browsers[0].makePage = () => {
      const page = new FakePage();
      page.gotoResult = () => Promise.reject(Object.assign(new Error(`net::ERR at ${ORIGIN}/?server-tab=1`), { name: "TimeoutError" }));
      return page;
    };
    const call = await serve(manager);
    const res = await call("/tabs", post(validBody()));
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ error: "failed" });
    expect(browsers[0].contexts[0].closed).toBe(1);
    expect(manager.count()).toBe(0);
    // the log names the kind of error, never the URL, cookie or email
    const lines = log.mock.calls.map(([line]) => line).join("\n");
    expect(lines).toContain("TimeoutError");
    expect(lines).not.toMatch(/kurviq\.com|server-tab|anna|AbCd/);
  });
});

describe("browser manager", () => {
  it("one isolated context per tab with the fixed URL, seed, cookie, user agent and blocked service worker", async () => {
    const { manager, browsers } = setup();
    expect(await manager.open(tab("t1", " Anna@Example.test "))).toBe("created");
    const context = browsers[0].contexts[0];
    expect(context.options).toEqual({ downloadBehavior: { policy: "deny" } });
    const page = context.pages[0];
    const names = page.calls.map(([name]) => name);
    // everything is in place before the first document
    expect(names.indexOf("goto")).toBe(names.length - 1);
    expect(page.calls).toContainEqual(["setUserAgent", expect.stringMatching(/HeadlessChrome\/143\.0\.0\.0 Safari\/537\.36 KurviqServerTab$/)]);
    expect(page.calls).toContainEqual(["setBypassServiceWorker", true]);
    expect(page.calls).toContainEqual(["setRequestInterception", true]);
    expect(page.calls).toContainEqual([
      "evaluateOnNewDocument",
      seedPage,
      ORIGIN,
      [
        ["kurviq-own-space", "c:anna@example.test"],
        ["kurviq-cloud-accounts", '["anna@example.test"]'],
        ["kurviq-server-tab", "1"],
      ],
    ]);
    expect(page.calls).toContainEqual([
      "setCookie",
      { name: "__Host-kqs", value: COOKIE, url: "https://kurviq.com/", path: "/", secure: true, httpOnly: true, sameSite: "Lax" },
    ]);
    expect(page.calls.at(-1)).toEqual(["goto", "https://kurviq.com/?server-tab=1", { waitUntil: "domcontentloaded", timeout: 20_000 }]);

    // request interception: only the service worker's scripts are aborted
    const settle = (url: string) => {
      const request = { url: () => url, abort: vi.fn(async () => {}), continue: vi.fn(async () => {}) };
      page.emit("request", request);
      return request.abort.mock.calls.length ? "abort" : "continue";
    };
    expect(settle("https://kurviq.com/sw.js")).toBe("abort");
    expect(settle("https://kurviq.com/registerSW.js")).toBe("abort");
    expect(settle("https://kurviq.com/assets/index.js")).toBe("continue");
    expect(settle("https://kurviq.com/?server-tab=1")).toBe("continue");

    expect(await manager.open(tab("t2"))).toBe("created");
    expect(browsers[0].contexts).toHaveLength(2);
    expect(browsers).toHaveLength(1);
  });

  it("http origin (local development): cookie kqs, not secure", () => {
    expect(tabCookie("http://localhost:8790", COOKIE)).toEqual({
      name: "kqs",
      value: COOKIE,
      url: "http://localhost:8790/",
      path: "/",
      secure: false,
      httpOnly: true,
      sameSite: "Lax",
    });
    expect(tabUrl("http://localhost:8790")).toBe("http://localhost:8790/?server-tab=1");
  });

  it("a stop while the tab is starting closes its context once it exists", async () => {
    const { manager, browsers } = setup();
    await manager.start();
    let release!: () => void;
    browsers[0].makePage = () => {
      const page = new FakePage();
      page.gotoResult = () =>
        new Promise((resolve) => {
          release = () => resolve(null);
        });
      return page;
    };
    const opening = manager.open(tab("t1"));
    await flush();
    expect(manager.count()).toBe(1);
    manager.close("t1");
    expect(manager.count()).toBe(0);
    release();
    expect(await opening).toBe("failed");
    expect(browsers[0].contexts[0].closed).toBeGreaterThanOrEqual(1);
  });

  it("starting tabs hold their slot (TABS_MAX counts them)", async () => {
    const { manager, browsers } = setup({ max: 1 });
    await manager.start();
    browsers[0].makePage = () => {
      const page = new FakePage();
      page.gotoResult = () => new Promise(() => {});
      return page;
    };
    const starting = manager.open(tab("t1"));
    await flush();
    expect(await manager.open(tab("t2"))).toBe("busy");
    expect(await manager.open(tab("t1"))).toBe("exists");
    // closing it frees the slot at once, even while its page never finishes loading
    manager.close("t1");
    expect(manager.count()).toBe(0);
    expect(browsers[0].contexts[0].closed).toBe(1);
    expect(await Promise.race([starting, flush().then(() => "still loading")])).toBe("still loading");
  });

  it("a crashed or closed page ends its tab; popups are closed", async () => {
    const { manager, browsers } = setup();
    await manager.open(tab("t1"));
    await manager.open(tab("t2"));
    const [c1, c2] = browsers[0].contexts;
    const popup = new FakePage();
    c1.emit("targetcreated", { type: () => "page", page: async () => popup });
    c1.emit("targetcreated", { type: () => "service_worker", page: async () => null });
    c1.emit("targetcreated", c1.pages[0].target());
    await flush();
    expect(popup.calls).toEqual([["close"]]);
    expect(c1.pages[0].calls.filter(([name]) => name === "close")).toEqual([]);

    c1.pages[0].emit("error", new Error("Page crashed!"));
    expect(manager.count()).toBe(1);
    expect(c1.closed).toBe(1);
    c2.pages[0].emit("close");
    expect(manager.count()).toBe(0);
    expect(c2.closed).toBe(1);
  });

  it("a dialog is dismissed (nobody is there to answer it)", async () => {
    const { manager, browsers } = setup();
    await manager.open(tab());
    const dismiss = vi.fn(async () => {});
    browsers[0].contexts[0].pages[0].emit("dialog", { dismiss });
    expect(dismiss).toHaveBeenCalled();
  });

  it("Chromium dies: every tab is gone, Chromium starts again (with back-off)", async () => {
    const { manager, browsers, launch, scheduled } = setup();
    await manager.open(tab("t1"));
    await manager.open(tab("t2"));
    browsers[0].emit("disconnected");
    expect(manager.count()).toBe(0);
    expect(manager.browserUp()).toBe(false);
    expect(scheduled).toHaveLength(1);
    expect(scheduled[0][1]).toBe(1000);
    scheduled[0][0]();
    await flush();
    expect(launch).toHaveBeenCalledTimes(2);
    expect(manager.browserUp()).toBe(true);
    expect(await manager.open(tab("t1"))).toBe("created");
    expect(browsers[1].contexts).toHaveLength(1);
  });

  it("a failed start is retried later; a tab asked for meanwhile fails (502), not hangs", async () => {
    const { manager, launch, scheduled } = setup();
    launch.mockRejectedValueOnce(new Error("no chromium"));
    await manager.start();
    expect(manager.browserUp()).toBe(false);
    expect(scheduled[0][1]).toBe(2000);
    launch.mockRejectedValueOnce(new Error("still no chromium"));
    expect(await manager.open(tab())).toBe("failed");
    expect(manager.count()).toBe(0);
    scheduled[0][0]();
    await flush();
    expect(manager.browserUp()).toBe(true);
    expect(relaunchDelay(0)).toBe(1000);
    expect(relaunchDelay(10)).toBe(30_000);
  });

  it("shutdown closes the tabs and Chromium and doesn't start it again", async () => {
    const { manager, browsers, scheduled } = setup();
    await manager.open(tab());
    await manager.shutdown();
    expect(browsers[0].contexts[0].closed).toBe(1);
    expect(browsers[0].closed).toBe(1);
    browsers[0].emit("disconnected");
    expect(scheduled).toHaveLength(0);
  });
});

describe("the seed script (runs in the page before its scripts)", () => {
  const run = (origin: string) => {
    const storage = new Map<string, string>();
    class ServiceWorkerContainer {
      register() {
        return Promise.resolve("registered");
      }
    }
    vi.stubGlobal("ServiceWorkerContainer", ServiceWorkerContainer);
    vi.stubGlobal("location", { origin });
    vi.stubGlobal("localStorage", { setItem: (key: string, value: string) => storage.set(key, value) });
    seedPage(ORIGIN, seedEntries("Anna@Example.test"));
    const register = new ServiceWorkerContainer().register() as Promise<unknown>;
    vi.unstubAllGlobals();
    return { storage, register };
  };

  it("on the app's origin: writes the space, the cloud account and the server-tab flag", async () => {
    const { storage, register } = run(ORIGIN);
    expect(Object.fromEntries(storage)).toEqual({
      "kurviq-own-space": "c:anna@example.test",
      "kurviq-cloud-accounts": '["anna@example.test"]',
      "kurviq-server-tab": "1",
    });
    await expect(register).rejects.toThrow("No service worker in a server tab");
  });

  it("on any other origin: writes nothing (but still blocks service workers)", async () => {
    const { storage, register } = run("https://evil.example");
    expect(storage.size).toBe(0);
    await expect(register).rejects.toThrow();
  });

  it("is self-contained (it is serialized into the page)", () => {
    const source = seedPage.toString();
    expect(source).not.toMatch(/\b(seedEntries|accountKey|tabCookie|import)\b/);
  });

  it("blocks /sw.js and /registerSW.js only on the app's origin", () => {
    expect(isBlockedRequest("https://kurviq.com/sw.js", ORIGIN)).toBe(true);
    expect(isBlockedRequest("https://kurviq.com/registerSW.js?v=1", ORIGIN)).toBe(true);
    expect(isBlockedRequest("https://kurviq.com/assets/sw.js", ORIGIN)).toBe(false);
    expect(isBlockedRequest("https://other.example/sw.js", ORIGIN)).toBe(false);
  });
});

describe("settings and Chromium flags", () => {
  it("TABS_SECRET is required (≥ 32 chars); the origin is fixed, https or local http", () => {
    expect(() => tabsConfig({})).toThrow("TABS_SECRET");
    expect(() => tabsConfig({ TABS_SECRET: "short" })).toThrow("TABS_SECRET");
    expect(tabsConfig({ TABS_SECRET: SECRET })).toMatchObject({ origin: ORIGIN, max: 2, port: 8091, proxy: undefined, chrome: "/usr/bin/chromium" });
    expect(tabsConfig({ TABS_SECRET: SECRET, TABS_MAX: "3", TABS_PROXY: "http://tabs-proxy:3128" })).toMatchObject({
      max: 3,
      proxy: "http://tabs-proxy:3128",
    });
    expect(() => tabsConfig({ TABS_SECRET: SECRET, TABS_MAX: "0" })).toThrow("TABS_MAX");
    expect(() => tabsConfig({ TABS_SECRET: SECRET, TABS_MAX: "two" })).toThrow("TABS_MAX");
    expect(() => tabsConfig({ TABS_SECRET: SECRET, TABS_PROXY: "socks5://p:1080" })).toThrow("TABS_PROXY");
    expect(parseOrigin("http://localhost:8790")).toBe("http://localhost:8790");
    expect(() => parseOrigin("http://kurviq.com")).toThrow();
    expect(() => parseOrigin("https://kurviq.com/app")).toThrow();
    expect(() => parseOrigin("https://user:pw@kurviq.com")).toThrow();
  });

  it("the proxy's allowlist defaults to kurviq.com:443", () => {
    expect([...proxyConfig({}).allow]).toEqual(["kurviq.com:443"]);
    expect([...proxyConfig({ TABS_PROXY_ALLOW: "Kurviq.com:443, fonts.example:443" }).allow]).toEqual(["kurviq.com:443", "fonts.example:443"]);
    expect(() => proxyConfig({ TABS_PROXY_ALLOW: "10.0.0.1:443" })).toThrow();
    expect(() => proxyConfig({ TABS_PROXY_ALLOW: "kurviq.com" })).toThrow();
  });

  it("Chromium's flags: through the proxy (loopback too), no background traffic, no UDP outside it, no throttling", () => {
    const args = chromiumArgs({ proxy: "http://tabs-proxy:3128" });
    for (const flag of [
      "--proxy-server=http://tabs-proxy:3128",
      "--proxy-bypass-list=<-loopback>",
      "--disable-background-networking",
      "--disable-component-update",
      "--disable-sync",
      "--disable-domain-reliability",
      "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
      "--disable-quic",
      "--disable-background-timer-throttling",
      "--disable-renderer-backgrounding",
      "--disable-backgrounding-occluded-windows",
      "--disable-breakpad",
      "--no-first-run",
      "--js-flags=--max-old-space-size=512",
    ]) {
      expect(args).toContain(flag);
    }
    expect(args).not.toContain("--no-sandbox");
    expect(chromiumArgs({}).some((flag) => flag.startsWith("--proxy"))).toBe(false);
  });
});
