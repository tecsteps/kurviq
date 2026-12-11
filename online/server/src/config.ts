// The server's settings, all from the environment (/opt/kurviq/.env on the
// server). Secrets never have defaults.

const need = (name: string) => {
  const value = process.env[name];
  if (!value) {
    throw new Error(`[config] ${name} is missing`);
  }
  return value;
};

export type Config = {
  port: number;
  databaseUrl: string;
  /** shared with the Worker: it signs who the user is (./edge.ts), the server signs its R2 requests */
  edgeSecret: string;
  /** where the Worker's blob route is (https://kurviq.com); unset: blobs in memory (tests) */
  blobOrigin: string | null;
  /** "app": the API and the rooms; "jobs": the background jobs */
  role: "app" | "jobs";
  /** the commit the image is built from */
  build: string;
  /** Google's APIs (the Drive import asks Drive who owns a file); locally the fake Google, e.g. http://localhost:8790/fake-google */
  googleApiBase: string;
  /** the Drive backup (./driveBackup.ts): seals Google refresh tokens (base64 of 32 bytes); unset: the backup can't be turned on */
  driveTokenKey: string | null;
  /** the DRIVE_TOKEN_KEY before a rotation (opens what it sealed) */
  driveTokenKeyPrevious: string | null;
  /** Kurviq's Google OAuth client (the jobs refresh the backup's access tokens); the id is public (online/google.json) */
  googleClientId: string | null;
  googleClientSecret: string | null;
  /** phase 6 (./serverState.ts): Kurviq's public address the Worker forwards from (redirects, cookies, OAuth metadata) */
  publicOrigin: string;
  /** the Worker's COOKIE_KEY (base64 of 32 bytes): opens sign-ins sealed before phase 6 and agents' tokens (./sealCompat.ts); unset: sign-in is off */
  cookieKey: string | null;
  cookieKeyPrevious: string | null;
  /** usage statistics (./stats.ts): counted only when "on" */
  statsEnabled: boolean;
};

export const loadConfig = (): Config => ({
  port: Number(process.env.PORT ?? 8080),
  databaseUrl: need("DATABASE_URL"),
  edgeSecret: need("EDGE_SECRET"),
  blobOrigin: process.env.BLOB_ORIGIN || null,
  role: process.env.KURVIQ_ROLE === "jobs" ? "jobs" : "app",
  build: process.env.KURVIQ_BUILD ?? "dev",
  googleApiBase: process.env.GOOGLE_API_BASE || "https://www.googleapis.com",
  driveTokenKey: process.env.DRIVE_TOKEN_KEY || null,
  driveTokenKeyPrevious: process.env.DRIVE_TOKEN_KEY_PREVIOUS || null,
  googleClientId: process.env.GOOGLE_CLIENT_ID || null,
  googleClientSecret: process.env.GOOGLE_CLIENT_SECRET || null,
  publicOrigin: new URL(process.env.PUBLIC_ORIGIN || "https://kurviq.com").origin,
  cookieKey: process.env.COOKIE_KEY || null,
  cookieKeyPrevious: process.env.COOKIE_KEY_PREVIOUS || null,
  statsEnabled: process.env.STATS_ENABLED === "on",
});
