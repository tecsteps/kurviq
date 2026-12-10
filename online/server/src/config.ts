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
};

export const loadConfig = (): Config => ({
  port: Number(process.env.PORT ?? 8080),
  databaseUrl: need("DATABASE_URL"),
  edgeSecret: need("EDGE_SECRET"),
  blobOrigin: process.env.BLOB_ORIGIN || null,
  role: process.env.KURVIQ_ROLE === "jobs" ? "jobs" : "app",
  build: process.env.KURVIQ_BUILD ?? "dev",
});
