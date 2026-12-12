// The database backup cut into parts (online/server/src/backup.ts uploadParts)
// and the server's blob requests through the Worker (online/server/src/r2.ts):
// a write the Worker answers 404 (no bucket bound) is a failure, never a
// stored object.
import { createHash } from "node:crypto";

import { afterEach, describe, expect, it, vi } from "vitest";

import { uploadParts } from "../../online/server/src/backup";
import { blobRequest, edgeBlobs } from "../../online/server/src/r2";

const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

/** the stream as chunks of the given sizes (bytes counting up), noting how many were read */
const chunked = (sizes: number[]) => {
  const read = { chunks: 0 };
  let next = 0;
  const chunks = sizes.map((size) => Uint8Array.from({ length: size }, () => next++ % 251));
  async function* stream() {
    for (const chunk of chunks) {
      read.chunks++;
      yield chunk;
    }
  }
  return { stream: stream(), read, whole: Buffer.concat(chunks) };
};

describe("uploadParts", () => {
  it("cuts the stream into parts of exactly partBytes, in order, each stored before more is read", async () => {
    const { stream, read, whole } = chunked([3, 7, 1, 12, 2]);
    const stored: { key: string; body: Uint8Array; readSoFar: number }[] = [];
    const result = await uploadParts(stream, "db/2026/12/10/0705", async (key, body) => {
      stored.push({ key, body: Uint8Array.from(body), readSoFar: read.chunks });
    }, 8);
    expect(stored.map((part) => part.key)).toEqual(["db/2026/12/10/0705/000.age", "db/2026/12/10/0705/001.age", "db/2026/12/10/0705/002.age", "db/2026/12/10/0705/003.age"]);
    expect(stored.map((part) => part.body.length)).toEqual([8, 8, 8, 1]);
    expect(Buffer.concat(stored.map((part) => part.body)).equals(whole)).toBe(true);
    // the first part went out once 8 bytes were there (after the second chunk), not at the end
    expect(stored[0].readSoFar).toBe(2);
    expect(result.bytes).toBe(25);
    expect(result.sha256).toBe(sha(whole));
    expect(result.parts.map((part) => part.sha256)).toEqual(stored.map((part) => sha(part.body)));
  });

  it("stores no part for an empty stream and stops at a failed part", async () => {
    expect((await uploadParts(chunked([]).stream, "db/x", async () => {}, 8)).parts).toEqual([]);
    const { stream, read } = chunked([8, 8, 8]);
    await expect(uploadParts(stream, "db/x", async () => Promise.reject(new Error("413")), 8)).rejects.toThrow("413");
    expect(read.chunks).toBe(1);
  });
});

describe("blobRequest", () => {
  afterEach(() => vi.unstubAllGlobals());

  const answering = (status: number, headers: Record<string, string> = {}) =>
    vi.stubGlobal("fetch", vi.fn(async () => new Response(status === 404 ? "Not found" : "ok", { status, headers })));

  it("fails a write the Worker answers 404 (backups and images must have landed)", async () => {
    answering(404, { "X-Kurviq-Blob": "absent" });
    await expect(blobRequest("https://kurviq.test", "secret", "backups", "PUT", "db/2026/12/10/0705/000.age", new Uint8Array([1]))).rejects.toThrow("404");
    await expect(edgeBlobs("https://kurviq.test", "secret").put("f/" + "a".repeat(64), new Uint8Array([1]), "image/png")).rejects.toThrow("404");
  });

  it("takes the bucket's own 404 (marked by the Worker) as 'not there' for reads", async () => {
    answering(404, { "X-Kurviq-Blob": "absent" });
    const blobs = edgeBlobs("https://kurviq.test", "secret");
    expect(await blobs.get("f/" + "a".repeat(64))).toBeNull();
    expect(await blobs.has("f/" + "a".repeat(64))).toBe(false);
  });

  it("never takes an unmarked 404 or a 503 (route or bucket binding missing) for 'not there' or 'removed' (found in review)", async () => {
    const blobs = edgeBlobs("https://kurviq.test", "secret");
    for (const status of [404, 503]) {
      answering(status);
      await expect(blobs.remove("f/" + "a".repeat(64))).rejects.toThrow(String(status));
      await expect(blobs.get("f/" + "a".repeat(64))).rejects.toThrow(String(status));
      await expect(blobs.has("f/" + "a".repeat(64))).rejects.toThrow(String(status));
    }
    answering(404, { "X-Kurviq-Blob": "absent" });
    await expect(blobs.remove("f/" + "a".repeat(64))).rejects.toThrow("404"); // the Worker answers 200 to every delete
  });

  it("stores on 200", async () => {
    answering(200);
    await expect(edgeBlobs("https://kurviq.test", "secret").put("f/" + "a".repeat(64), new Uint8Array([1]), "image/png")).resolves.toBeUndefined();
  });
});
