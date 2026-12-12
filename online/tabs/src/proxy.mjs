// tabs-proxy: the server tabs' only way out (docs/server/RUNBOOK.md, "Server tabs").
// Chromium in `tabs` sits on an internal Docker network without a gateway and is
// started with --proxy-server pointing here, so every connection it makes (pages,
// WebSockets, workers, any target) arrives as an HTTP CONNECT. This proxy:
// - answers only CONNECT (plain HTTP proxying is refused: 405);
// - only to `host:port` pairs of its allowlist (TABS_PROXY_ALLOW, default kurviq.com:443),
//   never to an IP literal;
// - resolves the host once and connects to exactly that address, and only if every
//   address the name resolves to is public (no private, loopback, link-local, CGNAT,
//   multicast, ULA or IPv4-in-IPv6 address: ./addresses.mjs), so DNS rebinding can't
//   point it inward between check and connect;
// - limits connections, connect time and idle time.
// It logs no hosts, URLs or contents: only counts of refusals per reason.
import { lookup as dnsLookup } from "node:dns/promises";
import { createServer } from "node:http";
import { connect as netConnect, isIP } from "node:net";

import { isPublicAddress } from "./addresses.mjs";

const HOST_RE = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;
const TARGET_RE = /^([^:]{1,253}):(\d{1,5})$/;

/**
 * parses the allowlist ("host:port,host:port"); refuses IP literals and bad entries
 * @param {string | undefined} raw
 * @returns {Set<string>} entries "host:port", host lowercased
 */
export const parseAllowlist = (raw) => {
  const entries = new Set();
  for (const item of (raw || "kurviq.com:443").split(",")) {
    const entry = item.trim().toLowerCase();
    if (!entry) continue;
    const target = parseTarget(entry);
    if (!target) throw new Error(`TABS_PROXY_ALLOW: "${entry}" is not host:port (IP literals are not allowed)`);
    entries.add(`${target.host}:${target.port}`);
  }
  if (!entries.size) throw new Error("TABS_PROXY_ALLOW is empty");
  return entries;
};

/**
 * the CONNECT target as host + port, or null if it is not a plain DNS name with a port
 * @param {string} raw
 */
export const parseTarget = (raw) => {
  const match = TARGET_RE.exec(String(raw).toLowerCase());
  if (!match) return null;
  const host = match[1].endsWith(".") ? match[1].slice(0, -1) : match[1];
  const port = Number(match[2]);
  if (port < 1 || port > 65535 || isIP(host) || !HOST_RE.test(host)) return null;
  return { host, port };
};

/**
 * decides where a CONNECT may go: the address to connect to, or why not
 * @param {string} raw the request target ("kurviq.com:443")
 * @param {{ allow: Set<string>, lookup: (host: string) => Promise<{ address: string, family: number }[]> }} deps
 * @returns {Promise<{ ok: true, address: string, port: number } | { ok: false, status: number, reason: string }>}
 */
export const decide = async (raw, { allow, lookup }) => {
  const target = parseTarget(raw);
  if (!target) return { ok: false, status: 403, reason: "target" };
  if (!allow.has(`${target.host}:${target.port}`)) return { ok: false, status: 403, reason: "not-allowed" };
  let addresses;
  try {
    addresses = await lookup(target.host);
  } catch {
    return { ok: false, status: 502, reason: "dns" };
  }
  if (!Array.isArray(addresses) || !addresses.length) return { ok: false, status: 502, reason: "dns" };
  // every address must be public: a name that also points inward is refused as a whole
  if (!addresses.every((entry) => isPublicAddress(entry?.address))) return { ok: false, status: 403, reason: "address" };
  return { ok: true, address: addresses[0].address, port: target.port };
};

const defaultLookup = (host) => dnsLookup(host, { all: true, verbatim: true });

const reply = (socket, status, text) => {
  if (socket.writable) socket.end(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  else socket.destroy();
};

const STATUS_TEXT = { 403: "Forbidden", 502: "Bad Gateway", 503: "Service Unavailable", 504: "Gateway Timeout" };

/**
 * the proxy server (not listening yet)
 * @param {{
 *   allow: Set<string>,
 *   lookup?: (host: string) => Promise<{ address: string, family: number }[]>,
 *   connect?: (options: { host: string, port: number }) => import("node:net").Socket,
 *   maxConnections?: number,
 *   connectTimeoutMs?: number,
 *   idleTimeoutMs?: number,
 * }} options
 */
export const createProxy = ({
  allow,
  lookup = defaultLookup,
  connect = netConnect,
  maxConnections = 256,
  connectTimeoutMs = 10_000,
  idleTimeoutMs = 120_000,
}) => {
  const refusals = new Map();
  const count = (reason) => refusals.set(reason, (refusals.get(reason) ?? 0) + 1);
  let open = 0;
  const clients = new Set();

  const server = createServer((req, res) => {
    // no plain HTTP proxying (and nothing else: this is not a web server)
    count("method");
    res.writeHead(405, { Connection: "close", "Content-Length": "0" }).end();
  });
  server.headersTimeout = 10_000;
  server.requestTimeout = 15_000;

  server.on("connect", (req, client, head) => {
    client.on("error", () => client.destroy());
    if (open >= maxConnections) {
      count("busy");
      reply(client, 503, STATUS_TEXT[503]);
      return;
    }
    open++;
    clients.add(client);
    client.once("close", () => {
      open--;
      clients.delete(client);
    });
    tunnel(req.url ?? "", client, head).catch(() => client.destroy());
  });

  const tunnel = async (raw, client, head) => {
    const verdict = await decide(raw, { allow, lookup });
    if (!verdict.ok) {
      count(verdict.reason);
      reply(client, verdict.status, STATUS_TEXT[verdict.status]);
      return;
    }
    if (client.destroyed) return;
    const upstream = connect({ host: verdict.address, port: verdict.port });
    let settled = false;
    const fail = (reason, status) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      count(reason);
      upstream.destroy();
      reply(client, status, STATUS_TEXT[status]);
    };
    const timer = setTimeout(() => fail("timeout", 504), connectTimeoutMs);
    upstream.on("error", () => fail("connect", 502));
    client.once("close", () => upstream.destroy());
    upstream.once("connect", () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (client.destroyed) {
        upstream.destroy();
        return;
      }
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head?.length) upstream.write(head);
      pipeIdle(client, upstream, idleTimeoutMs);
    });
  };

  /** ends every tunnel (at shutdown: a CONNECT socket no longer belongs to the HTTP server) */
  const destroyAll = () => {
    for (const client of clients) client.destroy();
  };

  return { server, refusals, connections: () => open, destroyAll };
};

/** joins two sockets both ways; either side closing, failing or idling ends both */
const pipeIdle = (a, b, idleTimeoutMs) => {
  const end = () => {
    a.destroy();
    b.destroy();
  };
  for (const socket of [a, b]) {
    socket.setTimeout(idleTimeoutMs, end);
    socket.once("error", end);
    socket.once("close", end);
  }
  a.pipe(b);
  b.pipe(a);
};

/**
 * logs the refusals since the last call (counts per reason, nothing else), then forgets them
 * @param {Map<string, number>} refusals
 * @param {(line: string) => void} log
 */
export const logRefusals = (refusals, log) => {
  if (!refusals.size) return;
  const parts = [...refusals].sort(([a], [b]) => a.localeCompare(b)).map(([reason, n]) => `${reason} ${n}`);
  refusals.clear();
  log(`[tabs-proxy] refused: ${parts.join(", ")}`);
};
