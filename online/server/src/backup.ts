// The backup container (node server.mjs --backup): every hour pg_dump
// (custom format, compressed) | age -r <public key>, uploaded through the
// Worker into the bucket kurviq-backups (write-only for this server: it can't
// read, list or delete backups; the bucket lock keeps them 14 days, a
// lifecycle rule deletes them after 15). This host has only the public key,
// so it can't read its own backups. Each finished upload is noted in
// backups_done; /api/health turns 503 when the last is older than 2 hours.

import { spawn } from "node:child_process";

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
  return { stdout: child.stdout!, done };
};

/** never dumped: the contents of unlogged tables (the statistics' day keys and HLL registers), named too */
export const DUMP_EXCLUDES = ["--no-unlogged-table-data", "--exclude-table-data=stats_hll", "--exclude-table-data=stats_keys"];

export const backupKey = (now = new Date()) => {
  const iso = now.toISOString();
  return `db/${iso.slice(0, 4)}/${iso.slice(5, 7)}/${iso.slice(8, 10)}/${iso.slice(11, 13)}${iso.slice(14, 16)}.dump.age`;
};

/** one backup: dump, encrypt, upload, note it */
export const backupOnce = async (sql: Sql, { origin, secret, recipient }: { origin: string; secret: string; recipient: string }) => {
  // the statistics' day keys and HLL registers (unlogged tables) are never in a backup (./stats.ts)
  const dump = run("pg_dump", ["--format=custom", "--compress=6", "--no-owner", "--no-privileges", ...DUMP_EXCLUDES], null);
  const age = run("age", ["-r", recipient], dump.stdout);
  const chunks: Buffer[] = [];
  age.stdout.on("data", (chunk: Buffer) => chunks.push(chunk));
  await Promise.all([dump.done, age.done]);
  const body = new Uint8Array(Buffer.concat(chunks));
  const key = backupKey();
  await blobRequest(origin, secret, "backups", "PUT", key, body, "application/octet-stream");
  await sql`insert into backups_done (key, bytes) values (${key}, ${body.length})`;
  console.log(`[backup] ${key} (${body.length} bytes)`);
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
