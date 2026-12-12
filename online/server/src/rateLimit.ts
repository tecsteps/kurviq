// Per-account limits on writes that could be used to spam or to probe
// (phase 4 security review): adding people, changing a scene's sharing,
// making scenes, and the heavy account calls (export, delete). One token
// bucket per account and kind, in this process (Kurviq's server is one
// process); refused with 429 and a message that says when to try again.
// Short bursts are allowed (a burst of 60, then 1 a second); the *Day kinds
// cap a whole day on top (refilled evenly over 24 hours).

import { HttpError } from "./http";
import { TokenBucket } from "./live";

const DAY = 86_400;
const HOUR = 3_600;

/** per kind: tokens a second, the burst, and what the refusal says */
export const LIMITS = {
  /** POST /api/scenes/<id>/members */
  addMember: { rate: 1, burst: 60, message: "You added many people in a short time: try again in a minute" },
  /** POST /api/scenes/<id>/members, per day */
  addMemberDay: { rate: 300 / DAY, burst: 300, message: "You can add at most 300 people to scenes a day: try again tomorrow" },
  /** PATCH /api/scenes/<id>/sharing */
  sharing: { rate: 1, burst: 60, message: "Too many changes in a short time: try again in a minute" },
  /** POST /api/scenes */
  create: { rate: 1, burst: 60, message: "You made many scenes in a short time: try again in a minute" },
  /** POST /api/scenes, per day (imports count against the account's scenes, not this) */
  createDay: { rate: 500 / DAY, burst: 500, message: "You can make at most 500 new scenes a day: try again tomorrow" },
  /** GET /api/account/export: a zip of every scene */
  export: { rate: 10 / HOUR, burst: 10, message: "You downloaded your scenes many times in the last hour: try again later" },
  /** DELETE /api/account (a wrong confirmation counts too) */
  deleteAccount: { rate: 5 / HOUR, burst: 5, message: "Too many tries: try again in an hour" },
  /** POST /api/agents/revoke-key, per client address (no account needed) */
  revokeKey: { rate: 30 / HOUR, burst: 30, message: "Too many tries: try again later" },
} as const;

export type LimitKind = keyof typeof LIMITS;

/** the most accounts kept at once (the oldest bucket goes first; a forgotten one starts full) */
const MAX_KEYS = 20_000;

export class AccountLimits {
  private readonly buckets = new Map<string, TokenBucket>();

  constructor(private readonly now: () => number = Date.now) {}

  /** true: allowed (a token taken) */
  take(kind: LimitKind, userId: string) {
    const key = `${kind}:${userId}`;
    let bucket = this.buckets.get(key);
    if (!bucket) {
      bucket = new TokenBucket(LIMITS[kind].rate, LIMITS[kind].burst, this.now);
      this.buckets.set(key, bucket);
      if (this.buckets.size > MAX_KEYS) {
        this.buckets.delete(this.buckets.keys().next().value!);
      }
    }
    return bucket.take();
  }

  /** a 429 when the account did this too often (each kind given is checked, the first refusal answers) */
  check(kind: LimitKind, userId: string, ...more: LimitKind[]) {
    for (const each of [kind, ...more]) {
      if (!this.take(each, userId)) {
        throw new HttpError(429, LIMITS[each].message, { limit: each });
      }
    }
  }
}

/** the server's limits */
export const accountLimits = new AccountLimits();
