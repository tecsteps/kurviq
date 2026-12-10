// Per-account limits on writes that could be used to spam or to probe
// (phase 4 security review): adding people, changing a scene's sharing,
// making scenes. One token bucket per account and kind, in this process
// (Kurviq's server is one process); refused with 429.

import { HttpError } from "./http";
import { TokenBucket } from "./live";

/** per kind: tokens a second and the burst */
export const LIMITS = {
  /** POST /api/scenes/<id>/members */
  addMember: { rate: 1, burst: 60 },
  /** PATCH /api/scenes/<id>/sharing */
  sharing: { rate: 1, burst: 60 },
  /** POST /api/scenes */
  create: { rate: 1, burst: 60 },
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

  /** a 429 when the account did this too often */
  check(kind: LimitKind, userId: string) {
    if (!this.take(kind, userId)) {
      throw new HttpError(429, "Too many changes in a short time: try again in a minute");
    }
  }
}

/** the server's limits */
export const accountLimits = new AccountLimits();
