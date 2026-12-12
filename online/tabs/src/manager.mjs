// The browser manager: one Chromium process for the whole service (started at
// service start, started again when it dies), one isolated browser context per
// server tab (its own cookies, storage and cache; closing it forgets everything).
// It never logs ids, cookies, emails, URLs or anything of the page.
import { isBlockedRequest, seedEntries, seedPage, tabCookie, tabUrl } from "./page.mjs";

const noop = () => {};
/** waits before starting Chromium again after it died or failed to start: 1 s, 2 s, 4 s … at most 30 s */
export const relaunchDelay = (failures) => Math.min(30_000, 1000 * 2 ** Math.min(failures, 5));

class Closed extends Error {}

/**
 * @param {{
 *   launch: () => Promise<any>,   // starts Chromium (puppeteer Browser or a fake with the same surface)
 *   origin: string,               // PUBLIC_ORIGIN
 *   max: number,                  // TABS_MAX
 *   navigationTimeoutMs?: number,
 *   log?: (line: string) => void,
 *   schedule?: (fn: () => void, ms: number) => unknown,
 * }} options
 */
export const createTabManager = ({ launch, origin, max, navigationTimeoutMs = 20_000, log = noop, schedule = setTimeout }) => {
  /** @type {Map<string, { context: any, closed: boolean }>} */
  const tabs = new Map();
  let browser = null;
  let starting = null;
  let userAgent = "";
  let failures = 0;
  let stopped = false;

  const ensureBrowser = () => {
    if (browser) return Promise.resolve(browser);
    starting ??= launchOnce().finally(() => {
      starting = null;
    });
    return starting;
  };

  const launchOnce = async () => {
    const launched = await launch();
    // Chromium's own headless user agent plus a marker (the statistics' bot rule skips "HeadlessChrome")
    userAgent = `${await launched.userAgent()} KurviqServerTab`;
    launched.once("disconnected", () => onDisconnected(launched));
    browser = launched;
    failures = 0;
    log("[tabs] browser up");
    return launched;
  };

  const onDisconnected = (gone) => {
    if (browser !== gone) return;
    browser = null;
    // every context died with the process; the hub sees the tabs' sockets close
    for (const entry of tabs.values()) entry.closed = true;
    tabs.clear();
    if (!stopped) {
      log("[tabs] browser gone, starting it again");
      relaunch();
    }
  };

  const relaunch = () => {
    schedule(() => {
      if (stopped || browser) return;
      ensureBrowser().catch(() => {
        failures++;
        log(`[tabs] browser start failed (${failures} in a row)`);
        relaunch();
      });
    }, relaunchDelay(failures));
  };

  const drop = (id, entry) => {
    if (tabs.get(id) === entry) tabs.delete(id);
    entry.closed = true;
    entry.context?.close().catch(noop);
  };

  const check = (entry) => {
    if (entry.closed) throw new Closed();
  };

  const preparePage = async (context, cookie, email) => {
    const page = await context.newPage();
    await page.setUserAgent(userAgent);
    await page.setBypassServiceWorker(true);
    await page.evaluateOnNewDocument(seedPage, origin, seedEntries(email));
    await page.setCookie(tabCookie(origin, cookie));
    await page.setRequestInterception(true);
    page.on("request", (request) => {
      const settle = isBlockedRequest(request.url(), origin) ? request.abort("blockedbyclient") : request.continue();
      settle.catch(noop);
    });
    // a dialog (alert, beforeunload) would stop the page: nobody is there to answer it
    page.on("dialog", (dialog) => dialog.dismiss().catch(noop));
    return page;
  };

  /** watches a started tab: a crashed or closed page ends it; popups are closed at once */
  const watch = (id, entry, page) => {
    const end = () => {
      if (!entry.closed) log("[tabs] a tab's page ended");
      drop(id, entry);
    };
    page.once("error", end);
    page.once("close", end);
    entry.context.on("targetcreated", (target) => {
      if (target.type() !== "page" || target === page.target()) return;
      target
        .page()
        .then((other) => other?.close())
        .catch(noop);
    });
  };

  /**
   * opens a server tab
   * @param {{ id: string, cookie: string, email: string }} tab
   * @returns {Promise<"created" | "exists" | "busy" | "failed">}
   */
  const open = async ({ id, cookie, email }) => {
    if (tabs.has(id)) return "exists";
    if (tabs.size >= max) return "busy";
    const entry = { context: null, closed: false };
    tabs.set(id, entry);
    try {
      const current = await ensureBrowser();
      check(entry);
      entry.context = await current.createBrowserContext({ downloadBehavior: { policy: "deny" } });
      check(entry);
      const page = await preparePage(entry.context, cookie, email);
      check(entry);
      await page.goto(tabUrl(origin), { waitUntil: "domcontentloaded", timeout: navigationTimeoutMs });
      check(entry);
      watch(id, entry, page);
      log(`[tabs] tab started (${tabs.size}/${max})`);
      return "created";
    } catch (error) {
      if (!(error instanceof Closed)) log(`[tabs] tab start failed: ${error?.name ?? "Error"}`);
      drop(id, entry);
      return "failed";
    }
  };

  /** closes a server tab (unknown ids are fine) */
  const close = (id) => {
    const entry = tabs.get(id);
    if (entry) drop(id, entry);
  };

  /** closes every server tab (the app does this when it starts: its hub is empty then) */
  const closeAll = () => {
    for (const [id, entry] of [...tabs]) drop(id, entry); // NOSONAR S7747: a copy, drop() deletes from this map
  };

  /** starts Chromium at service start (retries in the background if it fails) */
  const start = () =>
    ensureBrowser().catch(() => {
      failures++;
      log("[tabs] browser start failed");
      relaunch();
    });

  /** ends everything (SIGTERM) */
  const shutdown = async () => {
    stopped = true;
    closeAll();
    const current = browser;
    browser = null;
    await current?.close().catch(noop);
  };

  return {
    open,
    close,
    closeAll,
    start,
    shutdown,
    count: () => tabs.size,
    max,
    browserUp: () => !!browser,
  };
};
