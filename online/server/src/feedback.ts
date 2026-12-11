// Bug reports and change requests (phase 6: moved from the Worker's D1,
// online/worker/feedback.ts): from the app (POST /api/feedback, forwarded by
// the Worker) and from agents (the MCP's send_feedback). Checked
// (scenes-mcp/feedback.mjs: plain text, limited length), rate-limited per
// sender, stored in Postgres. Who sent it is kept only as a keyed hash (of the
// IP address, or of the agent pairing), blanked after a day (./retention.ts).

import { cleanFeedback } from "../../../scenes-mcp/feedback.mjs";

import { countStat } from "./stats";

import type { Config } from "./config";
import type { Sql } from "./db";

/** reports per sender and hour */
export const FEEDBACK_PER_HOUR = 10;
/** reports of all senders together per day: bounds the storage even from many addresses */
export const FEEDBACK_ALL_PER_DAY = 500;

/** quota checks and the insert of one kind of message are serialised (one advisory lock per table) */
export const FEEDBACK_LOCK = 4_242_101;
export const CONTACT_LOCK = 4_242_102;

/**
 * The rate-limit key of an address (as the Worker's senderKey): IPv6 by its
 * /64 (one connection usually has a whole /64), "::" expanded first.
 */
export const senderKey = (ip: string) => {
  // IPv4 (also written inside IPv6, ::ffff:1.2.3.4): the address itself
  if (!ip.includes(":") || ip.includes(".")) {
    return ip;
  }
  const [head, tail] = ip.split("::");
  const left = head ? head.split(":") : [];
  const right = tail === undefined || tail === "" ? [] : tail.split(":");
  const groups = tail === undefined ? left : [...left, ...new Array<string>(Math.max(0, 8 - left.length - right.length)).fill("0"), ...right];
  return `${groups
    .slice(0, 4)
    .map((group) => (Number.parseInt(group, 16) || 0).toString(16))
    .join(":")}::/64`;
};

/**
 * The secret sender hashes are keyed with: COOKIE_KEY (the Worker's, so a
 * sender counts the same on both sides of the switch), else EDGE_SECRET
 */
export const senderSecret = (config: Pick<Config, "cookieKey" | "edgeSecret">): Uint8Array =>
  config.cookieKey ? new Uint8Array(Buffer.from(config.cookieKey, "base64")) : new TextEncoder().encode(config.edgeSecret);

/**
 * HMAC-SHA256 with a key derived from the secret for this purpose (not the
 * secret itself), shortened to 24 hex characters: the same value as the
 * Worker's keyedHash for the same secret. Counts per sender, identifies nobody.
 */
export const keyedHash = async (secret: Uint8Array, value: string) => {
  const master = await crypto.subtle.importKey("raw", secret as unknown as ArrayBuffer, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const derived = await crypto.subtle.sign("HMAC", master, new TextEncoder().encode("kurviq-sender-hash"));
  const key = await crypto.subtle.importKey("raw", derived, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(value)));
  return Buffer.from(mac.slice(0, 12)).toString("hex");
};

/** the sender of a report: from the app, its address; from an agent, its pairing (`pairing:<name>`) */
export const feedbackSender = (config: Pick<Config, "cookieKey" | "edgeSecret">, value: string) => keyedHash(senderSecret(config), `feedback:${value}`);

export type SaveResult = { id: number } | { error: string; status: number };

/**
 * Store a report, or say why not. The quotas are checked and the report
 * stored under one lock, so parallel requests can't all pass. Counted in the
 * statistics here (feedback, app / agent): callers don't count it again.
 */
export const saveFeedback = async (sql: Sql, input: unknown, { source, sender }: { source: "app" | "agent"; sender: string }): Promise<SaveResult> => {
  const checked = cleanFeedback((input && typeof input === "object" ? input : {}) as Record<string, unknown>);
  if (!checked.ok) {
    return { error: checked.error, status: 400 };
  }
  const { kind, title, text, scene } = checked.value;
  const rows = await sql.begin(async (tx) => {
    await tx`select pg_advisory_xact_lock(${FEEDBACK_LOCK})`;
    return tx<{ id: number }[]>`
      insert into feedback (kind, title, text, scene, source, sender)
      select ${kind}, ${title}, ${text}, ${scene}, ${source}, ${sender}
      where (select count(*) from feedback where sender = ${sender} and created_at > now() - interval '1 hour') < ${FEEDBACK_PER_HOUR}
        and (select count(*) from feedback where created_at > now() - interval '1 day') < ${FEEDBACK_ALL_PER_DAY}
      returning id`;
  });
  if (!rows.length) {
    return { error: `At most ${FEEDBACK_PER_HOUR} reports per hour, please try again later`, status: 429 };
  }
  countStat("feedback", source);
  return { id: Number(rows[0].id) };
};
