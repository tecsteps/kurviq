// The control API of the tabs service (contract: the server's hub calls it over the
// internal network `tabs`; docs/server/RUNBOOK.md, "Server tabs"):
//   POST   /tabs        {id, cookie, seed: {email}}  → 201 {id} | 409 exists | 503 {error:"busy"} | 502 {error:"failed"}
//   DELETE /tabs/<id>                               → 204 (unknown ids too)
//   DELETE /tabs                                    → 204 (every tab)
//   GET    /health                                  → {tabs, max, browser}
// Every request needs `Authorization: Bearer <TABS_SECRET>` (compared in constant time).
// Strict input: exactly these keys, bounded sizes, JSON only. Nothing of a request
// (cookie, email, id) is ever logged.
import { createHash, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";

const MAX_BODY = 8 * 1024;
const ID_RE = /^[\w-]{1,64}$/;
const COOKIE_RE = /^[\w.~+/=-]{16,4096}$/;
// like the app's ACCOUNT_RE (scenes-plugin/src/spaces.ts), and nothing that could leave a string
const EMAIL_RE = /^[^\s@/"'<>\\]{1,200}@[^\s@/"'<>\\]{1,200}$/;
/** C0/C1 control characters and the line / paragraph separators */
const isControl = (code) => code < 0x20 || (code >= 0x7f && code <= 0x9f) || code === 0x2028 || code === 0x2029;
const hasControl = (value) => [...value].some((char) => isControl(char.codePointAt(0)));

const digest = (value) => createHash("sha256").update(value).digest();

/** a bearer check in constant time (hashes first, so lengths don't leak either) */
export const bearerCheck = (secret) => {
  const expected = digest(`Bearer ${secret}`);
  return (header) => typeof header === "string" && timingSafeEqual(digest(header), expected);
};

/**
 * validates the body of POST /tabs
 * @returns {{ id: string, cookie: string, email: string } | null}
 */
export const parseTabRequest = (body) => {
  if (!isPlainObject(body) || !hasExactKeys(body, ["id", "cookie", "seed"])) return null;
  const { id, cookie, seed } = body;
  if (!isPlainObject(seed) || !hasExactKeys(seed, ["email"])) return null;
  const { email } = seed;
  if (typeof id !== "string" || !ID_RE.test(id)) return null;
  if (typeof cookie !== "string" || !COOKIE_RE.test(cookie)) return null;
  if (!isEmail(email)) return null;
  return { id, cookie, email };
};

const isPlainObject = (value) => typeof value === "object" && value !== null && !Array.isArray(value);
const hasExactKeys = (value, keys) => {
  const own = Object.keys(value);
  return own.length === keys.length && keys.every((key) => Object.hasOwn(value, key));
};
const isEmail = (value) =>
  typeof value === "string" && value.length <= 254 && !hasControl(value) && EMAIL_RE.test(value.trim());

/** answers (and returns the response, so handlers can `return send(…)`) */
const send = (res, status, body) => {
  if (body === undefined) return res.writeHead(status, { "Content-Length": "0", "Cache-Control": "no-store" }).end();
  const text = JSON.stringify(body);
  return res
    .writeHead(status, {
      "Content-Type": "application/json",
      "Content-Length": Buffer.byteLength(text),
      "Cache-Control": "no-store",
    })
    .end(text);
};

/** reads a JSON body of at most MAX_BODY bytes (null: too big, not JSON or not sent as JSON) */
const readJson = (req) =>
  new Promise((resolve) => {
    const type = String(req.headers["content-type"] ?? "").split(";")[0].trim().toLowerCase();
    if (type !== "application/json" || Number(req.headers["content-length"] ?? 0) > MAX_BODY) {
      req.resume();
      resolve(null);
      return;
    }
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY) {
        resolve(null);
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch {
        resolve(null);
      }
    });
    req.on("error", () => resolve(null));
  });

const OPEN_STATUS = {
  created: [201],
  exists: [409, { error: "exists" }],
  busy: [503, { error: "busy" }],
  failed: [502, { error: "failed" }],
};

/**
 * the request handler
 * @param {{ secret: string, manager: ReturnType<typeof import("./manager.mjs").createTabManager> }} options
 */
export const createControlHandler = ({ secret, manager }) => {
  const authorized = bearerCheck(secret);

  const openTab = async (req, res) => {
    const tab = parseTabRequest(await readJson(req));
    if (!tab) return send(res, 400, { error: "invalid" });
    const [status, body] = OPEN_STATUS[await manager.open(tab)];
    return send(res, status, body ?? { id: tab.id });
  };

  /** GET /health */
  const health = (req, res) => {
    if (req.method !== "GET") return send(res, 405, { error: "method" });
    return send(res, 200, { tabs: manager.count(), max: manager.max, browser: manager.browserUp() ? "up" : "starting" });
  };

  /** POST /tabs opens one, DELETE /tabs closes all */
  const allTabs = (req, res) => {
    if (req.method === "POST") return openTab(req, res);
    if (req.method !== "DELETE") return send(res, 405, { error: "method" });
    manager.closeAll();
    return send(res, 204);
  };

  /** DELETE /tabs/<id> */
  const oneTab = (req, res, id) => {
    if (req.method !== "DELETE") return send(res, 405, { error: "method" });
    if (ID_RE.test(id)) manager.close(id);
    return send(res, 204);
  };

  return async (req, res) => {
    if (!authorized(req.headers.authorization)) {
      req.resume();
      return send(res, 401, { error: "unauthorized" });
    }
    const path = (req.url ?? "").split("?")[0];
    if (path === "/health") return health(req, res);
    if (path === "/tabs") return allTabs(req, res);
    const one = /^\/tabs\/([^/]+)$/.exec(path);
    if (one) return oneTab(req, res, one[1]);
    return send(res, 404, { error: "not found" });
  };
};

/** the control server (not listening yet) */
export const createControlServer = (options) => {
  const handle = createControlHandler(options);
  const server = createServer((req, res) => {
    handle(req, res).catch(() => {
      if (!res.headersSent) send(res, 500, { error: "internal" });
      else res.destroy();
    });
  });
  server.headersTimeout = 10_000;
  // a start waits for the page (at most ~20 s navigation + the browser start)
  server.requestTimeout = 90_000;
  return server;
};
