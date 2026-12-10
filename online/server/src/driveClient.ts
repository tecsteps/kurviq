// The Drive backup's calls to Google (the jobs container): an access token
// from the user's refresh token, the folder "Kurviq backup", and the backup
// files in it (made, updated, renamed, moved to the bin). Kurviq writes only
// files it made there: never an imported original. Tokens are never logged.
//
// Google's addresses: GOOGLE_API_BASE (locally the fake Google of `wrangler
// dev`, http://localhost:8790/fake-google; its OAuth then lives under
// /oauth/token there).

import { randomBytes } from "node:crypto";

import {
  BACKUP_PROPERTY,
  BACKUP_VALUE,
  DESCRIPTION,
  DriveProblem,
  FOLDER_MIME,
  FOLDER_NAME,
  SCENE_MIME,
  SCENE_PROPERTY,
  driveProblemOf,
  findQuery,
  multipartBody,
  tokenProblemOf,
} from "./driveBackupRules";

export const GOOGLE_TIMEOUT_MS = 30_000;

export type GoogleApp = {
  /** https://www.googleapis.com, or the fake Google */
  apiBase: string;
  clientId: string;
  clientSecret: string;
  fetch?: typeof fetch;
};

const trimSlashes = (value: string) => {
  let end = value.length;
  while (end > 0 && value[end - 1] === "/") {
    end--;
  }
  return value.slice(0, end);
};

const REAL_API = "https://www.googleapis.com";

/** Google's token endpoint for this API base (the fake Google keeps its OAuth next to its Drive) */
export const tokenUrlOf = (apiBase: string) => (trimSlashes(apiBase) === REAL_API ? "https://oauth2.googleapis.com/token" : `${trimSlashes(apiBase)}/oauth/token`);

type Answer = { status: number; body: any; location: string | null };

/** above this a file goes up as a resumable upload (Google: multipart is for 5 MB at most) */
export const MULTIPART_MAX_BYTES = 5 * 1024 * 1024;

/** the MD5 in a Drive answer (null: none) */
const md5Of = (body: { md5Checksum?: unknown } | null) => (typeof body?.md5Checksum === "string" ? body.md5Checksum : null);

const call = async (app: GoogleApp, url: string, init: RequestInit): Promise<Answer> => {
  try {
    const res = await (app.fetch ?? fetch)(url, { ...init, signal: AbortSignal.timeout(GOOGLE_TIMEOUT_MS) });
    const text = await res.text();
    let body: unknown = null;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      body = null;
    }
    return { status: res.status, body, location: res.headers.get("Location") };
  } catch (error) {
    throw new DriveProblem("unreachable", `Google can't be reached: ${(error as Error).name}`);
  }
};

/** a 1-hour access token from the refresh token (DriveProblem "revoked" when Google no longer accepts it) */
export const accessToken = async (app: GoogleApp, refreshToken: string): Promise<{ token: string; expiresAt: number }> => {
  const answer = await call(app, tokenUrlOf(app.apiBase), {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: app.clientId, client_secret: app.clientSecret, grant_type: "refresh_token", refresh_token: refreshToken }),
  });
  if (answer.status !== 200 || typeof answer.body?.access_token !== "string") {
    throw tokenProblemOf(answer.status, answer.body);
  }
  return { token: answer.body.access_token, expiresAt: Date.now() + Number(answer.body.expires_in ?? 3_600) * 1_000 };
};

/** Drive calls with one access token */
export const driveOf = (app: GoogleApp, token: string) => {
  const api = `${trimSlashes(app.apiBase)}/drive/v3`;
  const upload = `${trimSlashes(app.apiBase)}/upload/drive/v3`;
  const auth = { Authorization: `Bearer ${token}` };
  const jsonCall = (method: string, url: string, body?: unknown) =>
    call(app, url, { method, headers: body === undefined ? auth : { ...auth, "Content-Type": "application/json; charset=UTF-8" }, body: body === undefined ? undefined : JSON.stringify(body) });
  /** an answer that must be 200 (else its problem is thrown); 404: null */
  const ok = (answer: Answer) => {
    if (answer.status === 404) {
      return null;
    }
    if (answer.status !== 200) {
      throw driveProblemOf(answer.status, answer.body);
    }
    return answer.body;
  };
  const metadata = (name: string, extra: Record<string, unknown> = {}) => ({ name, description: DESCRIPTION, ...extra });
  const multipart = (meta: Record<string, unknown>, content: string) => multipartBody(meta, content, `kurviq-${randomBytes(12).toString("hex")}`);
  /**
   * The file's metadata and content in one upload: multipart up to 5 MB, else
   * resumable (the metadata opens a session, one PUT sends the content). 404:
   * the file is gone (an update).
   */
  const uploadCall = async (method: "POST" | "PATCH", path: string, meta: Record<string, unknown>, content: string): Promise<Answer> => {
    const fields = "fields=id,md5Checksum";
    const size = Buffer.byteLength(content, "utf8");
    if (size <= MULTIPART_MAX_BYTES) {
      const { body, contentType } = multipart(meta, content);
      return call(app, `${upload}${path}?uploadType=multipart&${fields}`, { method, headers: { ...auth, "Content-Type": contentType }, body });
    }
    const start = await call(app, `${upload}${path}?uploadType=resumable&${fields}`, {
      method,
      headers: { ...auth, "Content-Type": "application/json; charset=UTF-8", "X-Upload-Content-Type": SCENE_MIME, "X-Upload-Content-Length": String(size) },
      body: JSON.stringify(meta),
    });
    if (start.status !== 200) {
      return start;
    }
    if (!start.location) {
      throw new DriveProblem("other", "Google Drive opened no upload session");
    }
    return call(app, start.location, { method: "PUT", headers: { ...auth, "Content-Type": SCENE_MIME }, body: content });
  };

  return {
    /** the folder still usable (there and not in the bin)? */
    folderUsable: async (folderId: string) => {
      const body = ok(await jsonCall("GET", `${api}/files/${encodeURIComponent(folderId)}?fields=id,trashed`));
      return !!body && body.trashed !== true;
    },
    makeFolder: async (): Promise<string> => {
      const body = ok(await jsonCall("POST", `${api}/files?fields=id`, { name: FOLDER_NAME, mimeType: FOLDER_MIME, description: DESCRIPTION, appProperties: { [BACKUP_PROPERTY]: "backup-folder" } }));
      if (typeof body?.id !== "string") {
        throw new DriveProblem("other", "Google Drive made no folder");
      }
      return body.id;
    },
    /** the backup file of a scene in the folder (found by its appProperties), or null */
    findFile: async (folderId: string, sceneId: string): Promise<string | null> => {
      const query = encodeURIComponent(findQuery(folderId, sceneId));
      const body = ok(await jsonCall("GET", `${api}/files?q=${query}&fields=${encodeURIComponent("files(id)")}&pageSize=10`));
      const found = Array.isArray(body?.files) ? body.files.find((file: { id?: unknown }) => typeof file.id === "string") : null;
      return found ? found.id : null;
    },
    /** a new backup file with the content; its id and MD5 */
    createFile: async (folderId: string, sceneId: string, name: string, content: string) => {
      const meta = metadata(name, { mimeType: SCENE_MIME, parents: [folderId], appProperties: { [BACKUP_PROPERTY]: BACKUP_VALUE, [SCENE_PROPERTY]: sceneId } });
      const answer = ok(await uploadCall("POST", "/files", meta, content));
      if (typeof answer?.id !== "string") {
        throw new DriveProblem("other", "Google Drive made no file");
      }
      return { id: answer.id as string, md5: md5Of(answer) };
    },
    /** new content, name, out of the bin; null: the file is gone (deleted in Drive) */
    updateFile: async (fileId: string, name: string, content: string) => {
      const answer = ok(await uploadCall("PATCH", `/files/${encodeURIComponent(fileId)}`, metadata(name, { trashed: false }), content));
      return answer ? { id: fileId, md5: md5Of(answer) } : null;
    },
    /** rename, or into / out of the bin; false: the file is gone */
    setMeta: async (fileId: string, meta: { name?: string; trashed: boolean }) => !!ok(await jsonCall("PATCH", `${api}/files/${encodeURIComponent(fileId)}?fields=id`, meta)),
    /** what Drive has (the exit check): name, MD5, in the bin; null: gone */
    fileFacts: async (fileId: string): Promise<{ name: string; md5: string | null; trashed: boolean } | null> => {
      const body = ok(await jsonCall("GET", `${api}/files/${encodeURIComponent(fileId)}?fields=${encodeURIComponent("id,name,md5Checksum,trashed")}&supportsAllDrives=true`));
      return body ? { name: String(body.name ?? ""), md5: md5Of(body), trashed: body.trashed === true } : null;
    },
    /** the file's content (the exit check) */
    content: async (fileId: string): Promise<string | null> => {
      try {
        const res = await (app.fetch ?? fetch)(`${api}/files/${encodeURIComponent(fileId)}?alt=media`, { headers: auth, signal: AbortSignal.timeout(GOOGLE_TIMEOUT_MS) });
        return res.status === 200 ? await res.text() : null;
      } catch {
        return null;
      }
    },
  };
};

export type Drive = ReturnType<typeof driveOf>;
