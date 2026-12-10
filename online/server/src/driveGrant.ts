// How the server gets a user's Google refresh token for the Drive backup
// before it has its own sign-in (phase 6): when the user turns the backup on
// (PUT /api/drive/backup), the Worker takes the refresh token from the user's
// sealed session cookie and hands it over in one header of that one request
// through the signed proxy (online/worker/cloud.ts). The browser never sees
// it. The header is encrypted (AES-GCM, a key derived from EDGE_SECRET) and
// bound to the signed user's Google id and to the moment it was made, so it
// can't be read on the way, moved to another account's request, or replayed
// after two minutes. The server then seals the token with its own key
// (DRIVE_TOKEN_KEY, ./driveToken.ts) and keeps only that. Web Crypto only:
// the same code runs in the Worker.

export const GRANT_HEADER = "x-kurviq-drive-grant";

/** how old a grant may be when the server opens it */
export const GRANT_MAX_AGE_MS = 120_000;

const PURPOSE = "kurviq-drive-grant-v1";
const encoder = new TextEncoder();

const keyCache = new Map<string, Promise<CryptoKey>>();

/** the AES key for grants, derived from the edge secret (HKDF-SHA-256), never the secret itself */
const grantKey = (secret: string) => {
  let key = keyCache.get(secret);
  if (!key) {
    key = crypto.subtle
      .importKey("raw", encoder.encode(secret), "HKDF", false, ["deriveKey"])
      .then((base) =>
        crypto.subtle.deriveKey({ name: "HKDF", hash: "SHA-256", salt: encoder.encode(PURPOSE), info: encoder.encode("aes-gcm") }, base, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]),
      );
    keyCache.set(secret, key);
  }
  return key;
};

const toB64 = (bytes: Uint8Array) => {
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCodePoint(byte);
  }
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
};

const fromB64 = (value: string) => Uint8Array.from(atob(value.replaceAll("-", "+").replaceAll("_", "/")), (char) => char.codePointAt(0) ?? 0);

const additional = (sub: string, ts: string) => encoder.encode(`${PURPOSE}\n${sub}\n${ts}`);

/** the header value: `<ts>.<iv>.<ciphertext>` (base64url) */
export const sealGrant = async (secret: string, { sub, refreshToken, now = Date.now() }: { sub: string; refreshToken: string; now?: number }) => {
  const ts = String(now);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const data = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: additional(sub, ts) }, await grantKey(secret), encoder.encode(refreshToken)));
  return `${ts}.${toB64(iv)}.${toB64(data)}`;
};

/** the refresh token in a grant made for this user in the last two minutes; null otherwise */
export const openGrant = async (secret: string, { sub, value, now = Date.now() }: { sub: string; value: string | null | undefined; now?: number }): Promise<string | null> => {
  const text = value ?? "";
  const parts = text.split(".");
  if (text.length > 8_192 || parts.length !== 3 || !/^\d{1,15}$/.test(parts[0])) {
    return null;
  }
  const [ts, iv, data] = parts;
  if (Math.abs(now - Number(ts)) > GRANT_MAX_AGE_MS) {
    return null;
  }
  try {
    const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: fromB64(iv), additionalData: additional(sub, ts) }, await grantKey(secret), fromB64(data));
    const token = new TextDecoder().decode(plain);
    return token.length > 0 && token.length <= 4_096 ? token : null;
  } catch {
    return null; // not ours, another user's, or tampered with
  }
};
