// Google refresh tokens at rest (the Drive backup): sealed with AES-256-GCM
// under DRIVE_TOKEN_KEY (base64 of 32 random bytes, only in the server's
// .env) before they reach Postgres, so a database dump alone doesn't reveal
// them. The account's id is the additional data: a sealed token copied into
// another account's row doesn't open. DRIVE_TOKEN_KEY_PREVIOUS (optional)
// still opens what the key before a rotation sealed (docs/server/RUNBOOK.md).

import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

const VERSION = "v1";
const PURPOSE = "kurviq-drive-token-v1";

export type TokenKeys = { current: Buffer; previous: Buffer | null };

/** the keys from their base64 settings; throws when the current one isn't 32 bytes */
export const tokenKeysOf = (current: string, previous?: string | null): TokenKeys => {
  const decode = (value: string, name: string) => {
    const key = Buffer.from(value, "base64");
    if (key.length !== 32) {
      throw new Error(`[config] ${name} must be base64 of 32 bytes`);
    }
    return key;
  };
  return { current: decode(current, "DRIVE_TOKEN_KEY"), previous: previous ? decode(previous, "DRIVE_TOKEN_KEY_PREVIOUS") : null };
};

const aad = (userId: string) => Buffer.from(`${PURPOSE}\n${userId}`, "utf8");

/** `v1.<iv>.<ciphertext><tag>` (base64url) */
export const sealToken = (keys: TokenKeys, userId: string, token: string) => {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", keys.current, iv);
  cipher.setAAD(aad(userId));
  const data = Buffer.concat([cipher.update(token, "utf8"), cipher.final(), cipher.getAuthTag()]);
  return `${VERSION}.${iv.toString("base64url")}.${data.toString("base64url")}`;
};

const openWith = (key: Buffer, userId: string, iv: Buffer, data: Buffer) => {
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAAD(aad(userId));
    decipher.setAuthTag(data.subarray(data.length - 16));
    return Buffer.concat([decipher.update(data.subarray(0, data.length - 16)), decipher.final()]).toString("utf8");
  } catch {
    return null;
  }
};

/** the token and whether it opened only with the previous key (then it is to be sealed again); null: doesn't open */
export const openTokenWith = (keys: TokenKeys, userId: string, sealed: string | null | undefined): { token: string; previous: boolean } | null => {
  const [version, ivText, dataText] = (sealed ?? "").split(".");
  if (version !== VERSION || !ivText || !dataText) {
    return null;
  }
  const iv = Buffer.from(ivText, "base64url");
  const data = Buffer.from(dataText, "base64url");
  if (iv.length !== 12 || data.length <= 16) {
    return null;
  }
  const current = openWith(keys.current, userId, iv, data);
  if (current !== null) {
    return { token: current, previous: false };
  }
  const previous = keys.previous ? openWith(keys.previous, userId, iv, data) : null;
  return previous === null ? null : { token: previous, previous: true };
};

/** the token, or null (another account's, another key's, or tampered with) */
export const openToken = (keys: TokenKeys, userId: string, sealed: string | null | undefined): string | null => openTokenWith(keys, userId, sealed)?.token ?? null;
