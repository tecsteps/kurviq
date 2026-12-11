// The account in Kurviq cloud (phase 7): "Download all my scenes", "Delete
// my account" (Settings, ./settingsUI.tsx) and the launch: the banner that
// offers a Drive user the move into Kurviq cloud, with their agreement to the
// new privacy terms, the import and the backup pre-selected (./launchUI.tsx).
// The server's side: online/server/src/account.ts.
//
// Addresses (RESTful: reload, Back and links work):
//   ?dialog=settings&view=export          what the download holds, and the download
//   ?dialog=settings&view=delete-account  the deletion, confirmed by typing the email
//   ?dialog=settings&view=sign-out-everywhere  ends every sign-in of the account, after a confirmation
//   ?dialog=cloud-move                    the move into Kurviq cloud (from the banner)

/** the version of the privacy terms the banner asks to agree to (the privacy page's date) */
export const CLOUD_TERMS_VERSION = "2026-12-11";

/** the server's answer to GET /api/account */
export type AccountInfo = {
  email: string;
  name: string | null;
  usage: { scenes: number; imageBytes: number };
  limits: { scenes: number; imageBytes: number; sceneImageBytes: number; imageFileBytes: number; sceneElements: number; sceneBytes: number };
  consent: { at: string; version: string } | null;
};

export const EXPORT_URL = "/api/account/export";

/** an answer's error, with what the server said */
export class AccountError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

/** the account's API, as the tab's space's account (null: no header, e.g. the Drive space) */
export const accountApi = (account: () => string | null, fetchImpl: typeof fetch = (...args) => fetch(...args)) => {
  const call = async <T>(method: string, path: string, body?: unknown): Promise<T> => {
    const owner = account();
    const headers: Record<string, string> = owner ? { "X-Kurviq-Account": owner } : {};
    if (body !== undefined) {
      headers["Content-Type"] = "application/json";
    }
    const res = await fetchImpl(path, { method, credentials: "same-origin", headers, body: body === undefined ? undefined : JSON.stringify(body) });
    const answer = ((await res.json().catch(() => ({}))) ?? {}) as Record<string, unknown>;
    if (!res.ok) {
      throw new AccountError(typeof answer.error === "string" ? answer.error : `Kurviq's server answered ${res.status}`, res.status);
    }
    return answer as T;
  };
  return {
    info: () => call<AccountInfo>("GET", "/api/account"),
    /** agree to the cloud's privacy terms */
    consent: (version = CLOUD_TERMS_VERSION) => call<{ consent: { at: string; version: string } }>("PUT", "/api/account/consent", { version }),
    /** delete the account now; `email`: what the person typed */
    remove: (email: string) => call<{ deleted: boolean; scenes: number }>("DELETE", "/api/account", { email }),
  };
};

/** bytes as people read them (binary units like the limits: 1 GB = 1024 MB; 1 decimal below 10) */
export const sizeText = (bytes: number) => {
  const units = ["bytes", "KB", "MB", "GB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  if (unit === 0) {
    return `${value} bytes`;
  }
  return `${value < 10 ? Math.round(value * 10) / 10 : Math.round(value)} ${units[unit]}`;
};

/** "14 of 2,000 scenes · 12 MB of 1 GB of images" */
export const usageText = (info: Pick<AccountInfo, "usage" | "limits">) =>
  `${info.usage.scenes.toLocaleString("en")} of ${info.limits.scenes.toLocaleString("en")} scenes · ${sizeText(info.usage.imageBytes)} of ${sizeText(info.limits.imageBytes)} of images`;

/** a limit nearly reached (90 %) or reached: what to tell (null: nothing) */
export const usageWarning = (info: Pick<AccountInfo, "usage" | "limits">) => {
  const scenes = info.usage.scenes / info.limits.scenes;
  const images = info.usage.imageBytes / info.limits.imageBytes;
  if (scenes >= 1 || images >= 1) {
    return scenes >= 1 ? "You have as many scenes as an account can keep: delete some (and empty the trash) to make new ones." : "Your images use all the space an account has: remove images or scenes to add new ones.";
  }
  if (scenes >= 0.9 || images >= 0.9) {
    return "You are close to what an account can keep.";
  }
  return null;
};

/** the typed confirmation is the account's address (case and spaces don't count) */
export const confirmsEmail = (typed: string, email: string | null | undefined) => !!email && typed.trim().toLowerCase() === email.trim().toLowerCase();

// -----------------------------------------------------------------------------
// the addresses
// -----------------------------------------------------------------------------

export type SettingsView = "main" | "export" | "delete-account" | "sign-out-everywhere";

const SETTINGS_VIEWS: ReadonlySet<string> = new Set<SettingsView>(["export", "delete-account", "sign-out-everywhere"]);

/** the Settings view the address shows (null: Settings closed) */
export const settingsViewOf = (search: string): SettingsView | null => {
  const params = new URLSearchParams(search);
  if (params.get("dialog") !== "settings") {
    return null;
  }
  const view = params.get("view");
  return view && SETTINGS_VIEWS.has(view) ? (view as SettingsView) : "main";
};

/** the address's query with `dialog` (and its `view`) set, or both removed (null) */
export const searchWithDialog = (search: string, dialog: string | null, view: string | null = null) => {
  const params = new URLSearchParams(search);
  params.delete("dialog");
  params.delete("view");
  if (dialog) {
    params.set("dialog", dialog);
    if (view) {
      params.set("view", view);
    }
  }
  const query = params.toString();
  return query ? `?${query}` : "";
};

export const CLOUD_MOVE_DIALOG = "cloud-move";

export const cloudMoveOpenIn = (search: string) => new URLSearchParams(search).get("dialog") === CLOUD_MOVE_DIALOG;

// -----------------------------------------------------------------------------
// the launch banner
// -----------------------------------------------------------------------------

/** how long "Not now" hides the banner in this browser */
export const LATER_MS = 7 * 24 * 3_600_000;

export type BannerFacts = {
  /** the account signed in (null: signed out) */
  email: string | null;
  /** the server offers Kurviq cloud to this account (flag on, or owner and an owner) and it hasn't agreed yet */
  offered: boolean;
  /** this tab is in the account's own Drive space (not a shared scene or folder, not the cloud) */
  ownDriveSpace: boolean;
  /** "Not now" was clicked at (ms), for this account in this browser (null: never) */
  laterAt: number | null;
  now: number;
};

/** whether the banner shows: only where the move can happen, and never with the flag off (the server doesn't offer then) */
export const bannerShows = ({ email, offered, ownDriveSpace, laterAt, now }: BannerFacts) => !!email && offered && ownDriveSpace && (laterAt === null || now - laterAt >= LATER_MS);

/** the banner's words */
export const bannerText = (count: number | null) => {
  const lead = "Kurviq now keeps scenes in its own cloud, with live collaboration.";
  if (count === null || count === 0) {
    return lead;
  }
  const scenes = count === 1 ? "scene" : `${count} scenes`;
  return `${lead} Import your ${scenes} from Google Drive.`;
};

/** what the move does next, kept across the reload into the cloud space (per account, 30 minutes) */
export type LaunchPlan = { account: string; importScenes: boolean; at: number };

export const LAUNCH_KEY = "kurviq-launch-plan";
const PLAN_MS = 30 * 60_000;

/** the plan for `account`, if one was made in the last 30 minutes */
export const planFor = (raw: string | null, account: string | null, now: number): LaunchPlan | null => {
  if (!raw || !account) {
    return null;
  }
  try {
    const plan = JSON.parse(raw) as Partial<LaunchPlan>;
    const fresh = typeof plan.at === "number" && now - plan.at >= 0 && now - plan.at < PLAN_MS;
    return fresh && typeof plan.account === "string" && plan.account.toLowerCase() === account.toLowerCase() ? { account: plan.account, importScenes: plan.importScenes === true, at: plan.at! } : null;
  } catch {
    return null;
  }
};

export const laterKey = (email: string) => `kurviq-launch-later:${email.trim().toLowerCase()}`;
