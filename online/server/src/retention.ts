// Retention (phase 6: moved from the Worker's hourly cron,
// online/worker/retention.ts): a recurring job of the jobs process, every
// hour. Bug reports and change requests go 2 years after they were sent,
// contact messages 1 year after receipt; the sender hash (only needed for the
// rate limits: last hour / last day) is blanked in rows older than a day, so a
// stored report or message carries no sender identifier beyond ~25 hours.
// Also: sign-in sessions that ran out, redeemed agent sign-in codes past
// their expiry, agent grants revoked or unused for 90 days (and browsers'
// agent sign-outs after 180 days, ./agents/grants.ts), and cloud scenes in the trash for TRASH_DAYS (deleted for
// good with their history and comments; their images go with the files GC a
// day later, a Drive backup's file to Drive's bin), a scene's history older
// than HISTORY_DAYS (pruneHistory; the ids of its batches stay LANDED_DAYS in
// landed_batches). Statistics are counters only and are kept.

import { registerJob, scheduleJob } from "./jobs";
import { logSafe } from "./http";
import { pruneGrants } from "./agents/grants";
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
export const emptyOldTrash = (sql: Sql, now = Date.now()) => {
  const cutoff = new Date(now - TRASH_DAYS * 86_400_000);
  return sql.begin(async (tx) => {
    await tx`delete from pub_links where file_id in (select id::text from scenes where trashed_at < ${cutoff})`;
    return (await tx`delete from scenes where trashed_at < ${cutoff}`).count;
  });
};

/** how long a scene's History goes back (ops, element versions, docs; concept: 30 days) */
export const HISTORY_DAYS = 30;

/**
 * One scene's history before `keepFrom` (the first change within
 * HISTORY_DAYS, or its newest change) deleted, in one transaction. Kept: every
 * change from keepFrom on, each element's newest version and the newest doc
 * before it (so the scene at keepFrom - 1, and every later version, is still
 * complete: store.ts stateAt), and the element versions an imported Drive
 * file was merged as, for import records made before Drive's own elements
 * were kept (drive_state without base: the merge bases of its next import,
 * importApi.ts cloudBasesOf). Rows deleted, per table.
 */
export const pruneSceneHistory = (sql: Sql, sceneId: string, cutoff: Date) =>
  sql.begin(async (tx) => {
    const [{ keep }] = await tx<{ keep: number }[]>`
      select coalesce((select min(seq) from ops where scene_id = ${sceneId} and at >= ${cutoff}), (select max(seq) from ops where scene_id = ${sceneId}), 0) as keep`;
    const versions = await tx`
      delete from element_versions v
       where v.scene_id = ${sceneId} and v.seq < ${keep}
         and exists (select 1 from element_versions n where n.scene_id = v.scene_id and n.id = v.id and n.seq > v.seq and n.seq < ${keep})
         and not exists (
           select 1 from drive_files f
            where f.scene_id = v.scene_id and f.role = 'import' and f.drive_state -> 'base' is null
              and f.drive_state -> 'elements' -> v.id ->> 2 = v.data ->> 'version')`;
    const docs = await tx`
      delete from scene_docs d
       where d.scene_id = ${sceneId} and d.seq < ${keep}
         and exists (select 1 from scene_docs n where n.scene_id = d.scene_id and n.seq > d.seq and n.seq < ${keep})`;
    // the evidence that these batches landed stays (landed_batches, LANDED_DAYS): a tab asleep for longer than the
    // history learns that its unanswered batch landed, and doesn't send the old change again (store.ts landedBatches)
    await tx`
      insert into landed_batches (scene_id, batch_id, seq, at)
      select scene_id, batch_id, seq, at from ops where scene_id = ${sceneId} and seq < ${keep}
      on conflict (scene_id, batch_id) do nothing`;
    const ops = await tx`delete from ops where scene_id = ${sceneId} and seq < ${keep}`;
    return { ops: ops.count, versions: versions.count, docs: docs.count };
  });

/**
 * How long a batch's id is kept (landed_batches, counted from its commit):
 * the app asks the room about an unanswered batch only while it is younger
 * than this less a day (scenes-plugin/src/online/liveDoc.ts LANDED_KNOWN_MS);
 * an older one is kept as a conflict copy, never sent again.
 */
export const LANDED_DAYS = 60;

/** batch ids older than LANDED_DAYS: deleted, how many */
export const pruneLandedBatches = async (sql: Sql, now = Date.now()) =>
  (await sql`delete from landed_batches where at < ${new Date(now - LANDED_DAYS * 86_400_000)}`).count;

/** the history older than HISTORY_DAYS, of up to `limit` scenes per run (the rest next hour): what was deleted */
export const pruneHistory = async (sql: Sql, now = Date.now(), limit = 200) => {
  const cutoff = new Date(now - HISTORY_DAYS * 86_400_000);
  // scenes with an old change that is not their newest (the newest change always stays)
  const scenes = await sql<{ scene_id: string }[]>`
    select distinct o.scene_id from ops o join scenes s on s.id = o.scene_id where o.at < ${cutoff} and o.seq < s.seq limit ${limit}`;
  const total = { scenes: scenes.length, ops: 0, versions: 0, docs: 0 };
  for (const { scene_id } of scenes) {
    const done = await pruneSceneHistory(sql, scene_id, cutoff); // NOSONAR S9382: one scene at a time, each its own short transaction
    total.ops += done.ops;
    total.versions += done.versions;
    total.docs += done.docs;
  }
  return total;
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
  const grants = await pruneGrants(sql, now);
  done.agent_grants = `deleted ${grants.grants}, tombstones deleted ${grants.tombstones}`;
  done.trash = `deleted ${await emptyOldTrash(sql, now)}`;
  const history = await pruneHistory(sql, now);
  done.history = `${history.scenes} scenes: deleted ${history.ops} changes, ${history.versions} element versions, ${history.docs} docs`;
  done.landed_batches = `deleted ${await pruneLandedBatches(sql, now)}`;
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
