// /api/health: 200 when the server can do its job, 503 otherwise, for the
// external monitor. Checks the database, the disk the database lives on, the
// age of the last backup, how late the event loop runs, whether the Drive
// backup waits on the server's own setup (a key that doesn't open the tokens),
// and whether a deleted account's cleanup step keeps failing.

import { statfsSync } from "node:fs";

import { ACCOUNT_CLEANUP_JOB } from "./accountStore";

import type { Sql } from "./db";
import type { Rooms } from "./room/rooms";

/** the event loop's lag, measured every second */
let lagMs = 0;
let expected = Date.now() + 1_000;
setInterval(() => {
  lagMs = Math.max(0, Date.now() - expected);
  expected = Date.now() + 1_000;
}, 1_000).unref();

export const DISK_LIMIT = 0.8;
export const BACKUP_MAX_AGE_MS = 2 * 3_600_000;
export const LAG_LIMIT_MS = 500;
/** a deleted account's cleanup step failing this often (about 12 minutes of retries) is a problem */
export const CLEANUP_FAILING_ATTEMPTS = 3;

/** how full the disk at `dir` is (0–1), null if unknown */
export const diskUse = (dir: string) => {
  try {
    const stats = statfsSync(dir);
    return 1 - stats.bavail / stats.blocks;
  } catch {
    return null;
  }
};

export const health = async ({ sql, rooms, startedAt, build }: { sql: Sql; rooms: Rooms; startedAt: number; build: string }) => {
  const problems: string[] = [];
  let lastBackup: string | null = null;
  try {
    await sql`select 1`;
    const [row] = await sql<{ at: Date | null }[]>`select max(at) as at from backups_done`.catch(() => [{ at: null }]);
    lastBackup = row?.at ? row.at.toISOString() : null;
    // a fresh install has none yet: only late once the server has run 2 hours
    const since = row?.at ? row.at.getTime() : startedAt;
    if (process.env.KURVIQ_BACKUPS === "on" && Date.now() - since > BACKUP_MAX_AGE_MS) {
      problems.push("the last backup is older than 2 hours");
    }
    // the Drive backup can't use stored sign-ins because of Kurviq's own setup (DRIVE_TOKEN_KEY, Google client)
    const [stuck] = await sql<{ n: number }[]>`select count(*)::int as n from drive_accounts where backup = 'own' and error_kind = 'server'`.catch(() => [{ n: 0 }]);
    if (stuck?.n) {
      problems.push(`the Drive backup of ${stuck.n} account(s) waits on the server's setup (DRIVE_TOKEN_KEY or the Google client; see the jobs log)`);
    }
    // a deleted account's cleanup step (a grant at Google, a public snapshot) that keeps failing: the server's setup, Google or R2
    const [cleanup] = await sql<{ n: number }[]>`select count(*)::int as n from jobs where kind = ${ACCOUNT_CLEANUP_JOB} and attempts >= ${CLEANUP_FAILING_ATTEMPTS}`.catch(() => [{ n: 0 }]);
    if (cleanup?.n) {
      problems.push(`${cleanup.n} cleanup step(s) of deleted accounts keep failing (jobs.last_error; RUNBOOK "Account cleanup")`);
    }
  } catch {
    problems.push("the database does not answer");
  }
  const disk = diskUse(process.env.KURVIQ_DISK_PATH ?? "/");
  if (disk !== null && disk > DISK_LIMIT) {
    problems.push(`the disk is ${Math.round(disk * 100)} % full`);
  }
  if (lagMs > LAG_LIMIT_MS) {
    problems.push(`the event loop is ${lagMs} ms late`);
  }
  return {
    ok: problems.length === 0,
    problems,
    build,
    uptimeS: Math.round((Date.now() - startedAt) / 1000),
    disk: disk === null ? null : Math.round(disk * 100) / 100,
    lastBackup,
    ...rooms.stats(),
  };
};
