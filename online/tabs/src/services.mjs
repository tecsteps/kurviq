// Starting the two services (used by main.mjs in the image and by run-local.mjs).
import { createControlServer } from "./control.mjs";
import { launchChromium } from "./launch.mjs";
import { createTabManager } from "./manager.mjs";
import { createProxy, logRefusals } from "./proxy.mjs";

const listen = (server, port, host) =>
  new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      server.off("error", reject);
      resolve(server.address().port);
    });
  });

const closeServer = (server) => new Promise((resolve) => server.close(() => resolve()));

/**
 * the tabs service: Chromium (started now) and the control API
 * @param {ReturnType<typeof import("./config.mjs").tabsConfig>} config
 * @param {{ log?: (line: string) => void, launch?: () => Promise<any> }} [options]
 */
export const startTabs = async (config, { log = console.log, launch } = {}) => {
  const manager = createTabManager({
    launch: launch ?? (() => launchChromium({ executablePath: config.chrome, proxy: config.proxy })),
    origin: config.origin,
    max: config.max,
    log,
  });
  // the first start in the background: the control API answers 502 until the browser is up
  manager.start().catch(() => {});
  const server = createControlServer({ secret: config.secret, manager });
  const port = await listen(server, config.port, config.host);
  log(`[tabs] control API on port ${port}, at most ${config.max} tabs${config.proxy ? ", through the proxy" : ""}`);
  return {
    port,
    manager,
    close: async () => {
      await closeServer(server);
      await manager.shutdown();
    },
  };
};

/**
 * the CONNECT proxy
 * @param {ReturnType<typeof import("./config.mjs").proxyConfig>} config
 * @param {{ log?: (line: string) => void }} [options]
 */
export const startProxy = async (config, { log = console.log } = {}) => {
  const proxy = createProxy({ allow: config.allow, maxConnections: config.maxConnections, idleTimeoutMs: config.idleTimeoutMs });
  const port = await listen(proxy.server, config.port, config.host);
  // refusals are counted, and logged as counts every 10 minutes (never hosts or URLs)
  const timer = setInterval(() => logRefusals(proxy.refusals, log), 10 * 60_000);
  timer.unref();
  log(`[tabs-proxy] on port ${port}, ${config.allow.size} allowed target(s)`);
  return {
    port,
    proxy,
    close: async () => {
      clearInterval(timer);
      proxy.destroyAll();
      proxy.server.closeAllConnections();
      await closeServer(proxy.server);
    },
  };
};
