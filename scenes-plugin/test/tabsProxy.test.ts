// tabs-proxy (online/tabs/src/proxy.mjs): the server tabs' only way out. Only
// CONNECT, only to the allowlist (default kurviq.com:443), never to an IP literal,
// only when every address the name resolves to is public, and to exactly the
// address it resolved (no second lookup: DNS rebinding can't point it inward).
import { createServer, connect as netConnect, Socket } from "node:net";
import type { AddressInfo, Server } from "node:net";

import { afterEach, describe, expect, it, vi } from "vitest";

import { isPublicAddress } from "../../online/tabs/src/addresses.mjs";
import { createProxy, decide, logRefusals, parseAllowlist, parseTarget } from "../../online/tabs/src/proxy.mjs";

const PUBLIC = "104.18.10.20"; // NOSONAR S1313: a public test address, never connected to (connect is faked)
const allow = parseAllowlist(undefined);
const lookupOf = (...addresses: string[]) => vi.fn(async () => addresses.map((address) => ({ address, family: address.includes(":") ? 6 : 4 })));

describe("addresses", () => {
  it.each([
    "10.0.0.1",
    "10.255.255.255",
    "172.16.0.1",
    "172.31.255.254",
    "192.168.1.1",
    "127.0.0.1",
    "127.1.2.3",
    "0.0.0.0",
    "169.254.169.254", // the cloud metadata service
    "100.64.0.1", // CGNAT
    "100.127.255.254",
    "224.0.0.1", // multicast
    "239.255.255.250",
    "255.255.255.255",
    "240.0.0.1",
    "192.0.2.1",
    "198.18.0.1",
    "::",
    "::1",
    "fd00::1", // ULA
    "fc00::1",
    "fe80::1", // link-local
    "fe80::1%eth0",
    "ff02::1", // multicast
    "::ffff:127.0.0.1", // IPv4-mapped
    "::ffff:10.0.0.1",
    "::ffff:7f00:1",
    "::ffff:1.1.1.1", // mapped is refused as a whole
    "::127.0.0.1", // IPv4-compatible
    "64:ff9b::a9fe:a9fe", // NAT64 of 169.254.169.254
    "2002:a9fe:a9fe::1", // 6to4
    "2001:0:4136:e378::1", // Teredo
    "2001:db8::1",
    "kurviq.com",
    "",
    "1.2.3",
  ])("%s is not public", (address) => {
    expect(isPublicAddress(address)).toBe(false);
  });

  it.each(["104.18.10.20", "1.1.1.1", "172.32.0.1", "100.128.0.1", "2606:4700::6810:a14", "2a01:4f8:1c16:f879::1"])("%s is public", (address) => {
    expect(isPublicAddress(address)).toBe(true);
  });
});

describe("the target and the allowlist", () => {
  it("parses host:port, refuses IP literals and garbage", () => {
    expect(parseTarget("Kurviq.COM:443")).toEqual({ host: "kurviq.com", port: 443 });
    expect(parseTarget("kurviq.com.:443")).toEqual({ host: "kurviq.com", port: 443 });
    for (const raw of ["10.0.0.1:443", "[::1]:443", "::1:443", "kurviq.com", "kurviq.com:0", "kurviq.com:70000", "kurviq.com:443/x", "localhost:443", "a b.com:443", "user@kurviq.com:443", "-x.com:443"]) {
      expect(parseTarget(raw)).toBeNull();
    }
  });

  it("allowlist entries are host:port, never IP literals", () => {
    expect([...allow]).toEqual(["kurviq.com:443"]);
    expect(() => parseAllowlist("1.1.1.1:443")).toThrow();
    expect(() => parseAllowlist("kurviq.com:443,169.254.169.254:80")).toThrow();
    expect(() => parseAllowlist(" , ")).toThrow();
  });
});

describe("decide", () => {
  it("the allowed host with public addresses: connect to the first resolved address", async () => {
    const lookup = lookupOf(PUBLIC, "2606:4700::6810:a14");
    expect(await decide("kurviq.com:443", { allow, lookup })).toEqual({ ok: true, address: PUBLIC, port: 443 });
    expect(lookup).toHaveBeenCalledWith("kurviq.com");
  });

  it.each([
    ["another host", "evil.example:443", 403, "not-allowed"],
    ["the allowed host on another port", "kurviq.com:80", 403, "not-allowed"],
    ["the allowed host on 8443", "kurviq.com:8443", 403, "not-allowed"],
    ["a sub-domain", "origin.kurviq.com:443", 403, "not-allowed"],
    ["an IP literal", `${PUBLIC}:443`, 403, "target"],
    ["IPv6 literal", "[2606:4700::6810:a14]:443", 403, "target"],
    ["no port", "kurviq.com", 403, "target"],
  ])("refuses %s", async (_what, raw, status, reason) => {
    const lookup = lookupOf(PUBLIC);
    expect(await decide(raw, { allow, lookup })).toEqual({ ok: false, status, reason });
    expect(lookup).not.toHaveBeenCalled();
  });

  it.each([["10.0.0.5"], ["127.0.0.1"], ["169.254.169.254"], ["100.64.0.1"], ["fd12::1"], ["fe80::1"], ["::ffff:127.0.0.1"], ["224.0.0.1"]])(
    "refuses the allowed host when it resolves to %s",
    async (address) => {
      expect(await decide("kurviq.com:443", { allow, lookup: lookupOf(address) })).toEqual({ ok: false, status: 403, reason: "address" });
    },
  );

  it("refuses a name that resolves to public AND private addresses", async () => {
    expect(await decide("kurviq.com:443", { allow, lookup: lookupOf(PUBLIC, "10.0.0.1") })).toMatchObject({ ok: false, reason: "address" });
  });

  it("502 when the name doesn't resolve", async () => {
    const failing = vi.fn(async () => {
      throw new Error("ENOTFOUND");
    });
    expect(await decide("kurviq.com:443", { allow, lookup: failing })).toEqual({ ok: false, status: 502, reason: "dns" });
    expect(await decide("kurviq.com:443", { allow, lookup: lookupOf() })).toEqual({ ok: false, status: 502, reason: "dns" });
  });
});

// ---- the proxy over real sockets (the upstream connection is faked or local) ----

let closers: (() => void)[] = [];
afterEach(() => {
  for (const close of closers) close();
  closers = [];
});

const listen = async (server: Server) => {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  closers.push(() => server.close());
  return (server.address() as AddressInfo).port;
};

/** an echo server standing in for kurviq.com */
const echoServer = async () => {
  const sockets = new Set<Socket>();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on("error", () => {});
    socket.pipe(socket);
  });
  const port = await listen(server);
  closers.push(() => sockets.forEach((socket) => socket.destroy()));
  return port;
};

const startProxy = async (options: Partial<Parameters<typeof createProxy>[0]> = {}) => {
  const proxy = createProxy({ allow, lookup: lookupOf(PUBLIC), ...options });
  const port = await listen(proxy.server as unknown as Server);
  closers.push(() => proxy.destroyAll());
  return { proxy, port };
};

/** sends raw bytes to the proxy; resolves with the first response chunk and the socket */
const send = (port: number, raw: string) =>
  new Promise<{ head: string; socket: Socket }>((resolve, reject) => {
    const socket = netConnect(port, "127.0.0.1", () => socket.write(raw));
    closers.push(() => socket.destroy());
    socket.once("data", (data) => resolve({ head: data.toString("latin1"), socket }));
    socket.once("error", reject);
    socket.once("end", () => resolve({ head: "", socket }));
  });
const connectRequest = (target: string, extra = "") => `CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n${extra}`;
const nextData = (socket: Socket) => new Promise<string>((resolve) => socket.once("data", (data) => resolve(data.toString())));

describe("the proxy", () => {
  it("tunnels CONNECT kurviq.com:443 to exactly the resolved address (one lookup), bytes both ways", async () => {
    const echo = await echoServer();
    const lookup = vi
      .fn()
      .mockResolvedValueOnce([{ address: PUBLIC, family: 4 }])
      // a second answer (DNS rebinding) is never asked for
      .mockResolvedValue([{ address: "127.0.0.1", family: 4 }]);
    const connect = vi.fn(() => netConnect(echo, "127.0.0.1"));
    const { port } = await startProxy({ lookup, connect });
    const { head, socket } = await send(port, connectRequest("kurviq.com:443", "early"));
    expect(head).toMatch(/^HTTP\/1\.1 200 Connection Established\r\n\r\n/);
    expect(lookup).toHaveBeenCalledTimes(1);
    expect(connect).toHaveBeenCalledWith({ host: PUBLIC, port: 443 });
    // bytes sent with the CONNECT (head) reach the upstream first
    const rest = head.slice(head.indexOf("\r\n\r\n") + 4) || (await nextData(socket));
    expect(rest).toBe("early");
    socket.write("hello");
    expect(await nextData(socket)).toBe("hello");
  });

  it.each([
    ["another host", connectRequest("evil.example:443"), "403"],
    ["another port", connectRequest("kurviq.com:80"), "403"],
    ["an IP literal", connectRequest("169.254.169.254:443"), "403"],
    ["loopback", connectRequest("localhost:443"), "403"],
    ["plain HTTP proxying", "GET http://kurviq.com/ HTTP/1.1\r\nHost: kurviq.com\r\n\r\n", "405"],
    ["a plain request", "GET / HTTP/1.1\r\nHost: tabs-proxy\r\n\r\n", "405"],
    ["POST", "POST http://kurviq.com/ HTTP/1.1\r\nHost: kurviq.com\r\nContent-Length: 0\r\n\r\n", "405"],
  ])("refuses %s", async (_what, raw, status) => {
    const connect = vi.fn();
    const { port, proxy } = await startProxy({ connect });
    const { head } = await send(port, raw);
    expect(head.startsWith(`HTTP/1.1 ${status} `)).toBe(true);
    expect(connect).not.toHaveBeenCalled();
    expect([...proxy.refusals.values()].reduce((a, b) => a + b, 0)).toBe(1);
  });

  it("refuses the allowed host resolving to a private address (403), never connecting", async () => {
    const connect = vi.fn();
    const { port } = await startProxy({ connect, lookup: lookupOf("10.0.0.7") });
    expect((await send(port, connectRequest("kurviq.com:443"))).head).toMatch(/^HTTP\/1\.1 403 /);
    expect(connect).not.toHaveBeenCalled();
  });

  it("502 when the upstream refuses, 504 when it doesn't answer in time", async () => {
    const refused = vi.fn(() => {
      const socket = new Socket();
      setImmediate(() => socket.destroy(new Error("ECONNREFUSED")));
      return socket;
    });
    const one = await startProxy({ connect: refused });
    expect((await send(one.port, connectRequest("kurviq.com:443"))).head).toMatch(/^HTTP\/1\.1 502 /);
    expect(one.proxy.refusals.get("connect")).toBe(1);

    const silent = vi.fn(() => new Socket());
    const two = await startProxy({ connect: silent, connectTimeoutMs: 50 });
    expect((await send(two.port, connectRequest("kurviq.com:443"))).head).toMatch(/^HTTP\/1\.1 504 /);
    expect(two.proxy.refusals.get("timeout")).toBe(1);
  });

  it("503 beyond the connection limit", async () => {
    const echo = await echoServer();
    const { port } = await startProxy({ connect: () => netConnect(echo, "127.0.0.1"), maxConnections: 1 });
    const first = await send(port, connectRequest("kurviq.com:443"));
    expect(first.head).toMatch(/ 200 /);
    expect((await send(port, connectRequest("kurviq.com:443"))).head).toMatch(/^HTTP\/1\.1 503 /);
    first.socket.destroy();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect((await send(port, connectRequest("kurviq.com:443"))).head).toMatch(/ 200 /);
  });

  it("an idle tunnel is closed", async () => {
    const echo = await echoServer();
    const { port, proxy } = await startProxy({ connect: () => netConnect(echo, "127.0.0.1"), idleTimeoutMs: 100 });
    const { socket } = await send(port, connectRequest("kurviq.com:443"));
    await new Promise((resolve) => socket.once("close", resolve));
    await vi.waitFor(() => expect(proxy.connections()).toBe(0));
  });

  it("logs refusals as counts per reason only", () => {
    const log = vi.fn();
    const refusals = new Map([
      ["not-allowed", 3],
      ["address", 1],
    ]);
    logRefusals(refusals, log);
    expect(log).toHaveBeenCalledWith("[tabs-proxy] refused: address 1, not-allowed 3");
    expect(refusals.size).toBe(0);
    logRefusals(refusals, log);
    expect(log).toHaveBeenCalledTimes(1);
  });
});
