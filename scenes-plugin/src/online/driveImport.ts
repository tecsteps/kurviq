// Import from Google Drive into Kurviq cloud (phase 2, D9): the tab lists the
// user's scene files in Drive (./drive.ts, read only), reads them one after
// the other and sends each to Kurviq's server (POST /api/scenes/import), which
// makes or merges the scene (online/server/src/importApi.ts). The dialog is
// ./importUI.tsx; its address is ?dialog=import (&view=report).

import type { DriveSceneFile } from "./drive";

/** a Drive file the server has imported as a scene of this user */
export type ImportedFile = { driveFileId: string; sceneId: string; sceneName: string | null; md5: string | null };

/** one import call as the report lists it */
export type ImportRow = {
  driveFileId: string;
  name: string;
  sceneId: string | null;
  sceneName: string | null;
  status: "done" | "skipped" | "failed";
  detail: string | null;
  /** entries of the file left out (not valid elements) */
  dropped?: number;
  at: string;
};

/** a Drive file in the dialog: new, imported and unchanged, changed in Drive since, or someone else's */
export type FileState = "new" | "unchanged" | "changed" | "other";

export type Outcome = "imported" | "merged" | "unchanged" | "copied" | "notOwner" | "skipped" | "failed";

/** one file's import as the run reports it */
export type RunResult = { fileId: string; name: string; outcome: Outcome; sceneName?: string; message?: string; dropped?: number };

/** what an import's left-out entries mean for the user (null: none left out) */
export const droppedText = (dropped: number | undefined) => {
  if (!dropped || dropped < 1) {
    return null;
  }
  return dropped === 1
    ? "1 entry of the Drive file was left out: it is not a valid element"
    : `${dropped} entries of the Drive file were left out: they are not valid elements`;
};

export const sameAccount = (a: string | null | undefined, b: string | null | undefined) => !!a && !!b && a.trim().toLowerCase() === b.trim().toLowerCase();

/** where a Drive file stands for this user */
export const fileStateOf = (file: DriveSceneFile, me: string | null, imported: Map<string, ImportedFile>): FileState => {
  if (!sameAccount(file.ownerEmail, me)) {
    return "other";
  }
  const known = imported.get(file.fileId);
  if (!known) {
    return "new";
  }
  return known.md5 === file.md5 ? "unchanged" : "changed";
};

/** the files picked at first: all that would change something (own new or changed ones) */
export const preselected = (files: DriveSceneFile[], me: string | null, imported: Map<string, ImportedFile>) =>
  new Set(files.filter((file) => ["new", "changed"].includes(fileStateOf(file, me, imported))).map((file) => file.fileId));

type Answer = { ok: boolean; status: number; body: Record<string, unknown> };

/** what the server's answer means for the report */
export const outcomeOf = (file: Pick<DriveSceneFile, "fileId" | "name">, answer: Answer): RunResult => {
  const { body } = answer;
  if (answer.ok && typeof body.status === "string" && ["imported", "merged", "unchanged", "copied"].includes(body.status)) {
    const dropped = typeof body.dropped === "number" && body.dropped > 0 ? { dropped: body.dropped } : {};
    return { fileId: file.fileId, name: file.name, outcome: body.status as Outcome, sceneName: typeof body.name === "string" ? body.name : undefined, ...dropped };
  }
  const message = typeof body.error === "string" ? body.error : `Kurviq's server answered ${answer.status}`;
  let outcome: Outcome = "failed";
  if (body.notOwner === true) {
    outcome = "notOwner";
  } else if (body.trashed === true) {
    outcome = "skipped";
  }
  return { fileId: file.fileId, name: file.name, outcome, message };
};

export type ImportIo = {
  /** the file's content now (Drive) */
  read(fileId: string): Promise<{ json: string; md5: string | null }>;
  /** one import call (the server) */
  send(body: Record<string, unknown>): Promise<Answer>;
};

/**
 * Import the files one after the other (each is read from Drive just before
 * it is sent). copies: the files to import as an own copy. A file that
 * fails doesn't stop the others.
 */
export const runImports = async (files: DriveSceneFile[], copies: Set<string>, io: ImportIo, onProgress: (done: number, result: RunResult) => void): Promise<RunResult[]> => {
  const results: RunResult[] = [];
  for (const file of files) {
    let result: RunResult;
    try {
      const { json, md5 } = await io.read(file.fileId); // NOSONAR S9382: one file at a time (memory, the server's quotas, progress)
      const answer = await io.send({ driveFileId: file.fileId, name: file.name, md5: md5 ?? file.md5, json, copy: copies.has(file.fileId) }); // NOSONAR S9382: one file at a time
      result = outcomeOf(file, answer);
    } catch (error) {
      result = { fileId: file.fileId, name: file.name, outcome: "failed", message: (error as Error).message || "It could not be read" };
    }
    results.push(result);
    onProgress(results.length, result);
  }
  return results;
};

/**
 * The import's API on Kurviq's server, as the tab's space's account. Each
 * import carries the user's current Google access token (X-Google-Token,
 * never in the body): the server asks Drive itself who owns the file.
 */
export const importApi = (account: () => string | null, googleToken: () => Promise<string | null>, fetchImpl: typeof fetch = (...args) => fetch(...args)) => {
  const headers = (): Record<string, string> => {
    const owner = account();
    return { "Content-Type": "application/json", ...(owner ? { "X-Kurviq-Account": owner } : {}) };
  };
  return {
    send: async (body: Record<string, unknown>): Promise<Answer> => {
      const token = await googleToken();
      const res = await fetchImpl("/api/scenes/import", {
        method: "POST",
        credentials: "same-origin",
        headers: { ...headers(), ...(token ? { "X-Google-Token": token } : {}) },
        body: JSON.stringify(body),
      });
      return { ok: res.ok, status: res.status, body: ((await res.json().catch(() => ({}))) ?? {}) as Record<string, unknown> };
    },
    /** the report and the files imported so far */
    list: async (): Promise<{ imports: ImportRow[]; files: ImportedFile[] }> => {
      const res = await fetchImpl("/api/scenes/imports", { credentials: "same-origin", headers: headers() });
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as { error?: string };
        throw new Error(body.error ?? `Kurviq's server answered ${res.status}`);
      }
      return res.json();
    },
  };
};

// -----------------------------------------------------------------------------
// the dialog's address: ?dialog=import (the list), &view=report (the report)
// -----------------------------------------------------------------------------

export type ImportView = "files" | "report";

/** the dialog's view the address names (null: closed) */
export const importViewOf = (search: string): ImportView | null => {
  const params = new URLSearchParams(search);
  if (params.get("dialog") !== "import") {
    return null;
  }
  return params.get("view") === "report" ? "report" : "files";
};

/** the address's query with the dialog's view (null: without the dialog) */
export const searchWithImportView = (search: string, view: ImportView | null) => {
  const params = new URLSearchParams(search);
  params.delete("dialog");
  params.delete("view");
  if (view) {
    params.set("dialog", "import");
    if (view === "report") {
      params.set("view", "report");
    }
  }
  const query = params.toString();
  return query ? `?${query}` : "";
};
