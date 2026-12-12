// Kurviq's server tabs on kurviq-1 (docs/server/RUNBOOK.md, "Server tabs"; concept
// specs/2026-12-12-server-tab-concept.md §5). One image, two services:
//   node main.mjs         the tabs service: Chromium + the control API (port 8091)
//   node main.mjs proxy   tabs-proxy: the CONNECT proxy that is Chromium's only way out (port 3128)
// Settings: src/config.mjs. Locally: run-local.mjs.
import { proxyConfig, tabsConfig } from "./src/config.mjs";
import { startProxy, startTabs } from "./src/services.mjs";

const role = process.argv[2] === "proxy" ? "proxy" : "tabs";

const run = async () => {
  const service = role === "proxy" ? await startProxy(proxyConfig()) : await startTabs(tabsConfig());
  const stop = () => {
    service.close().then(
      () => process.exit(0),
      () => process.exit(1)
    );
  };
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
};

run().catch((error) => {
  // settings errors name only the setting, never its value
  console.error(`[${role === "proxy" ? "tabs-proxy" : "tabs"}] cannot start: ${error?.message ?? error}`);
  process.exit(1);
});
