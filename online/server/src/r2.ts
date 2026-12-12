// R2 for the server: through the Worker (its R2 bindings), so this server
// holds no R2 credentials (online/worker/blobs.ts). Images are stored by the
// SHA-256 of their bytes (f/<sha256>) in kurviq-files, snapshots under snap/
// and daily/ (R2 lifecycle rules delete them after 30 days / 1 year);
// backups go to kurviq-backups, write-only (./backup.ts).
// Without BLOB_ORIGIN (tests, local development) objects are kept in memory.

import { signBlob } from "./edge";

import type { Config } from "./config";

export interface BlobStore {
  put(key: string, body: Uint8Array, contentType: string): Promise<void>;
  get(key: string): Promise<Uint8Array | null>;
  remove(key: string): Promise<void>;
  has(key: string): Promise<boolean>;
}

export const memoryBlobs = (): BlobStore & { keys(): string[] } => {
  const objects = new Map<string, Uint8Array>();
  return {
    put: async (key, body) => {
      objects.set(key, body);
    },
    get: async (key) => objects.get(key) ?? null,
    remove: async (key) => {
      objects.delete(key);
    },
    has: async (key) => objects.has(key),
    keys: () => [...objects.keys()],
  };
};

export type Bucket = "files" | "backups";

/** the Worker's mark on a 404 from the bucket itself (online/worker/blobs.ts): the object is not there */
export const ABSENT_HEADER = "x-kurviq-blob";

/** a read's answer "not there", from the bucket (a write must have landed; a delete answers 200 either way) */
const absent = (res: Response, method: string) => res.status === 404 && (method === "GET" || method === "HEAD") && res.headers.get(ABSENT_HEADER) === "absent";

/** one signed request to the Worker's blob route */
export const blobRequest = async (origin: string, secret: string, bucket: Bucket, method: string, key: string, body: Uint8Array | null = null, contentType?: string) => {
  const path = `/internal/blob/${bucket}/${key}`;
  const headers: Record<string, string> = await signBlob(secret, { method, path, body });
  if (contentType) {
    headers["Content-Type"] = contentType;
  }
  const res = await fetch(new URL(path, origin), { method, headers, body: body ? (body as unknown as BodyInit) : undefined });
  // "not there" only when the bucket said so (a read; the Worker marks it): any other 404 (a route or binding
  // missing) or failure is an error, so a removal or a lookup that didn't reach the bucket is never taken for done
  if (!res.ok && !absent(res, method)) {
    throw new Error(`[blob] ${method} ${bucket}/${key}: ${res.status} ${(await res.text().catch(() => "")).slice(0, 200)}`);
  }
  return res;
};

export const edgeBlobs = (origin: string, secret: string): BlobStore => ({
  put: async (key, body, contentType) => {
    await blobRequest(origin, secret, "files", "PUT", key, body, contentType);
  },
  get: async (key) => {
    const res = await blobRequest(origin, secret, "files", "GET", key);
    return res.status === 404 ? null : new Uint8Array(await res.arrayBuffer());
  },
  remove: async (key) => {
    await blobRequest(origin, secret, "files", "DELETE", key);
  },
  has: async (key) => (await blobRequest(origin, secret, "files", "HEAD", key)).status === 200,
});

export const blobsOf = (config: Config): BlobStore => (config.blobOrigin ? edgeBlobs(config.blobOrigin, config.edgeSecret) : memoryBlobs());

export const fileKey = (sha256: string) => `f/${sha256}`;
