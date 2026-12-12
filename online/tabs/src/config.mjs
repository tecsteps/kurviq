// The environment of both services (online/server/deploy/compose.yaml):
//   tabs:       TABS_SECRET (required, ≥ 32 chars), PUBLIC_ORIGIN (default https://kurviq.com),
//               TABS_MAX (default 2), TABS_PROXY (e.g. http://tabs-proxy:3128; unset: direct),
//               CHROME (default /usr/bin/chromium), TABS_PORT (default 8091), TABS_HOST (default: all interfaces)
//   tabs-proxy: TABS_PROXY_ALLOW (default kurviq.com:443), TABS_PROXY_PORT (default 3128),
//               TABS_PROXY_HOST (default: all interfaces), TABS_PROXY_MAX_CONNECTIONS (default 256),
//               TABS_PROXY_IDLE_S (default 120)
import { parseAllowlist } from "./proxy.mjs";

const int = (raw, fallback, min, max, name) => {
  if (raw === undefined || raw === "") return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) throw new Error(`${name} must be an integer from ${min} to ${max}`);
  return value;
};

/** PUBLIC_ORIGIN as an origin (scheme + host + port, no path); https, or http only for localhost */
export const parseOrigin = (raw) => {
  const url = new URL(raw || "https://kurviq.com");
  const local = url.hostname === "localhost" || url.hostname === "127.0.0.1";
  if (url.protocol !== "https:" && !(url.protocol === "http:" && local)) {
    throw new Error("PUBLIC_ORIGIN must be https (http only for localhost)");
  }
  if (url.pathname !== "/" || url.search || url.hash || url.username || url.password) {
    throw new Error("PUBLIC_ORIGIN must be an origin without path, query or credentials");
  }
  return url.origin;
};

/** a proxy URL Chromium understands: http://host:port */
const parseProxy = (raw) => {
  if (!raw) return undefined;
  const url = new URL(raw);
  if (url.protocol !== "http:" || !url.port || url.pathname !== "/" || url.username) {
    throw new Error("TABS_PROXY must be http://host:port");
  }
  return `http://${url.host}`;
};

/** the tabs service's settings */
export const tabsConfig = (env = process.env) => {
  const secret = env.TABS_SECRET ?? "";
  if (secret.length < 32) throw new Error("TABS_SECRET must be set (at least 32 characters: openssl rand -hex 32)");
  return {
    secret,
    origin: parseOrigin(env.PUBLIC_ORIGIN),
    max: int(env.TABS_MAX, 2, 1, 16, "TABS_MAX"),
    proxy: parseProxy(env.TABS_PROXY),
    chrome: env.CHROME || "/usr/bin/chromium",
    port: int(env.TABS_PORT, 8091, 0, 65535, "TABS_PORT"),
    host: env.TABS_HOST || undefined,
  };
};

/** the proxy's settings */
export const proxyConfig = (env = process.env) => ({
  allow: parseAllowlist(env.TABS_PROXY_ALLOW),
  port: int(env.TABS_PROXY_PORT, 3128, 0, 65535, "TABS_PROXY_PORT"),
  host: env.TABS_PROXY_HOST || undefined,
  maxConnections: int(env.TABS_PROXY_MAX_CONNECTIONS, 256, 1, 10_000, "TABS_PROXY_MAX_CONNECTIONS"),
  idleTimeoutMs: int(env.TABS_PROXY_IDLE_S, 120, 5, 3600, "TABS_PROXY_IDLE_S") * 1000,
});
