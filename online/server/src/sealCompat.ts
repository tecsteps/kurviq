// Values sealed by the Cloudflare Worker (online/worker/auth.ts seal/unseal):
// AES-GCM under COOKIE_KEY with the purpose as additional data,
// "<iv>.<ciphertext>" in base64url. The server reads and writes the same
// format with the same key, so what the Worker sealed before phase 6 (sign-in
// cookies, the local install's sessions, agents' OAuth clients and tokens)
// stays valid, and what the server seals stays valid if the Worker takes its
// routes back (SERVER_STATE off, the way back for 30 days).

const encoder = new TextEncoder();

export type SealKeys = { current: string; previous?: string | null };

const keyCache = new Map<string, Promise<CryptoKey>>();

const aesKey = (raw64: string) => {
  let key = keyCache.get(raw64);
  if (!key) {
    const raw = Buffer.from(raw64, "base64");
    if (raw.length !== 32) {
      throw new Error("[config] COOKIE_KEY must be base64 of 32 bytes");
    }
    key = crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]);
    keyCache.set(raw64, key);
  }
  return key;
};

export const b64url = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64url");

export const seal = async (keys: SealKeys, value: unknown, purpose: string) => {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const data = encoder.encode(JSON.stringify(value));
  const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: encoder.encode(purpose) }, await aesKey(keys.current), data));
  return `${b64url(iv)}.${b64url(sealed)}`;
};

const unsealWith = async <T>(raw64: string, text: string, purpose: string): Promise<T | null> => {
  try {
    const [iv, sealed] = text.split(".").map((part) => new Uint8Array(Buffer.from(part, "base64url")));
    if (!iv?.length || !sealed?.length) {
      return null;
    }
    const data = await crypto.subtle.decrypt({ name: "AES-GCM", iv, additionalData: encoder.encode(purpose) }, await aesKey(raw64), sealed);
    return JSON.parse(new TextDecoder().decode(data)) as T;
  } catch {
    return null;
  }
};

/** the value sealed with the current key (or the previous one); null: not ours, or tampered with */
export const unseal = async <T>(keys: SealKeys, text: string | null | undefined, purpose: string): Promise<T | null> => {
  if (!text || text.length > 16_384) {
    return null;
  }
  const current = await unsealWith<T>(keys.current, text, purpose);
  if (current !== null || !keys.previous) {
    return current;
  }
  return unsealWith<T>(keys.previous, text, purpose);
};

/** SHA-256 of a text as bytes */
export const sha256 = async (text: string) => new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(text)));

export const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString("hex");
