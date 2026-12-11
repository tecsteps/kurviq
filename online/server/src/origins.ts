// Which addresses count as "this machine" (the same rules as the Worker's
// online/worker/origins.ts): a development server (loopback only), and the
// user's local Kurviq (loopback or a *.test name, e.g. http://draw.test),
// which signs in through kurviq.com.

const hostOf = (origin: string | null | undefined) => {
  if (!origin) {
    return null;
  }
  try {
    const url = new URL(origin);
    return url.protocol === "http:" || url.protocol === "https:" ? url.hostname : null;
  } catch {
    return null;
  }
};

const isLoopbackHost = (host: string) => host === "localhost" || host === "127.0.0.1" || host === "[::1]" || host.endsWith(".localhost");

/** a development server on this machine (loopback only) */
export const isDevOrigin = (origin: string | null | undefined) => {
  const host = hostOf(origin);
  return host !== null && isLoopbackHost(host);
};

/** the user's local install: loopback or *.test, any port, http or https */
export const isLocalInstall = (origin: string | null | undefined) => {
  const host = hostOf(origin);
  return host !== null && (isLoopbackHost(host) || host.endsWith(".test"));
};
