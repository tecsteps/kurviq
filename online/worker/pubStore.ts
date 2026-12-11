// Short links in D1 (binding FEEDBACK, table pub_links), while SERVER_STATE is
// off: the claim and the lookups that ./pubLinks.ts (a Drive file's, checked
// with Google) and ./cloud.ts (a Kurviq cloud scene's, checked by the server's
// access rules) share. One name per file or scene; names are global, first
// come first served (the name is the primary key). With SERVER_STATE on the
// same lives in Postgres (online/server/src/pubLinks.ts).

import type { D1 } from "./database";

/** a file's (or cloud scene's) short name, or null */
export const pubNameIn = async (db: D1, fileId: string): Promise<string | null> =>
  (await db.prepare("SELECT name FROM pub_links WHERE file_id = ?").bind(fileId).first<{ name: string }>())?.name ?? null;

/** who holds a short name (a file id or a cloud scene's id), or null */
export const pubHolderIn = async (db: D1, name: string): Promise<string | null> =>
  (await db.prepare("SELECT file_id FROM pub_links WHERE name = ?").bind(name).first<{ file_id: string }>())?.file_id ?? null;

/**
 * Give a file (or cloud scene) the short name `wanted` (checked by the
 * caller): its old one is freed in the same step. "taken": another one has it.
 */
export const claimPubIn = async (db: D1, fileId: string, wanted: string): Promise<"ok" | "taken"> => {
  const holder = await pubHolderIn(db, wanted);
  if (holder) {
    return holder === fileId ? "ok" : "taken";
  }
  try {
    await db.batch([
      db.prepare("DELETE FROM pub_links WHERE file_id = ?").bind(fileId),
      db.prepare("INSERT INTO pub_links (name, file_id, created_at) VALUES (?, ?, ?)").bind(wanted, fileId, new Date().toISOString()),
    ]);
  } catch {
    return "taken"; // someone else took it a moment ago
  }
  return "ok";
};

/** a file's (or cloud scene's) short name freed */
export const freePubIn = async (db: D1, fileId: string) => {
  await db.prepare("DELETE FROM pub_links WHERE file_id = ?").bind(fileId).run();
};
