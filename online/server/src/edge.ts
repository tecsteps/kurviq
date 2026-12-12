// Who is asking: the Cloudflare Worker in front of this server checks the
// user's Kurviq session (its sealed cookie, the account's "sign out
// everywhere"), then tells us who it is, signed with the secret only it and
// we have (EDGE_SECRET). Nothing else is trusted: a request without a valid
// signature is refused, whoever sent it. The same signing code runs in the
// Worker (online/worker/cloud.ts), so it uses Web Crypto only.

/**
 * The signed-in person as the Worker vouches for them.
 * - verified: Google verified the address (the ID token's email_verified); invitations bind only then
 * - signedInAt: when this sign-in happened (ms; the session's start, either mode): one older than the account's last
 *   "sign out everywhere" or its deletion is refused (./store.ts userOf, the rooms' access check)
 * - sid: the session's id (SERVER_STATE on: the hex SHA-256 of its token, never the token, ./sessions.ts sidOf): the
 *   sockets opened with it close when that session ends (signed out on that device, run out)
 * - kind "server": a server tab (its own cookie __Host-kqs, ./serverTabSessions.ts): only the routes of
 *   ./serverTabRoutes.ts, only the account's own scenes, every write the agent's
 */
export type EdgeUser = { sub: string; email: string; name: string | null; avatar: string | null; verified?: boolean; signedInAt?: number; sid?: string; kind?: "server" };

export type EdgeIdentity = {
  /** null: signed out (public reads only) */
  user: EdgeUser | null;
  ip: string;
};

export const EDGE_HEADERS = { user: "x-kurviq-user", ts: "x-kurviq-ts", ip: "x-kurviq-ip", sig: "x-kurviq-sig" } as const;

/** how old a signature may be (clock skew plus slow requests) */
export const EDGE_MAX_AGE_MS = 120_000;

const encoder = new TextEncoder();

const hex = (bytes: ArrayBuffer) => [...new Uint8Array(bytes)].map((byte) => byte.toString(16).padStart(2, "0")).join("");

const keyCache = new Map<string, Promise<CryptoKey>>();
const keyOf = (secret: string) => {
  let key = keyCache.get(secret);
  if (!key) {
    key = crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
    keyCache.set(secret, key);
  }
  return key;
};

const signed = (ts: string, method: string, path: string, user: string, ip: string) => `kurviq-edge-v1\n${ts}\n${method.toUpperCase()}\n${path}\n${user}\n${ip}`;

const toBase64Url = (text: string) => {
  let binary = "";
  for (const byte of encoder.encode(text)) {
    binary += String.fromCodePoint(byte);
  }
  // "=" appears in base64 only as the padding at the end
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
};

const fromBase64Url = (value: string) => {
  const binary = atob(value.replaceAll("-", "+").replaceAll("_", "/"));
  return new TextDecoder().decode(Uint8Array.from(binary, (char) => char.codePointAt(0) ?? 0));
};

export const encodeUser = (user: EdgeUser | null) => (user ? toBase64Url(JSON.stringify(user)) : "");

const decodeUser = (value: string): EdgeUser | null => {
  if (!value) {
    return null;
  }
  const raw = JSON.parse(fromBase64Url(value));
  if (!raw || typeof raw.sub !== "string" || !/^[\w.-]{1,128}$/.test(raw.sub) || typeof raw.email !== "string" || raw.email.length > 320) {
    throw new Error("bad user");
  }
  return {
    sub: raw.sub,
    email: raw.email,
    name: typeof raw.name === "string" ? raw.name.slice(0, 200) : null,
    avatar: typeof raw.avatar === "string" && raw.avatar.startsWith("https://") ? raw.avatar.slice(0, 500) : null,
    verified: raw.verified === true,
    ...(Number.isSafeInteger(raw.signedInAt) ? { signedInAt: raw.signedInAt } : {}),
    ...(typeof raw.sid === "string" && /^[0-9a-f]{64}$/.test(raw.sid) ? { sid: raw.sid } : {}),
    ...(raw.kind === "server" ? { kind: "server" as const } : {}),
  };
};

/** the headers the Worker adds to a request it forwards (path: pathname + search) */
export const signEdge = async (secret: string, { method, path, user, ip, now = Date.now() }: { method: string; path: string; user: EdgeUser | null; ip: string; now?: number }) => {
  const ts = String(now);
  const encoded = encodeUser(user);
  const sig = hex(await crypto.subtle.sign("HMAC", await keyOf(secret), encoder.encode(signed(ts, method, path, encoded, ip))));
  return { [EDGE_HEADERS.user]: encoded, [EDGE_HEADERS.ts]: ts, [EDGE_HEADERS.ip]: ip, [EDGE_HEADERS.sig]: sig };
};

const fromHex = (value: string) => {
  if (!/^[0-9a-f]{64}$/.test(value)) {
    return null;
  }
  const bytes = new Uint8Array(32);
  for (let i = 0; i < 32; i++) {
    bytes[i] = Number.parseInt(value.slice(i * 2, i * 2 + 2), 16);
  }
  return bytes;
};

/** the identity a request carries, or null when it isn't signed by the Worker (or too old) */
export const verifyEdge = async (
  secret: string,
  { method, path, header, now = Date.now() }: { method: string; path: string; header: (name: string) => string | undefined; now?: number },
): Promise<EdgeIdentity | null> => {
  const ts = header(EDGE_HEADERS.ts) ?? "";
  const user = header(EDGE_HEADERS.user) ?? "";
  const ip = header(EDGE_HEADERS.ip) ?? "";
  const sig = fromHex(header(EDGE_HEADERS.sig) ?? "");
  const at = Number(ts);
  if (!sig || !Number.isFinite(at) || Math.abs(now - at) > EDGE_MAX_AGE_MS || ip.length > 64) {
    return null;
  }
  const ok = await crypto.subtle.verify("HMAC", await keyOf(secret), sig, encoder.encode(signed(ts, method, path, user, ip)));
  if (!ok) {
    return null;
  }
  try {
    return { user: decodeUser(user), ip };
  } catch {
    return null;
  }
};

// ---- the server's way into R2: requests to the Worker's /internal/blob/<bucket>/<key>
// (the Worker holds the R2 bindings, the server no R2 credentials). Signed with
// the same secret but its own prefix, over the method, the key and the
// SHA-256 of the body, so a signature fits exactly one request.

export const BLOB_HEADERS = { ts: "x-kurviq-blob-ts", sha: "x-kurviq-blob-sha256", sig: "x-kurviq-blob-sig" } as const;

const blobSigned = (ts: string, method: string, path: string, sha: string) => `kurviq-blob-v1\n${ts}\n${method.toUpperCase()}\n${path}\n${sha}`;

export const sha256Of = async (body: Uint8Array | null) => hex(await crypto.subtle.digest("SHA-256", (body ?? new Uint8Array()) as unknown as ArrayBuffer));

export const signBlob = async (secret: string, { method, path, body, now = Date.now() }: { method: string; path: string; body: Uint8Array | null; now?: number }) => {
  const ts = String(now);
  const sha = await sha256Of(body);
  const sig = hex(await crypto.subtle.sign("HMAC", await keyOf(secret), encoder.encode(blobSigned(ts, method, path, sha))));
  return { [BLOB_HEADERS.ts]: ts, [BLOB_HEADERS.sha]: sha, [BLOB_HEADERS.sig]: sig };
};

/** true when the request was signed by the server; the body's hash is checked by the caller against BLOB_HEADERS.sha */
export const verifyBlob = async (secret: string, { method, path, header, now = Date.now() }: { method: string; path: string; header: (name: string) => string | null | undefined; now?: number }) => {
  const ts = header(BLOB_HEADERS.ts) ?? "";
  const sha = header(BLOB_HEADERS.sha) ?? "";
  const sig = fromHex(header(BLOB_HEADERS.sig) ?? "");
  const at = Number(ts);
  if (!sig || !/^[0-9a-f]{64}$/.test(sha) || !Number.isFinite(at) || Math.abs(now - at) > EDGE_MAX_AGE_MS) {
    return false;
  }
  return crypto.subtle.verify("HMAC", await keyOf(secret), sig as unknown as ArrayBuffer, encoder.encode(blobSigned(ts, method, path, sha)));
};
