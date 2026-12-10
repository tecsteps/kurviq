// "Back up my cloud scenes to Google Drive" (phase 5): the setting's API on
// Kurviq's server (online/server/src/driveBackupApi.ts), what its state means
// for the user, and the Settings view's address (?dialog=settings). The view
// is ./settingsUI.tsx. Turning the backup on hands the user's Google sign-in
// to the server through the Worker (online/worker/driveBackup.ts): the tab
// never sees a refresh token.

/** why the backup stopped or waits (online/server/src/driveBackupRules.ts) */
export type BackupProblem = "revoked" | "noAccess" | "quota" | "unreachable" | "busy" | "server" | "other";

/** a scene whose file Google Drive refused: waiting for its next try, or parked until it changes */
export type StuckScene = { id: string; name: string; kind: BackupProblem; message: string; retryAt: string | null; parked: boolean };

export type BackupStatus = {
  /** the server can keep a Google sign-in for the backup (DRIVE_TOKEN_KEY set) */
  available: boolean;
  backup: "off" | "on";
  since: string | null;
  /** the folder "Kurviq backup" in Google Drive (once made) */
  folderUrl: string | null;
  /** the user's scenes (not in the trash) and how many of them their file in Drive holds as they are now */
  scenes: { total: number; done: number } | null;
  lastAt: string | null;
  error: { kind: BackupProblem; message: string; at: string | null; retryAt: string | null } | null;
  /** scenes whose file Drive refused (the others are backed up as usual); missing from older servers */
  stuck?: StuckScene[];
};

/** the kinds that stop the backup until it is turned on again (else Kurviq tries again by itself) */
export const stopsBackup = (kind: BackupProblem) => kind === "revoked" || kind === "noAccess";

/** what a problem means, in the user's words */
export const problemText = (kind: BackupProblem) => {
  switch (kind) {
    case "revoked":
      return "Google no longer lets Kurviq into your Drive (its access was removed, or you signed out everywhere). Turn the backup on again.";
    case "noAccess":
      return "Kurviq may not write to your Google Drive. Allow Google Drive, then turn the backup on again.";
    case "quota":
      return "Your Google Drive is full. Free up space there; Kurviq tries again by itself.";
    case "unreachable":
      return "Google Drive can't be reached right now. Kurviq tries again by itself.";
    case "busy":
      return "Google Drive asked Kurviq to slow down. Kurviq tries again by itself.";
    case "server":
      return "Kurviq's server can't use your Google sign-in right now (a problem on our side). It tries again by itself; nothing is lost.";
    default:
      return "Backing up to Google Drive failed. Kurviq tries again by itself.";
  }
};

/** one line on how far the backup is ("12 of 14 scenes backed up") */
export const progressText = (status: BackupStatus) => {
  if (status.backup !== "on" || !status.scenes) {
    return "";
  }
  const { total, done } = status.scenes;
  if (total === 0) {
    return "You have no cloud scenes yet.";
  }
  if (done >= total) {
    return total === 1 ? "Your scene is backed up." : `All ${total} scenes are backed up.`;
  }
  return `${done} of ${total} scenes backed up; the rest follow within a few minutes.`;
};

/** the short notice in the scene list (null: nothing to say) */
export const listNotice = (status: BackupStatus | null) => (status?.backup === "on" && (status.error || status.stuck?.length) ? "Backup to Google Drive: a problem" : null);

/** one line on the scenes Drive refused (empty: none) */
export const stuckText = (stuck: StuckScene[] | undefined) => {
  const count = stuck?.length ?? 0;
  if (count === 0) {
    return "";
  }
  const parked = stuck!.filter((scene) => scene.parked).length;
  const which = count === 1 ? "One scene" : `${count} scenes`;
  const tail = parked === 0 ? "Kurviq tries again by itself." : "Kurviq tries again when they change, or now with “Try again now”.";
  return `${which} couldn't be backed up (Google Drive refused the file). ${tail}`;
};

type Answer = { ok: boolean; status: number; body: Record<string, unknown> };

/** an answer's error as an Error (with what the server said) */
export class BackupError extends Error {
  constructor(
    message: string,
    readonly needsDrive: boolean,
    readonly needsSignIn: boolean,
  ) {
    super(message);
  }
}

const errorOf = ({ status, body }: Answer) =>
  new BackupError(typeof body.error === "string" ? body.error : `Kurviq's server answered ${status}`, body.needsDrive === true, body.needsSignIn === true || body.notConnected === true);

/** the setting's API, as the tab's space's account */
export const backupApi = (account: () => string | null, fetchImpl: typeof fetch = (...args) => fetch(...args)) => {
  const call = async (method: "GET" | "PUT" | "DELETE"): Promise<BackupStatus> => {
    const owner = account();
    const res = await fetchImpl("/api/drive/backup", { method, credentials: "same-origin", headers: owner ? { "X-Kurviq-Account": owner } : {} });
    const answer: Answer = { ok: res.ok, status: res.status, body: ((await res.json().catch(() => ({}))) ?? {}) as Record<string, unknown> };
    if (!answer.ok) {
      throw errorOf(answer);
    }
    return answer.body as unknown as BackupStatus;
  };
  return {
    status: () => call("GET"),
    /** on (again, after a problem): the server gets the Google sign-in of this browser */
    turnOn: () => call("PUT"),
    /** off: Kurviq forgets the sign-in; the files in Drive stay */
    turnOff: () => call("DELETE"),
  };
};

// -----------------------------------------------------------------------------
// the Settings view's address: ?dialog=settings
// -----------------------------------------------------------------------------

export const settingsOpenIn = (search: string) => new URLSearchParams(search).get("dialog") === "settings";

/** the address's query with the Settings view open or closed (other dialogs closed) */
export const searchWithSettings = (search: string, open: boolean) => {
  const params = new URLSearchParams(search);
  params.delete("dialog");
  params.delete("view");
  if (open) {
    params.set("dialog", "settings");
  }
  const query = params.toString();
  return query ? `?${query}` : "";
};
