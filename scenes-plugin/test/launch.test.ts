// The launch and the account in the app (src/online/account.ts, src/online/cloud.ts):
// when the banner shows, what it says, the move's plan across the reload,
// the Settings addresses, usage and limits in words, the account API.
import { beforeEach, describe, expect, it } from "vitest";

const data = new Map<string, string>();
(globalThis as any).localStorage = {
  getItem: (key: string) => data.get(key) ?? null,
  setItem: (key: string, value: string) => data.set(key, value),
  removeItem: (key: string) => data.delete(key),
};

const { accountApi, AccountError, bannerShows, bannerText, cloudMoveOpenIn, confirmsEmail, LATER_MS, planFor, searchWithDialog, settingsViewOf, sizeText, usageText, usageWarning } = await import("../src/online/account");
const { cloudDecision, cloudOffer } = await import("../src/online/cloud");

const facts = { email: "ann@example.com", offered: true, ownDriveSpace: true, laterAt: null, now: 1_000_000_000 };
const limits = { scenes: 2_000, imageBytes: 1024 ** 3, sceneImageBytes: 50 * 1024 ** 2, imageFileBytes: 5 * 1024 ** 2, sceneElements: 20_000, sceneBytes: 25_000_000 };

describe("the launch banner", () => {
  beforeEach(() => data.clear());

  it("shows for a signed-in account offered the cloud, in its own Drive space, unless put off for a week", () => {
    expect(bannerShows(facts)).toBe(true);
    expect(bannerShows({ ...facts, offered: false })).toBe(false); // flag off, not an owner, or agreed already
    expect(bannerShows({ ...facts, email: null })).toBe(false);
    expect(bannerShows({ ...facts, ownDriveSpace: false })).toBe(false); // the cloud space, a shared scene or folder
    expect(bannerShows({ ...facts, laterAt: facts.now - 1_000 })).toBe(false);
    expect(bannerShows({ ...facts, laterAt: facts.now - LATER_MS })).toBe(true);
  });

  it("moves into the cloud only once agreed; offers the move until then; never when the server doesn't offer it", () => {
    expect(cloudDecision({ email: "a@x.test", enabled: true, consented: false })).toEqual({ cloud: false, offer: true });
    expect(cloudDecision({ email: "a@x.test", enabled: true, consented: true })).toEqual({ cloud: true, offer: false });
    expect(cloudDecision({ email: "a@x.test", enabled: false, consented: true })).toEqual({ cloud: false, offer: false });
    expect(cloudDecision({ email: "a@x.test", enabled: false, consented: false })).toEqual({ cloud: false, offer: false });
  });

  it("keeps the offer per tab and tells listeners when it changes", () => {
    let calls = 0;
    const stop = cloudOffer.subscribe(() => calls++);
    cloudOffer.set("Ann@Example.com");
    cloudOffer.set("ann@example.com");
    expect(cloudOffer.get()).toBe("ann@example.com");
    cloudOffer.set(null);
    expect(calls).toBe(2);
    stop();
  });

  it("says how many scenes there are to import", () => {
    expect(bannerText(12)).toBe("Kurviq now keeps scenes in its own cloud, with live collaboration. Import your 12 scenes from Google Drive.");
    expect(bannerText(1)).toMatch(/Import your scene from Google Drive\.$/);
    expect(bannerText(0)).toBe("Kurviq now keeps scenes in its own cloud, with live collaboration.");
    expect(bannerText(null)).toBe("Kurviq now keeps scenes in its own cloud, with live collaboration.");
  });

  it("carries the move's plan across the reload, for the same account and 30 minutes only", () => {
    const now = 5_000_000;
    const raw = JSON.stringify({ account: "Ann@example.com", importScenes: true, at: now - 60_000 });
    expect(planFor(raw, "ann@example.com", now)).toEqual({ account: "Ann@example.com", importScenes: true, at: now - 60_000 });
    expect(planFor(raw, "bob@example.com", now)).toBeNull();
    expect(planFor(raw, "ann@example.com", now + 30 * 60_000)).toBeNull();
    expect(planFor("not json", "ann@example.com", now)).toBeNull();
    expect(planFor(null, "ann@example.com", now)).toBeNull();
    expect(planFor(JSON.stringify({ account: "ann@example.com", at: now }), "ann@example.com", now)!.importScenes).toBe(false);
  });
});

describe("the addresses", () => {
  it("gives Settings, its account views and the move their own URLs", () => {
    expect(settingsViewOf("?dialog=settings")).toBe("main");
    expect(settingsViewOf("?dialog=settings&view=export")).toBe("export");
    expect(settingsViewOf("?dialog=settings&view=delete-account")).toBe("delete-account");
    expect(settingsViewOf("?dialog=settings&view=sign-out-everywhere")).toBe("sign-out-everywhere");
    expect(settingsViewOf("?dialog=settings&view=nonsense")).toBe("main");
    expect(settingsViewOf("?dialog=import")).toBeNull();
    expect(searchWithDialog("?x=1&dialog=import&view=report", "settings", "export")).toBe("?x=1&dialog=settings&view=export");
    expect(searchWithDialog("?dialog=settings&view=export", null)).toBe("");
    expect(searchWithDialog("", "cloud-move")).toBe("?dialog=cloud-move");
    expect(cloudMoveOpenIn("?dialog=cloud-move")).toBe(true);
    expect(cloudMoveOpenIn("?dialog=settings")).toBe(false);
  });
});

describe("usage and limits in words", () => {
  it("writes sizes and usage", () => {
    expect(sizeText(0)).toBe("0 bytes");
    expect(sizeText(1_536)).toBe("1.5 KB");
    expect(sizeText(12_400_000)).toBe("12 MB");
    expect(sizeText(1024 ** 3)).toBe("1 GB");
    expect(sizeText(5 * 1024 ** 2)).toBe("5 MB");
    expect(usageText({ usage: { scenes: 14, imageBytes: 12_400_000 }, limits })).toBe("14 of 2,000 scenes · 12 MB of 1 GB of images");
  });

  it("warns near and at a limit", () => {
    expect(usageWarning({ usage: { scenes: 10, imageBytes: 0 }, limits })).toBeNull();
    expect(usageWarning({ usage: { scenes: 1_900, imageBytes: 0 }, limits })).toMatch(/close/);
    expect(usageWarning({ usage: { scenes: 2_000, imageBytes: 0 }, limits })).toMatch(/as many scenes/);
    expect(usageWarning({ usage: { scenes: 1, imageBytes: 1024 ** 3 }, limits })).toMatch(/images use all the space/);
  });

  it("confirms a deletion only with the account's own address", () => {
    expect(confirmsEmail(" ANN@example.com", "ann@example.com")).toBe(true);
    expect(confirmsEmail("ann@example.org", "ann@example.com")).toBe(false);
    expect(confirmsEmail("", null)).toBe(false);
  });
});

describe("the account API", () => {
  it("sends the space's account, JSON bodies, and turns refusals into errors with the server's words", async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const fake = (async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      if (init.method === "DELETE") {
        return new Response(JSON.stringify({ error: "Type your account's email address to confirm" }), { status: 400 });
      }
      return new Response(JSON.stringify({ consent: { at: "2026-12-11T10:00:00Z", version: "2026-12-11" } }), { status: 200 });
    }) as unknown as typeof fetch;
    const api = accountApi(() => "ann@example.com", fake);
    expect((await api.consent()).consent.version).toBe("2026-12-11");
    expect(calls[0].url).toBe("/api/account/consent");
    expect(calls[0].init.method).toBe("PUT");
    expect((calls[0].init.headers as Record<string, string>)["X-Kurviq-Account"]).toBe("ann@example.com");
    expect(JSON.parse(calls[0].init.body as string)).toEqual({ version: "2026-12-11" });
    const refused = await api.remove("wrong@example.com").catch((error) => error);
    expect(refused).toBeInstanceOf(AccountError);
    expect(refused.status).toBe(400);
    expect(refused.message).toBe("Type your account's email address to confirm");
  });
});
