// The tabs service locally, for the e2e (scenes-plugin/test/e2e/server-tab.mjs) and by hand:
// the control API with a local Chrome against a local Kurviq (wrangler dev with the fake
// Google, docs/server/RUNBOOK.md "Local development"); there the cookie is `kqs` (http).
//
//   cd online/tabs && npm ci            (once: puppeteer-core)
//   TABS_SECRET=<≥ 32 chars> node online/tabs/run-local.mjs
//
// Env: TABS_SECRET (default: a fixed local-only value, printed), PUBLIC_ORIGIN (default
// http://localhost:8790), TABS_PORT (default 8091), TABS_MAX (default 2), CHROME (as the e2e
// scripts: default the local Chrome for Testing), TABS_PROXY (unset: Chromium connects
// directly). With --proxy it also starts tabs-proxy on 127.0.0.1:3128 and sends Chromium
// through it: only useful against a public https origin (PUBLIC_ORIGIN=https://kurviq.com),
// because the proxy refuses localhost and plain http by design.
// The server then gets TABS_URL=http://127.0.0.1:<port> and the same TABS_SECRET.
import { proxyConfig, tabsConfig } from "./src/config.mjs";
import { startProxy, startTabs } from "./src/services.mjs";

const LOCAL_SECRET = "kurviq-local-tabs-secret-not-for-production";
const CHROME =
  "/Users/fabianwesner/Library/Caches/ms-playwright/chromium-1243/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing";
const withProxy = process.argv.includes("--proxy");

const env = {
  ...process.env,
  TABS_SECRET: process.env.TABS_SECRET || LOCAL_SECRET,
  PUBLIC_ORIGIN: process.env.PUBLIC_ORIGIN || "http://localhost:8790",
  CHROME: process.env.CHROME || CHROME,
  TABS_HOST: process.env.TABS_HOST || "127.0.0.1",
};
let proxy;
if (withProxy) {
  proxy = await startProxy(proxyConfig({ ...env, TABS_PROXY_HOST: "127.0.0.1", TABS_PROXY_PORT: env.TABS_PROXY_PORT || "3128" }));
  env.TABS_PROXY = `http://127.0.0.1:${proxy.port}`;
}
const tabs = await startTabs(tabsConfig(env));
if (!process.env.TABS_SECRET) console.log(`[tabs] local secret: ${LOCAL_SECRET}`);
console.log(`[tabs] TABS_URL=http://127.0.0.1:${tabs.port} PUBLIC_ORIGIN=${env.PUBLIC_ORIGIN}`);

const stop = async () => {
  await tabs.close();
  await proxy?.close();
  process.exit(0);
};
process.once("SIGINT", stop);
process.once("SIGTERM", stop);
