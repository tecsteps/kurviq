// The backup container (node server.mjs --backup): every hour pg_dump
// (custom format, compressed) | age -r <public key>, uploaded through the
// Worker into the bucket kurviq-backups (write-only for this server: it can't
// read, list or delete backups; the bucket lock keeps them 14 days, a
// lifecycle rule deletes them after 15). This host has only the public key,
// so it can't read its own backups.
//
// One backup is the encrypted stream cut into parts of at most 32 MiB
// (db/YYYY/MM/DD/HHMM/000.age, 001.age, …), so memory stays bounded and no
// part reaches the Worker's limit; db/YYYY/MM/DD/HHMM/manifest.json is written
// last (the parts in order, their sizes and SHA-256): a backup without its
// manifest is unfinished and never restored. Restore: the parts concatenated
// are one age file (online/server/test/restore-drill.mjs). Backups made
// before (one object, db/YYYY/MM/DD/HHMM.dump.age) stay restorable.
// Each finished backup (its manifest) is noted in backups_done; /api/health
// turns 503 when the last is older than 2 hours.

import { spawn } from "node:child_process";
import { createHash } from "node:crypto";

import { logSafe } from "./http";
import { blobRequest } from "./r2";

import type { Sql } from "./db";

const run = (command: string, args: string[], input: NodeJS.ReadableStream | null) => {
  const child = spawn(command, args, { stdio: [input ? "pipe" : "ignore", "pipe", "pipe"] });
  if (input) {
    child.stdin!.on("error", () => {}); // the reader died: its exit code tells why
    input.pipe(child.stdin!);
  }
  let stderr = "";
  child.stderr!.on("data", (chunk: Buffer) => {
    stderr = (stderr + chunk.toString()).slice(-2_000);
  });
  const done = new Promise<void>((resolve, reject) =>
    child.on("close", (code) => (code === 0 ? resolve() : reject(new Error(`${command} exited with ${code}: ${stderr.trim()}`)))),
  );
  return { stdout: child.stdout!, done, kill: () => child.kill() };
};

/** never dumped: the contents of unlogged tables (the statistics' day keys and HLL registers), named too */
export const DUMP_EXCLUDES = ["--no-unlogged-table-data", "--exclude-table-data=stats_hll", "--exclude-table-data=stats_keys"];

/** a backup's parts: at most this many bytes each (the Worker takes up to 95 MiB per request) */
export const BACKUP_PART_BYTES = 32 * 1024 * 1024;

/** the backup's folder, named by its UTC time: db/YYYY/MM/DD/HHMM */
export const backupPrefix = (now = new Date()) => {
  const iso = now.toISOString();
  return `db/${iso.slice(0, 4)}/${iso.slice(5, 7)}/${iso.slice(8, 10)}/${iso.slice(11, 13)}${iso.slice(14, 16)}`;
};

/**
 * A part's number in its key: at least 3 digits (000, 001, …, 999, 1000, …),
 * at most 6; the Worker (online/worker/blobs.ts BACKUP_KEY) and the restore
 * drill take exactly these. That names up to 1,000,000 parts, but it is not
 * the largest backup that can finish: the manifest (about 130 bytes per part:
 * {"key":"db/…/123.age","bytes":…,"sha256":"<64 hex>"}) must fit one Worker
 * request (95 MiB: some 750,000 parts, about 23 TiB), and the Worker
 * takes a backup's keys only up to 3 hours after its start, so the manifest
 * must be written by then: the real limit is what dump, encryption and upload
 * get through in about 3 hours (hundreds of GB; the database is far smaller).
 */
export const MAX_PARTS = 1_000_000;
export const partKey = (prefix: string, index: number) => {
  if (!Number.isInteger(index) || index < 0 || index >= MAX_PARTS) {
    throw new Error(`a backup has at most ${MAX_PARTS} parts`);
  }
  return `${prefix}/${String(index).padStart(3, "0")}.age`;
};
export const manifestKey = (prefix: string) => `${prefix}/manifest.json`;

export type BackupPart = { key: string; bytes: number; sha256: string };
export type BackupManifest = { format: "kurviq-backup-1"; at: string; bytes: number; sha256: string; parts: BackupPart[] };

const sha256Of = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

/**
 * The stream cut into parts of exactly `partBytes` (the last one shorter),
 * each stored with `put` before more is read (so at most about one part is
 * in memory); the parts in order and the whole stream's size and SHA-256.
 */
export const uploadParts = async (stream: AsyncIterable<Uint8Array>, prefix: string, put: (key: string, body: Uint8Array) => Promise<unknown>, partBytes = BACKUP_PART_BYTES) => {
  const parts: BackupPart[] = [];
  const whole = createHash("sha256");
  let pending: Uint8Array[] = [];
  let size = 0;
  const store = async (body: Uint8Array) => {
    const key = partKey(prefix, parts.length);
    await put(key, body);
    parts.push({ key, bytes: body.length, sha256: sha256Of(body) });
  };
  for await (const chunk of stream) {
    whole.update(chunk);
    pending.push(chunk);
    size += chunk.length;
    while (size >= partBytes) {
      const joined = Buffer.concat(pending, size);
      // the rest is kept apart before the upload: only this part and the rest are held, not the chunks they came from
      pending = [joined.subarray(partBytes)];
      size -= partBytes;
      await store(joined.subarray(0, partBytes)); // NOSONAR S9382: the parts go one after the other, in order
    }
  }
  if (size > 0) {
    await store(Buffer.concat(pending, size));
  }
  return { parts, bytes: parts.reduce((sum, part) => sum + part.bytes, 0), sha256: whole.digest("hex") };
};

/** one backup: dump, encrypt, upload in parts, the manifest last, note it */
export const backupOnce = async (sql: Sql, { origin, secret, recipient }: { origin: string; secret: string; recipient: string }, now = new Date(), partBytes = BACKUP_PART_BYTES) => {
  // the statistics' day keys and HLL registers (unlogged tables) are never in a backup (./stats.ts)
  const dump = run("pg_dump", ["--format=custom", "--compress=6", "--no-owner", "--no-privileges", ...DUMP_EXCLUDES], null);
  const age = run("age", ["-r", recipient], dump.stdout);
  const finished = Promise.all([dump.done, age.done]);
  finished.catch(() => {}); // awaited below, after the upload (or the upload's own error is the one thrown)
  const prefix = backupPrefix(now);
  const put = (key: string, body: Uint8Array, type = "application/octet-stream") => blobRequest(origin, secret, "backups", "PUT", key, body, type);
  let uploaded: Awaited<ReturnType<typeof uploadParts>>;
  try {
    uploaded = await uploadParts(age.stdout, prefix, put, partBytes);
  } catch (error) {
    dump.kill();
    age.kill();
    throw error;
  }
  await finished; // a dump that failed half-way gets no manifest: never restored
  if (!uploaded.parts.length) {
    throw new Error("the dump was empty");
  }
  const manifest: BackupManifest = { format: "kurviq-backup-1", at: now.toISOString(), ...uploaded };
  const key = manifestKey(prefix);
  await put(key, new TextEncoder().encode(JSON.stringify(manifest)), "application/json");
  await sql`insert into backups_done (key, bytes) values (${key}, ${uploaded.bytes})`;
  console.log(`[backup] ${key} (${uploaded.bytes} bytes in ${uploaded.parts.length} parts)`);
  return key;
};

export const runBackups = (sql: Sql, settings: { origin: string; secret: string; recipient: string }, intervalMs = 3_600_000) => {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const tick = async () => {
    try {
      await backupOnce(sql, settings);
      timer = setTimeout(tick, intervalMs);
    } catch (error) {
      console.error(`[backup] failed, again in 10 minutes: ${logSafe((error as Error).message)}`);
      timer = setTimeout(tick, 600_000);
    }
  };
  timer = setTimeout(tick, 30_000);
  return () => {
    if (timer) clearTimeout(timer);
  };
};
