// The statistics' HyperLogLog, shared by the Cloudflare Worker (it hashes IP
// and user agent at the edge, online/worker/stats.ts) and the server (which
// keeps the registers, ./stats.ts). Web Crypto only, so both can use it.
//
// A value is hashed with HMAC-SHA256 under the day's random key; only the
// register it touches (index) and its rank are kept, never the value or its
// hash. Periods: "visitors|<day>" and "scenes_day|<day>" (2^12 registers,
// about 1.6 % error), "scenes_hour|<hour>" (2^10, about 3.3 %).

/** register bits per estimate kind */
export const HLL_BITS: Record<string, number> = { visitors: 12, scenes_day: 12, scenes_hour: 10 };

/** a register touched: its index and the rank written there (at least) */
export type HllPosition = { idx: number; rank: number };

export const hourOf = (time: number) => new Date(time).toISOString().slice(0, 13);
export const dayOf = (time: number) => new Date(time).toISOString().slice(0, 10);

/** register index and rank of a 64-bit hash (the first 8 bytes) for 2^p registers */
export const hllPosition = (hash: Uint8Array, p: number) => {
  const view = new DataView(hash.buffer, hash.byteOffset, 8);
  const hi = view.getUint32(0);
  const lo = view.getUint32(4);
  const index = hi >>> (32 - p);
  const restHi = (hi << p) >>> 0;
  let rank;
  if (restHi !== 0) {
    rank = Math.clz32(restHi) + 1;
  } else {
    rank = 32 - p + (lo !== 0 ? Math.clz32(lo) + 1 : 33);
  }
  return { index, rank };
};

/** the HLL estimate of the registers (with linear counting for small numbers) */
export const hllEstimate = (registers: Uint8Array) => {
  const m = registers.length;
  let sum = 0;
  let zeros = 0;
  for (const rank of registers) {
    sum += 2 ** -rank;
    if (rank === 0) {
      zeros++;
    }
  }
  const alpha = 0.7213 / (1 + 1.079 / m);
  const raw = (alpha * m * m) / sum;
  return Math.round(raw <= 2.5 * m && zeros > 0 ? m * Math.log(m / zeros) : raw);
};

/** the estimate of sparse registers (index -> rank) of an estimate kind */
export const estimateOf = (kind: string, ranks: Iterable<HllPosition>) => {
  const registers = new Uint8Array(2 ** HLL_BITS[kind]);
  for (const { idx, rank } of ranks) {
    if (idx >= 0 && idx < registers.length) {
      registers[idx] = Math.max(registers[idx], rank);
    }
  }
  return hllEstimate(registers);
};

/** when an estimate's period "<kind>|<day or hour>" ends */
export const periodEnd = (period: string) => {
  const at = period.split("|")[1] ?? "";
  return at.length === 10 ? Date.parse(`${at}T00:00:00Z`) + 86_400_000 : Date.parse(`${at}:00:00Z`) + 3_600_000;
};

const keyCache = new Map<string, Promise<CryptoKey>>();

/** the day's key (raw bytes) as an HMAC key */
const hmacKey = (raw: Uint8Array) => {
  const id = Array.from(raw, (byte) => byte.toString(16).padStart(2, "0")).join("");
  let key = keyCache.get(id);
  if (!key) {
    if (keyCache.size > 8) {
      keyCache.clear();
    }
    key = crypto.subtle.importKey("raw", raw as unknown as ArrayBuffer, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    keyCache.set(id, key);
  }
  return key;
};

/** where a value lands in an estimate kind's registers, hashed with the day's key */
export const positionOf = async (dayKey: Uint8Array, kind: string, value: string): Promise<HllPosition> => {
  const hash = new Uint8Array(await crypto.subtle.sign("HMAC", await hmacKey(dayKey), new TextEncoder().encode(value)));
  const { index, rank } = hllPosition(hash, HLL_BITS[kind]);
  return { idx: index, rank };
};

/** the values hashed (the same strings as the Worker's Stats object used) */
export const visitorValue = (ip: string, ua: string) => `visitor\n${ip}\n${ua}`;
export const sceneHourValue = (hour: string, sceneId: string) => `scene\n${hour}\n${sceneId}`;
export const sceneDayValue = (sceneId: string) => `scene\n${sceneId}`;

/** the positions of an active scene: this hour's and this day's estimate */
export const scenePositions = async (dayKey: Uint8Array, hour: string, sceneId: string) => ({
  h: await positionOf(dayKey, "scenes_hour", sceneHourValue(hour, sceneId)),
  d: await positionOf(dayKey, "scenes_day", sceneDayValue(sceneId)),
});

/** a position as it may arrive from the Worker: within the kind's registers, a rank 1..64 */
export const validPosition = (value: unknown, kind: string): HllPosition | null => {
  const pos = value as { idx?: unknown; rank?: unknown } | null;
  const size = 2 ** HLL_BITS[kind];
  if (!pos || !Number.isInteger(pos.idx) || !Number.isInteger(pos.rank)) {
    return null;
  }
  const idx = pos.idx as number;
  const rank = pos.rank as number;
  return idx >= 0 && idx < size && rank >= 1 && rank <= 64 ? { idx, rank } : null;
};
