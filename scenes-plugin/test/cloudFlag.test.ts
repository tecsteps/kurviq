// Whether a browser knows cloud scenes are on for an account (src/online/cloud.ts).
import { beforeEach, describe, expect, it } from "vitest";

const data = new Map<string, string>();
(globalThis as any).localStorage = {
  getItem: (key: string) => data.get(key) ?? null,
  setItem: (key: string, value: string) => data.set(key, value),
  removeItem: (key: string) => data.delete(key),
};

const { checkCloud, cloudKnownFor, rememberCloud } = await import("../src/online/cloud");

const answering = (status: number, body: unknown) => (async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch;

describe("cloud flag", () => {
  beforeEach(() => data.clear());

  it("remembers per account and tells when the answer changed", () => {
    expect(cloudKnownFor("A@example.com")).toBe(false);
    expect(rememberCloud("A@example.com", true)).toBe(true);
    expect(rememberCloud("a@example.com", true)).toBe(false);
    expect(cloudKnownFor("a@example.com")).toBe(true);
    expect(cloudKnownFor("b@example.com")).toBe(false);
    expect(rememberCloud("a@example.com", false)).toBe(true);
    expect(cloudKnownFor("a@example.com")).toBe(false);
  });

  it("reads the server's answer, null when it can't be told", async () => {
    expect(await checkCloud(answering(200, { signedIn: true, enabled: true, user: { email: "a@example.com" } }))).toEqual({ email: "a@example.com", enabled: true, consented: false });
    expect(await checkCloud(answering(200, { signedIn: true, enabled: true, consented: true, user: { email: "a@example.com" } }))).toEqual({ email: "a@example.com", enabled: true, consented: true });
    expect(await checkCloud(answering(200, { signedIn: true, enabled: false, user: { email: "a@example.com" } }))).toEqual({ email: "a@example.com", enabled: false, consented: false });
    expect(await checkCloud(answering(200, { signedIn: false, enabled: false }))).toBeNull();
    expect(await checkCloud(answering(502, { error: "down" }))).toBeNull();
    expect(await checkCloud((async () => Promise.reject(new TypeError("offline"))) as unknown as typeof fetch)).toBeNull();
  });
});
