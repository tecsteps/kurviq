// Small HTTP helpers for node:http: JSON answers, bodies read with a limit,
// errors with a status.

import type { IncomingMessage, ServerResponse } from "node:http";

export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly extra: Record<string, unknown> = {},
  ) {
    super(message);
  }
}

/** a value for a log line: control characters (line breaks: forged log lines) replaced, at most `max` characters */
export const logSafe = (value: unknown, max = 2_000) => String(value).replaceAll(/\p{Cc}/gu, " ").slice(0, max);

export const json = (res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) => {
  const text = JSON.stringify(body);
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...headers });
  res.end(text);
};

export const readBody = (req: IncomingMessage, limit: number): Promise<Buffer> =>
  new Promise((resolve, reject) => {
    const declared = Number(req.headers["content-length"] ?? 0);
    if (declared > limit) {
      reject(new HttpError(413, `Too large (at most ${Math.round(limit / 1_000_000)} MB)`));
      req.resume();
      return;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > limit) {
        reject(new HttpError(413, `Too large (at most ${Math.round(limit / 1_000_000)} MB)`));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });

export const readJson = async <T = any>(req: IncomingMessage, limit = 1_000_000): Promise<T> => {
  const body = await readBody(req, limit);
  try {
    return JSON.parse(body.toString("utf8") || "{}") as T;
  } catch {
    throw new HttpError(400, "The request body is not JSON");
  }
};
