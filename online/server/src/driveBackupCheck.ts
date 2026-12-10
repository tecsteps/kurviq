// The Drive backup's exit check (phase 5: "every Drive file equal to its
// scene's snapshot"), run by hand in the jobs container:
//   docker compose --env-file .env run --rm jobs node server.mjs --drive-backup-check [email]
// Per scene of each account with the backup on: the backup file in Drive has
// the scene's name, is in the bin exactly when the scene is in the trash, and
// its MD5 (Google's, over the bytes in Drive) equals the MD5 of the scene's
// file rendered now. A scene changed since its last backup is "pending"
// (still within the 15 minutes the backup may take) or "late". Imported
// originals are listed with their MD5 now and at import: Kurviq never writes
// them, so a run before and after shows they are unchanged.
// Prints one JSON line per scene and a summary; exits 1 when anything is
// missing, late or different.

import { backupFileName, md5Hex } from "./driveBackupRules";
import { accountOf, backupActive, sqlBackupDb } from "./driveBackupStore";
import { renderScene } from "./driveBackup";

import type { Sql } from "./db";
import type { BackupDeps } from "./driveBackup";
import type { Drive } from "./driveClient";
import type { BackupSceneRow } from "./driveBackupStore";
import type { BlobStore } from "./r2";

export type CheckState = "ok" | "pending" | "late" | "missing" | "different";

/** how long a change may wait for its backup before the check calls it late */
export const LATE_MS = 15 * 60_000;

type FileFacts = Awaited<ReturnType<Drive["fileFacts"]>>;

/** one scene's verdict from what Kurviq has and what Drive has (pure) */
export const verdictOf = (
  scene: BackupSceneRow & { updatedAt: Date },
  file: { pushedSeq: number | null } | null,
  facts: FileFacts,
  expectedMd5: string | null,
  now = Date.now(),
): { state: CheckState; why?: string } => {
  const waiting = now - scene.updatedAt.getTime() < LATE_MS ? "pending" : "late";
  if (!file) {
    return scene.trashed ? { state: "ok" } : { state: waiting, why: "not backed up yet" };
  }
  if (!facts) {
    return { state: "missing", why: "the file is gone from Drive" };
  }
  if (facts.trashed !== scene.trashed) {
    return { state: waiting, why: scene.trashed ? "the scene is in the trash, the file is not in the bin" : "the file is in Drive's bin" };
  }
  if (scene.trashed) {
    return { state: "ok" };
  }
  if (facts.name !== backupFileName(scene.name)) {
    return { state: waiting, why: `named "${facts.name}" in Drive` };
  }
  if (file.pushedSeq !== scene.seq) {
    return { state: waiting, why: `scene at ${scene.seq}, backup at ${file.pushedSeq}` };
  }
  return facts.md5 === expectedMd5 ? { state: "ok" } : { state: "different", why: "the content in Drive differs from the scene" };
};

type SceneLine = { kind: "scene"; user: string; scene: string; name: string; state: CheckState; why?: string };
type ImportLine = { kind: "import"; user: string; driveFileId: string; md5AtImport: string | null; md5Now: string | null };

type Print = (line: unknown) => void;

/** one account's scenes: each one's verdict printed and counted */
const checkScenes = async (sql: Sql, blobs: BlobStore, drive: Drive, user: { id: string; email: string }, counts: Record<CheckState, number>, print: Print) => {
  const db = sqlBackupDb(sql);
  const scenes = await sql<{ id: string; owner_id: string; seq: number; name: string; trashed: boolean; updated_at: Date }[]>`
    select id, owner_id, seq, name, trashed_at is not null as trashed, updated_at from scenes where owner_id = ${user.id} order by name`;
  for (const row of scenes) {
    const scene = { id: row.id, ownerId: row.owner_id, seq: row.seq, name: row.name, trashed: row.trashed, updatedAt: row.updated_at };
    const file = await db.fileOf(user.id, scene.id); // NOSONAR S9382: one scene at a time (Google's limits, memory)
    const facts = file ? await drive.fileFacts(file.driveFileId) : null; // NOSONAR S9382: one scene at a time
    const current = !!file && !scene.trashed && file.pushedSeq === scene.seq;
    const expected = current ? md5Hex((await renderScene(sql, blobs, scene)).text) : null; // NOSONAR S9382: one scene at a time
    const verdict = verdictOf(scene, file, facts, expected);
    counts[verdict.state]++;
    print({ kind: "scene", user: user.email, scene: scene.id, name: scene.name, ...verdict } satisfies SceneLine);
  }
};

/** one account's imported originals: their MD5 at import and now */
const checkImports = async (sql: Sql, drive: Drive, user: { id: string; email: string }, print: Print) => {
  const imports = await sql<{ drive_file_id: string; pushed_md5: string | null }[]>`
    select drive_file_id, pushed_md5 from drive_files where user_id = ${user.id} and role = 'import'`;
  for (const imported of imports) {
    const facts = await drive.fileFacts(imported.drive_file_id).catch(() => null); // NOSONAR S9382: one file at a time
    print({ kind: "import", user: user.email, driveFileId: imported.drive_file_id, md5AtImport: imported.pushed_md5, md5Now: facts?.md5 ?? null } satisfies ImportLine);
  }
};

/** the check for the accounts with the backup on (or one, by email); true: nothing late, missing or different */
export const checkBackups = async (sql: Sql, blobs: BlobStore, deps: Pick<BackupDeps, "driveFor">, email: string | null, print: Print = (line) => console.log(JSON.stringify(line))) => {
  const users = await sql<{ id: string; email: string }[]>`
    select u.id, u.email from users u join drive_accounts d on d.user_id = u.id
     where d.backup = 'own' and (${email}::text is null or lower(u.email) = lower(${email}::text)) order by u.email`;
  const counts: Record<CheckState, number> = { ok: 0, pending: 0, late: 0, missing: 0, different: 0 };
  for (const user of users) {
    const account = await accountOf(sql, user.id); // NOSONAR S9382: one account after the other (Google's limits)
    if (backupActive(account)) {
      const drive = await deps.driveFor(account, false); // NOSONAR S9382: one account after the other
      await checkScenes(sql, blobs, drive, user, counts, print); // NOSONAR S9382: one account after the other
      await checkImports(sql, drive, user, print); // NOSONAR S9382: one account after the other
    } else {
      print({ kind: "account", user: user.email, state: "stopped", error: account?.errorKind ?? null });
    }
  }
  print({ kind: "summary", accounts: users.length, ...counts });
  return counts.late + counts.missing + counts.different === 0;
};
