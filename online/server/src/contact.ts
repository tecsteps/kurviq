// Contact messages (phase 6: moved from the Worker's D1). The Worker keeps
// the form at kurviq.com/contact (the page, checking what was typed, the
// honeypot, and the email through its send_email binding,
// online/worker/contact.ts) and stores each message here:
//
//   POST /internal/contact              { name, email, message } -> { id } | 429
//   POST /internal/contact/<id>/emailed the Worker sent it by email
//
// Rate-limited per sender like feedback (keyed hash of the IP address,
// blanked after a day); deleted a year after receipt (./retention.ts).

import { CONTACT_LOCK, keyedHash, senderKey, senderSecret } from "./feedback";
import { countStat } from "./stats";

import type { Config } from "./config";
import type { Sql } from "./db";

export const CONTACT_PER_HOUR = 5;
export const CONTACT_PER_DAY = 20;
/** all senders together per day: bounds storage and email even from many addresses */
export const CONTACT_ALL_PER_DAY = 200;

export const MAX_NAME = 100;
export const MAX_EMAIL = 200;
export const MAX_MESSAGE = 5000;
const EMAIL_RE = /^[^\s@<>()[\]\\,;:"]{1,64}@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/;

export type ContactInput = { name: string; email: string; message: string };

/** the message as the Worker checked it, checked again (the server trusts no shape); null: not acceptable */
export const contactOf = (body: unknown): ContactInput | null => {
  const value = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
  const { name = "", email, message } = value;
  if (typeof name !== "string" || typeof email !== "string" || typeof message !== "string") {
    return null;
  }
  if (name.length > MAX_NAME || email.length > MAX_EMAIL || !EMAIL_RE.test(email) || !message.trim() || message.length > MAX_MESSAGE) {
    return null;
  }
  return { name, email, message };
};

/** the sender, as a keyed hash of the address (the Worker's `contact:` hash) */
export const contactSender = (config: Pick<Config, "cookieKey" | "edgeSecret">, ip: string) => keyedHash(senderSecret(config), `contact:${senderKey(ip)}`);

/** stored (its id), or null: over a quota */
export const saveContact = async (sql: Sql, input: ContactInput, sender: string): Promise<number | null> => {
  const rows = await sql.begin(async (tx) => {
    await tx`select pg_advisory_xact_lock(${CONTACT_LOCK})`;
    return tx<{ id: number }[]>`
      insert into contact_messages (name, email, message, sender)
      select ${input.name || null}, ${input.email}, ${input.message}, ${sender}
      where (select count(*) from contact_messages where sender = ${sender} and created_at > now() - interval '1 hour') < ${CONTACT_PER_HOUR}
        and (select count(*) from contact_messages where sender = ${sender} and created_at > now() - interval '1 day') < ${CONTACT_PER_DAY}
        and (select count(*) from contact_messages where created_at > now() - interval '1 day') < ${CONTACT_ALL_PER_DAY}
      returning id`;
  });
  if (!rows.length) {
    return null;
  }
  countStat("contact");
  return Number(rows[0].id);
};

export const markEmailed = async (sql: Sql, id: number) => (await sql`update contact_messages set emailed = 1 where id = ${id}`).count > 0;
