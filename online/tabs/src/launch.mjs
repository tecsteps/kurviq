// Chromium for the server tabs: the flags of the concept (§5) and the real launcher
// (puppeteer-core, loaded only here so the unit tests never need it).

/**
 * Chromium's command line flags
 * @param {{ proxy?: string }} options proxy: "http://tabs-proxy:3128" (none: direct, local development only)
 */
export const chromiumArgs = ({ proxy } = {}) => [
  ...(proxy
    ? [
        `--proxy-server=${proxy}`,
        // "<-loopback>" removes the implicit bypass: even 127.0.0.1 / localhost go through the proxy (and are refused)
        "--proxy-bypass-list=<-loopback>",
      ]
    : []),
  "--disable-background-networking",
  "--disable-component-update",
  "--disable-sync",
  "--disable-domain-reliability",
  "--disable-default-apps",
  "--disable-extensions",
  "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
  "--webrtc-ip-handling-policy=disable_non_proxied_udp",
  // QUIC is UDP: it can't go through the proxy
  "--disable-quic",
  "--dns-prefetch-disable",
  "--disable-background-timer-throttling",
  "--disable-renderer-backgrounding",
  "--disable-backgrounding-occluded-windows",
  "--disable-breakpad",
  "--disable-crash-reporter",
  "--no-first-run",
  "--no-default-browser-check",
  "--password-store=basic",
  "--use-mock-keychain",
  "--mute-audio",
  "--js-flags=--max-old-space-size=512",
];

/**
 * starts Chromium with puppeteer-core
 * @param {{ executablePath: string, proxy?: string }} options
 * @returns {Promise<import("puppeteer-core").Browser>}
 */
export const launchChromium = async ({ executablePath, proxy }) => {
  const { default: puppeteer } = await import("puppeteer-core");
  return puppeteer.launch({
    executablePath,
    headless: true,
    args: chromiumArgs({ proxy }),
    // the sandbox stays on: never --no-sandbox (the container allows it: online/tabs/chromium-seccomp.json)
    defaultViewport: { width: 1440, height: 900 },
    handleSIGINT: false,
    handleSIGTERM: false,
    handleSIGHUP: false,
    protocolTimeout: 60_000,
  });
};
