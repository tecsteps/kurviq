// The job "files-gc": images in R2 that no scene has used for a day are
// deleted (a day, so a scene deleted while another uploads the same image
// can't take it away from that one). Each one with its row locked, so an
// upload of the same bytes (claimFile in ./api.ts storeImage) waits and then
// stores them again. Runs hourly in the jobs container.

import { registerJob, scheduleJob } from "./jobs";
import { fileKey } from "./r2";
import { dropUnusedFile, unusedFiles } from "./store";

import type { JobCtx } from "./jobs";

export const FILES_GC = "files-gc";

export const collectFiles = async ({ sql, blobs }: JobCtx) => {
  for (const sha of await unusedFiles(sql)) {
    await dropUnusedFile(sql, sha, () => blobs.remove(fileKey(sha))); // NOSONAR S9382: one at a time, few per hour
  }
  return { again: new Date(Date.now() + 3_600_000) };
};

/** register the job and make sure it is scheduled (on start of the jobs container) */
export const startFilesGc = async (sql: JobCtx["sql"]) => {
  registerJob(FILES_GC, collectFiles);
  const [row] = await sql`select 1 from jobs where key = ${FILES_GC}`;
  if (!row) {
    await scheduleJob(sql, { kind: FILES_GC, key: FILES_GC });
  }
};
