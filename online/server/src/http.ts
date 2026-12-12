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

/** path segments that are credentials: an agent's upload token (/mcp/upload/<token>), a pairing key (/mcp/<key>, /live/<key>) */
const CREDENTIAL_SEGMENT = /\/(mcp\/upload|mcp|live)\/(?!upload(?:[/\s?#"']|$))[^/\s?#"']+/g;

/** a text for a log (a path, an error's stack) with the credentials in its paths blanked */
export const redactCredentials = (text: string) => text.replaceAll(CREDENTIAL_SEGMENT, "/$1/[redacted]");

/** a request that went away before it was served (nobody reads the answer) */
const gone = () => new HttpError(499, "The request was cancelled");

/**
 * At most `size` runs of some heavy work at once (whole scenes read or saved:
 * tens of MB each), and together at most `budget` bytes of it (each run says
 * its weight: a request's declared body, a scene's size; one run alone may
 * be heavier). Up to `queue` more wait their turn, in order, holding nothing
 * (a save's body is read only once it is admitted); any more are refused
 * (503, busy: try again). A waiting run whose `signal` aborts (its request
 * went away) leaves the queue and is never run.
 */
export class Gate {
  private running = 0;
  private bytes = 0;
  private readonly waiting: Array<{ weight: number; go: () => void }> = [];

  constructor(
    private readonly size: number,
    private readonly queue: number,
    private readonly budget = Number.POSITIVE_INFINITY,
  ) {}

  private fits(weight: number) {
    return this.running === 0 || (this.running < this.size && this.bytes + weight <= this.budget);
  }

  private take(weight: number) {
    this.running++;
    this.bytes += weight;
  }

  /** the waiting runs that fit now are taken, in order */
  private admitWaiting() {
    while (this.waiting.length && this.fits(this.waiting[0].weight)) {
      const next = this.waiting.shift()!;
      this.take(next.weight);
      next.go();
    }
  }

  /** wait in the queue until a run that ended takes this one's place for it (or `signal` aborts: out of the queue, refused) */
  private wait(weight: number, signal: AbortSignal | undefined) {
    return new Promise<void>((resolve, reject) => {
      const leave = () => {
        const at = this.waiting.indexOf(entry);
        if (at >= 0) {
          this.waiting.splice(at, 1);
          this.admitWaiting(); // the ones behind it may fit now
          reject(gone());
        }
      };
      const entry = {
        weight,
        go: () => {
          signal?.removeEventListener("abort", leave);
          resolve();
        },
      };
      this.waiting.push(entry);
      signal?.addEventListener("abort", leave, { once: true });
    });
  }

  async run<T>(work: () => Promise<T>, weight = 0, signal?: AbortSignal): Promise<T> {
    if (signal?.aborted) {
      throw gone();
    }
    if (!this.waiting.length && this.fits(weight)) {
      this.take(weight);
    } else if (this.waiting.length < this.queue) {
      await this.wait(weight, signal);
    } else {
      throw new HttpError(503, "Kurviq is busy right now: try again in a moment", { busy: true });
    }
    try {
      return await work();
    } finally {
      this.running--;
      this.bytes -= weight;
      this.admitWaiting();
    }
  }
}

/** an AbortSignal that aborts when the request goes away (its connection closed before it was read to the end) */
export const signalOf = (req: IncomingMessage) => {
  const controller = new AbortController();
  if (req.destroyed) {
    controller.abort();
  } else {
    req.once("close", () => controller.abort());
  }
  return controller.signal;
};

/**
 * Work per key one at a time, in the order asked (a later call waits for the
 * one before, whatever its outcome): e.g. a scene's role refreshes, its
 * public snapshot writes.
 */
export const oneAtATime = () => {
  const last = new Map<string, Promise<unknown>>();
  return <T>(key: string, work: () => Promise<T>): Promise<T> => {
    const run = (last.get(key) ?? Promise.resolve()).catch(() => null).then(work);
    last.set(key, run);
    return run.finally(() => {
      if (last.get(key) === run) {
        last.delete(key);
      }
    });
  };
};

export const json = (res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) => {
  const text = JSON.stringify(body);
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...headers });
  res.end(text);
};

const tooLarge = (limit: number) => new HttpError(413, `Too large (at most ${Math.round(limit / 1_000_000)} MB)`);

/**
 * A request's body, at most `limit` bytes. A request that went away (before
 * or while it is read) is refused (499); with `deadlineMs`, a body that hasn't
 * arrived by then is refused (408) and the rest of it is thrown away unread.
 */
export const readBody = (req: IncomingMessage, limit: number, { deadlineMs }: { deadlineMs?: number } = {}): Promise<Buffer> =>
  new Promise((resolve, reject) => {
    if (req.destroyed || req.readableAborted) {
      reject(gone());
      return;
    }
    const declared = Number(req.headers["content-length"] ?? 0);
    if (declared > limit) {
      reject(tooLarge(limit));
      req.resume();
      return;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = () => {
      clearTimeout(timer);
      req.off("data", onData).off("end", onEnd).off("error", onError).off("close", onClose);
    };
    const onData = (chunk: Buffer) => {
      size += chunk.length;
      if (size > limit) {
        finish();
        reject(tooLarge(limit));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    };
    const onEnd = () => {
      finish();
      resolve(Buffer.concat(chunks));
    };
    const onError = (error: Error) => {
      finish();
      reject(error);
    };
    const onClose = () => {
      finish();
      reject(gone()); // ended before its body did (after "end" the promise has settled already)
    };
    if (deadlineMs !== undefined) {
      timer = setTimeout(() => {
        finish();
        reject(new HttpError(408, "The request's content didn't arrive in time: try again"));
        req.resume(); // the rest is thrown away unread
      }, deadlineMs);
    }
    req.on("data", onData).on("end", onEnd).on("error", onError).on("close", onClose);
  });

export const readJson = async <T = any>(req: IncomingMessage, limit = 1_000_000, options: { deadlineMs?: number } = {}): Promise<T> => {
  const body = await readBody(req, limit, options);
  try {
    return JSON.parse(body.toString("utf8") || "{}") as T;
  } catch {
    throw new HttpError(400, "The request body is not JSON");
  }
};
