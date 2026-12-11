// Google Drive calls of the Worker (the relay's ticket route, the public
// scenes' names), with the user's own access token.
//
// Every answer is sorted into what it means: a refusal, Drive full or
// rate-limited (wait, it is not the person's fault), or Google not reachable
// (5xx, timeouts: retry). Only refusals ever end someone's access.

import { readText } from "./bytes";
import { googleUrls } from "./google";
import type { GoogleEnv } from "./google";

export type DriveAnswer = { status: number; data: any; text: string };

export type DriveProblem = "unreachable" | "rate-limited" | "drive-full" | "token" | "access" | "not-picked" | "other";

/** a Drive request may take this long (shorter than the key-creation lease) */
const TIMEOUT_MS = 20_000;
/** answers are read at most this big (metadata) */
const ANSWER_BYTES = 4 * 1024 * 1024;
/** a body read up to `max` bytes as text; null: too big (the shared reader, ./bytes.ts) */
export { readText as readLimited } from "./bytes";

/** a Drive file id (also the ids of scenes, short links and shared folders) */
export const FILE_ID_RE = /^[A-Za-z0-9_-]{10,200}$/;

export const driveUrls = (env: GoogleEnv) => googleUrls(env, env.DEV_ORIGIN);

/** a Drive API call; status 0: no answer (network, timeout) */
export const driveCall = async (
  url: string,
  token: string,
  init: { method?: string; json?: unknown; body?: BodyInit; contentType?: string; timeoutMs?: number; maxBytes?: number } = {},
): Promise<DriveAnswer> => {
  const headers: Record<string, string> = { Authorization: `Bearer ${token}` };
  let body = init.body;
  if (init.json !== undefined) {
    headers["Content-Type"] = "application/json";
    body = JSON.stringify(init.json);
  } else if (init.contentType) {
    headers["Content-Type"] = init.contentType;
  }
  try {
    const res = await fetch(url, {
      method: init.method || "GET",
      headers,
      body,
      signal: AbortSignal.timeout(init.timeoutMs ?? TIMEOUT_MS),
    });
    const text = await readText(res.body, init.maxBytes ?? ANSWER_BYTES);
    if (text === null) {
      // bigger than allowed: not read (status 413, so callers can tell it from a refusal)
      return { status: 413, data: null, text: "" };
    }
    let data: any = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {}
    return { status: res.status, data, text };
  } catch {
    return { status: 0, data: null, text: "" };
  }
};

/** what a failed answer means (Google's error reasons tell quota from permissions) */
export const problemOf = (answer: DriveAnswer): DriveProblem => {
  const { status } = answer;
  const reason = String(answer.data?.error?.errors?.[0]?.reason ?? answer.data?.error?.status ?? "");
  if (status === 0 || status >= 500) {
    return "unreachable";
  }
  if (status === 429 || /rateLimit|RateLimit/.test(reason)) {
    return "rate-limited";
  }
  if (/storageQuotaExceeded|quotaExceeded/.test(reason)) {
    return "drive-full";
  }
  if (status === 401) {
    return "token";
  }
  if (status === 403) {
    return "access";
  }
  if (status === 404) {
    return "not-picked";
  }
  return "other";
};

const FILE_FIELDS = "id,name,trashed,headRevisionId,md5Checksum,capabilities(canEdit),appProperties";

export const getFile = (env: GoogleEnv, token: string, fileId: string, fields = FILE_FIELDS) =>
  driveCall(`${driveUrls(env).api}/files/${fileId}?fields=${encodeURIComponent(fields)}&supportsAllDrives=true`, token);

export const patchFile = (env: GoogleEnv, token: string, fileId: string, metadata: unknown) =>
  driveCall(`${driveUrls(env).api}/files/${fileId}?fields=id&supportsAllDrives=true`, token, { method: "PATCH", json: metadata });
