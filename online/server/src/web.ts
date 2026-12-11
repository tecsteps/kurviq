// node:http ↔ the Fetch API's Request / Response. The routes that came from
// the Cloudflare Worker in phase 6 (sign-in, agents, feedback, short links)
// are written against Request / Response like they were there; this is the
// bridge. The request's address is Kurviq's public one (PUBLIC_ORIGIN): the
// Worker forwards kurviq.com's requests, so redirects, cookies and OAuth
// metadata name kurviq.com, never the tunnel's hostname.

import { Readable } from "node:stream";

import type { IncomingMessage, ServerResponse } from "node:http";

/** headers that describe the hop, not the request (Node's fetch refuses some of them) */
const HOP = new Set(["connection", "keep-alive", "transfer-encoding", "upgrade", "host", "content-length", "expect", "proxy-connection", "te", "trailer"]);

/**
 * The request as a Fetch Request at `origin`. `ip`: the client's address the
 * Worker signed (./edge.ts), set as CF-Connecting-IP like Cloudflare does.
 */
export const toRequest = (req: IncomingMessage, origin: string, ip: string): Request => {
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) {
    if (value === undefined || HOP.has(name)) {
      continue;
    }
    for (const item of Array.isArray(value) ? value : [value]) {
      headers.append(name, item);
    }
  }
  headers.set("cf-connecting-ip", ip);
  const method = req.method ?? "GET";
  const bodyless = method === "GET" || method === "HEAD";
  return new Request(new URL(req.url ?? "/", origin), {
    method,
    headers,
    body: bodyless ? undefined : (Readable.toWeb(req) as unknown as ReadableStream<Uint8Array>),
    // a streamed request body (Node's fetch needs it said)
    ...(bodyless ? {} : { duplex: "half" }),
  } as RequestInit);
};

/** a Fetch Response written to node's response (every Set-Cookie kept) */
export const sendResponse = async (res: ServerResponse, response: Response) => {
  const headers: Record<string, string | string[]> = {};
  response.headers.forEach((value, name) => {
    if (name !== "set-cookie") {
      headers[name] = value;
    }
  });
  const cookies = response.headers.getSetCookie();
  if (cookies.length) {
    headers["set-cookie"] = cookies;
  }
  res.writeHead(response.status, headers);
  if (!response.body) {
    res.end();
    return;
  }
  const reader = response.body.getReader();
  for (;;) {
    const { done, value } = await reader.read(); // NOSONAR S9382: a stream is read in order
    if (done) {
      break;
    }
    res.write(value);
  }
  res.end();
};

/** at most `limit` bytes of a body as text; null when it is bigger (nothing beyond the limit is read) */
export const readLimitedText = async (body: ReadableStream<Uint8Array> | null, limit: number): Promise<string | null> => {
  if (!body) {
    return "";
  }
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read(); // NOSONAR S9382: a stream is read in order
    if (done) {
      break;
    }
    size += value.length;
    if (size > limit) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
};

/** a JSON answer as a Fetch Response */
export const jsonResponse = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...headers } });

/** the value of one cookie of a request */
export const readCookie = (request: Request, name: string) => {
  for (const part of (request.headers.get("Cookie") || "").split(";")) {
    const index = part.indexOf("=");
    if (index > 0 && part.slice(0, index).trim() === name) {
      return part.slice(index + 1).trim();
    }
  }
  return undefined;
};
