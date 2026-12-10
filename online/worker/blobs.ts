// R2 for Kurviq's server (online/server/src/r2.ts): the server holds no R2
// credentials; it asks here, signed with EDGE_SECRET (online/server/src/edge.ts,
// signBlob: method, path and the SHA-256 of the body, valid 2 minutes).
//
//   /internal/blob/files/<key>     GET HEAD PUT DELETE   images f/<sha256>, snapshots snap/…, daily/…,
//                                                        public snapshots pub/<sceneId>.json (../server/src/publicSnapshot.ts)
//
// Only the server reaches these (signed). Guests read a public snapshot
// through the server's /api/scenes/<id>/public (./cloud.ts), which checks
// the scene's link access first: R2 is never served to the browser directly.
//   /internal/blob/backups/<key>   PUT only, new keys only (db/YYYY/MM/DD/HHMM.dump.age)
//
// So a stolen server can't read, list or delete backups, and the bucket lock
// keeps them 14 days whatever happens.

import { BLOB_HEADERS, sha256Of, verifyBlob } from "../server/src/edge";

export type BlobsEnv = {
  EDGE_SECRET?: string;
  FILES?: R2Bucket;
  BACKUPS?: R2Bucket;
};

const ROUTE = /^\/internal\/blob\/(files|backups)\/(.+)$/;
const FILE_KEY = /^(?:f\/[0-9a-f]{64}|(?:snap|daily)\/[0-9a-f-]{36}\/[\w.-]{1,80}|pub\/[0-9a-f-]{36}\.json)$/;

/** a key the server may read, write and delete in the files bucket */
export const fileKeyAllowed = (key: string) => FILE_KEY.test(key);
const BACKUP_KEY = /^db\/\d{4}\/\d{2}\/\d{2}\/\d{4}\.dump\.age$/;
const MAX_BYTES = 95 * 1024 * 1024;
/** a backup's key names its time: only keys within 15 minutes of now (so nobody can fill future slots) */
const BACKUP_CLOCK_MS = 15 * 60_000;

export const backupKeyIsNow = (key: string, now = Date.now()) => {
  const match = /^db\/(\d{4})\/(\d{2})\/(\d{2})\/(\d{2})(\d{2})\.dump\.age$/.exec(key);
  if (!match) {
    return false;
  }
  const at = Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]), Number(match[4]), Number(match[5]));
  return Math.abs(now - at) <= BACKUP_CLOCK_MS;
};

const text = (status: number, body: string) => new Response(body, { status, headers: { "Content-Type": "text/plain", "Cache-Control": "no-store" } });

/** a signed PUT: the body must be the signed one; a backup is never replaced */
const putBlob = async (request: Request, bucket: R2Bucket, key: string, isBackup: boolean) => {
  if (Number(request.headers.get("Content-Length") ?? 0) > MAX_BYTES) {
    return text(413, "Too large");
  }
  const body = new Uint8Array(await request.arrayBuffer());
  if (body.length > MAX_BYTES || (await sha256Of(body)) !== request.headers.get(BLOB_HEADERS.sha)) {
    return text(400, "The body is not the signed one");
  }
  if (isBackup && (await bucket.head(key))) {
    return text(409, "Exists");
  }
  await bucket.put(key, body, { httpMetadata: { contentType: request.headers.get("Content-Type") ?? "application/octet-stream" } });
  return text(200, "ok");
};

const readBlob = async (bucket: R2Bucket, key: string, headOnly: boolean) => {
  const object = headOnly ? await bucket.head(key) : await bucket.get(key);
  if (!object) {
    return text(404, "Not found");
  }
  const headers = new Headers({ "Content-Type": object.httpMetadata?.contentType ?? "application/octet-stream", "Cache-Control": "no-store" });
  return new Response(headOnly ? null : (object as R2ObjectBody).body, { status: 200, headers });
};

export const handleBlobs = async (request: Request, env: BlobsEnv, url: URL): Promise<Response | null> => {
  const match = ROUTE.exec(url.pathname);
  if (!match) {
    return null;
  }
  const [, bucketName, key] = match;
  const bucket = bucketName === "files" ? env.FILES : env.BACKUPS;
  if (!env.EDGE_SECRET || !bucket) {
    return text(404, "Not found");
  }
  const method = request.method;
  const allowed = bucketName === "files" ? ["GET", "HEAD", "PUT", "DELETE"].includes(method) && fileKeyAllowed(key) : method === "PUT" && BACKUP_KEY.test(key) && backupKeyIsNow(key);
  const signedOk = await verifyBlob(env.EDGE_SECRET, { method, path: url.pathname, header: (name) => request.headers.get(name) });
  if (!signedOk) {
    return text(401, "Not signed");
  }
  if (!allowed) {
    return text(403, "Not allowed");
  }
  if (method === "PUT") {
    return putBlob(request, bucket, key, bucketName === "backups");
  }
  if (method === "DELETE") {
    await bucket.delete(key);
    return text(200, "ok");
  }
  return readBlob(bucket, key, method === "HEAD");
};
