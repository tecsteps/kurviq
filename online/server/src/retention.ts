// Retention (phase 6: moved from the Worker's hourly cron,
// online/worker/retention.ts): a recurring job of the jobs process, every
// hour. Bug reports and change requests go 2 years after they were sent,
// contact messages 1 year after receipt; the sender hash (only needed for the
// rate limits: last hour / last day) is blanked in rows older than a day, so a
// stored report or message carries no sender identifier beyond ~25 hours.
// Also: sign-in sessions that ran out, redeemed agent sign-in codes past
// their expiry, and cloud scenes in the trash for TRASH_DAYS (deleted for
// good with their history and comments; their images go with the files GC a
// day later, a Drive backup's file to Drive's bin). Statistics are counters
// only and are kept.

import { registerJob, scheduleJob } from "./jobs";
import { logSafe } from "./http";
import { pruneUsedCodes } from "./agents/oauth";
import { pruneSessions } from "./sessions";
import { TRASH_DAYS } from "./store";

import type { Sql } from "./db";

export const RETENTION_JOB = "retention";
const HOUR_MS = 3_600_000;

/** `years` before `now` (calendar years, UTC) */
export const yearsAgo = (now: number, years: number) => {
  const date = new Date(now);
  date.setUTCFullYear(date.getUTCFullYear() - years);
  return date;
};

/** scenes in the trash for TRASH_DAYS: deleted for good (with their short links), how many */
export const emptyOldTrash = async (sql: Sql, now = Date.now()) => {
  const cutoff = new Date(now - TRASH_DAYS * 86_400_000);
  return sql.begin(async (tx) => {
    await tx`delete from pub_links where file_id in (select id::text from scenes where trashed_at < ${cutoff})`;
    return (await tx`delete from scenes where trashed_at < ${cutoff}`).count;
  });
};

/** delete what is past its retention; what was done, per table */
export const runRetention = async (sql: Sql, now = Date.now()) => {
  const done: Record<string, string> = {};
  const dayAgo = new Date(now - 86_400_000);
  const feedbackDeleted = await sql`delete from feedback where created_at < ${yearsAgo(now, 2)}`;
  const feedbackBlanked = await sql`update feedback set sender = '' where created_at < ${dayAgo} and sender <> ''`;
  done.feedback = `deleted ${feedbackDeleted.count}, sender removed from ${feedbackBlanked.count}`;
  const contactDeleted = await sql`delete from contact_messages where created_at < ${yearsAgo(now, 1)}`;
  const contactBlanked = await sql`update contact_messages set sender = '' where created_at < ${dayAgo} and sender <> ''`;
  done.contact_messages = `deleted ${contactDeleted.count}, sender removed from ${contactBlanked.count}`;
  done.sessions = `deleted ${await pruneSessions(sql, now)}`;
  done.oauth_codes_used = `deleted ${await pruneUsedCodes(sql, now)}`;
  done.trash = `deleted ${await emptyOldTrash(sql, now)}`;
  return done;
};

/** the hourly job (jobs process): registered, and due now (a start runs it once; it is idempotent) */
export const startRetention = async (sql: Sql) => {
  registerJob(RETENTION_JOB, async ({ sql: db }) => {
    console.log(`[retention] ${logSafe(JSON.stringify(await runRetention(db)))}`);
    return { again: new Date(Date.now() + HOUR_MS) };
  });
  await scheduleJob(sql, { kind: RETENTION_JOB, key: RETENTION_JOB });
};
