// The Drive import asks Google itself who owns a file and what its content is
// now (the browser's claims are not trusted): with the user's current access
// token, sent by the tab in X-Google-Token for this one request. The token is
// never stored and never logged.

import { HttpError } from "./http";
import { sameEmail } from "./importRules";

/** what Google says about a Drive file */
export type GoogleFileAnswer =
  | { kind: "file"; owner: string | null; md5: string | null; name: string | null; backup?: boolean }
  | { kind: "denied" }
  | { kind: "offline" };

export const GOOGLE_TIMEOUT_MS = 10_000;

/** Google's answer to files.get, as what it means for the import */
export const googleFileAnswer = (status: number, body: unknown): GoogleFileAnswer => {
  if ([401, 403, 404].includes(status)) {
    return { kind: "denied" };
  }
  if (status !== 200 || !body || typeof body !== "object") {
    return { kind: "offline" };
  }
  const data = body as { owners?: { emailAddress?: unknown }[]; md5Checksum?: unknown; name?: unknown; appProperties?: Record<string, unknown> };
  const owner = data.owners?.[0]?.emailAddress;
  return {
    kind: "file",
    owner: typeof owner === "string" ? owner.trim().toLowerCase() : null,
    md5: typeof data.md5Checksum === "string" ? data.md5Checksum.toLowerCase() : null,
    name: typeof data.name === "string" ? data.name : null,
    // a file of the Drive backup (./driveBackupRules.ts): never imported back
    ...(data.appProperties?.kurviq === "backup" ? { backup: true } : {}),
  };
};

/** the base address without trailing slashes (no regex: linear on any input) */
const trimSlashes = (value: string) => {
  let end = value.length;
  while (end > 0 && value[end - 1] === "/") {
    end--;
  }
  return value.slice(0, end);
};

/** asks Google about one file with the user's token (10 s at most) */
export const askGoogle = async (base: string, token: string, fileId: string, fetchImpl: typeof fetch = fetch): Promise<GoogleFileAnswer> => {
  const url = `${trimSlashes(base)}/drive/v3/files/${encodeURIComponent(fileId)}?fields=${encodeURIComponent("owners(emailAddress),md5Checksum,name,appProperties")}&supportsAllDrives=true`;
  try {
    const res = await fetchImpl(url, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(GOOGLE_TIMEOUT_MS) });
    return googleFileAnswer(res.status, await res.json().catch(() => null));
  } catch {
    return { kind: "offline" };
  }
};

/**
 * The import's facts from Google: whether the signed-in user owns the file,
 * checked against the md5 the tab sent (its content must be Google's current
 * one). Throws the HTTP error the tab gets otherwise.
 */
export const checkedOwnership = (answer: GoogleFileAnswer, userEmail: string, md5: string): { owner: boolean; ownerEmail: string | null } => {
  if (answer.kind === "denied") {
    throw new HttpError(403, "Google Drive doesn't let Kurviq read this file");
  }
  if (answer.kind === "offline") {
    throw new HttpError(502, "Google Drive can't be reached right now", { offline: true });
  }
  if (answer.backup) {
    throw new HttpError(409, "This file is Kurviq's own backup of a cloud scene: open the scene in Kurviq instead", { backupFile: true });
  }
  if (!answer.md5 || answer.md5 !== md5.toLowerCase()) {
    throw new HttpError(409, "The file changed in Google Drive in the meantime: read it again", { changed: true });
  }
  return { owner: sameEmail(answer.owner, userEmail), ownerEmail: answer.owner };
};

/** the user's Google access token for this request (401 without one) */
export const googleTokenOf = (header: string | string[] | undefined) => {
  const token = (Array.isArray(header) ? header[0] : header)?.trim() ?? "";
  if (!/^[\w.~+/-]{10,4096}=*$/.test(token)) {
    throw new HttpError(401, "Kurviq needs your Google Drive access to import (sign in again)", { notConnected: true });
  }
  return token;
};
