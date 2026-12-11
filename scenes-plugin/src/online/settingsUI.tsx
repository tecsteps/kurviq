// Settings (Kurviq cloud spaces): "Back up my cloud scenes to Google Drive",
// the account's data: what it stores against its limits, "Download all
// my scenes" and "Delete my account" (./account.ts), and "Sign out
// everywhere" (every browser, the local install and every agent).
// Its address: ?dialog=settings (&view=export, &view=delete-account,
// &view=sign-out-everywhere), so
// reload, Back and links work. The scene
// list shows "Settings…" and, when the backup has a problem, a notice.
// The state comes from the server when the view opens and when the tab comes
// back into view (no polling). The rules and the API: ./driveBackup.ts.

import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";

import { scenesController } from "../controller";
import { useDialogFocus } from "../dialogFocus";
import { clearSpaceData, currentSpace } from "../storage";
import { isCloudSpace, OWN_SPACE_KEY, spaceAccountOf } from "../spaces";

import { accountApi, confirmsEmail, EXPORT_URL, searchWithDialog, settingsViewOf, usageText, usageWarning } from "./account";
import { rememberCloud } from "./cloud";
import { authPost, connectGoogle, connection, disconnectGoogle } from "./drive";
import { BackupError, backupApi, listNotice, problemText, progressText, stopsBackup, stuckText } from "./driveBackup";

import type { AccountInfo, SettingsView } from "./account";

import type { ReactNode } from "react";

import type { BackupStatus } from "./driveBackup";

const api = backupApi(() => spaceAccountOf(currentSpace));
const account = accountApi(() => spaceAccountOf(currentSpace));

const VIEW_EVENT = "kurviq-settings-view";

const subscribeView = (listener: () => void) => {
  window.addEventListener("popstate", listener);
  window.addEventListener(VIEW_EVENT, listener);
  return () => {
    window.removeEventListener("popstate", listener);
    window.removeEventListener(VIEW_EVENT, listener);
  };
};

const currentView = () => settingsViewOf(window.location.search);

/** open Settings (one of its views) or close it: a new history entry, so Back goes to where one was */
export const showSettings = (open: boolean, view: SettingsView = "main") => {
  const search = searchWithDialog(window.location.search, open ? "settings" : null, open && view !== "main" ? view : null);
  if (search !== window.location.search) {
    window.history.pushState(window.history.state, "", `${window.location.pathname}${search}${window.location.hash}`);
    window.dispatchEvent(new Event(VIEW_EVENT));
  }
};

/** Settings are offered in Kurviq cloud spaces */
export const settingsAvailable = () => isCloudSpace(currentSpace);

const close = () => showSettings(false);

const when = (iso: string | null) => (iso ? new Date(iso).toLocaleString() : "");

/** the backup's state from the server, again when the tab is shown */
const useBackupStatus = () => {
  const [status, setStatus] = useState<BackupStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const reload = useCallback(() => {
    api.status().then(
      (next) => {
        setStatus(next);
        setError(null);
      },
      (error_: Error) => setError(error_.message),
    );
  }, []);
  useEffect(() => {
    reload();
    const onShow = () => document.visibilityState === "visible" && reload();
    document.addEventListener("visibilitychange", onShow);
    window.addEventListener("focus", reload);
    return () => {
      document.removeEventListener("visibilitychange", onShow);
      window.removeEventListener("focus", reload);
    };
  }, [reload]);
  return { status, setStatus, error, setError, reload };
};

export const SettingsDialogHost = () => {
  const view = useSyncExternalStore(subscribeView, currentView);
  if (!view || !settingsAvailable()) {
    return null;
  }
  return <SettingsDialog view={view} />;
};

const TITLES: Record<SettingsView, string> = {
  main: "Settings",
  export: "Download all my scenes",
  "delete-account": "Delete my account",
  "sign-out-everywhere": "Sign out everywhere",
};

const SettingsDialog = ({ view }: { view: SettingsView }) => {
  const dialog = useRef<HTMLDialogElement>(null);
  useDialogFocus(dialog, close);
  return (
    <div className="kq-overlay" onPointerDown={(event) => event.target === event.currentTarget && close()}>
      <dialog open className="kq-dialog kq-settings" aria-modal="true" aria-labelledby="kq-settings-title" ref={dialog} data-settings-view={view}>
        <div className="kq-dialog__head">
          <h2 id="kq-settings-title">{TITLES[view]}</h2>
          <button type="button" className="kq-close" aria-label="Close" onClick={close}>
            ×
          </button>
        </div>
        {view === "main" && (
          <>
            <BackupSection />
            <DataSection />
            <SignInSection />
            <div className="scenes-row">
              <button type="button" className="scenes-btn scenes-btn--primary" onClick={close}>
                Done
              </button>
            </div>
          </>
        )}
        {view === "export" && <ExportView />}
        {view === "delete-account" && <DeleteAccountView />}
        {view === "sign-out-everywhere" && <SignOutEverywhereView />}
      </dialog>
    </div>
  );
};

// -----------------------------------------------------------------------------
// the account's data: usage, download, delete
// -----------------------------------------------------------------------------

const useAccountInfo = () => {
  const [info, setInfo] = useState<AccountInfo | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    account.info().then(
      (next) => live && setInfo(next),
      (error_: Error) => live && setError(error_.message),
    );
    return () => {
      live = false;
    };
  }, []);
  return { info, error };
};

const DataSection = () => {
  const { info, error } = useAccountInfo();
  const warning = info ? usageWarning(info) : null;
  return (
    <section className="kq-settings__section" aria-labelledby="kq-data-title" data-account-section>
      <h3 id="kq-data-title">Your data</h3>
      {info && (
        <p className="kq-settings__info" data-usage>
          {usageText(info)}
        </p>
      )}
      {warning && (
        <p className="kq-settings__error" role="alert">
          {warning}
        </p>
      )}
      {error && <p className="kq-settings__error">{error}</p>}
      <div className="scenes-row">
        <button type="button" className="scenes-btn" onClick={() => showSettings(true, "export")}>
          Download all my scenes…
        </button>
        <button type="button" className="scenes-btn kq-settings__danger" onClick={() => showSettings(true, "delete-account")}>
          Delete my account…
        </button>
      </div>
    </section>
  );
};

const BackToSettings = ({ disabled = false }: { disabled?: boolean }) => (
  <button type="button" className="scenes-btn" disabled={disabled} onClick={() => showSettings(true)}>
    Back to Settings
  </button>
);

const ExportView = () => (
  <>
    <p>
      One zip file with every scene you own in Kurviq cloud as a <code>.excalidraw</code> file, with its images and comments, so it opens in Kurviq and in
      Excalidraw. Scenes in your trash are in the folder <code>trash</code>. <code>account.json</code> lists your account, who you shared each scene with, the scenes
      shared with you, and your Drive backup and imports.
    </p>
    <p className="kq-muted">Scenes others shared with you are theirs and not in the file. Scenes kept only in this browser are not either: they stay here.</p>
    <div className="scenes-row">
      <a className="scenes-btn scenes-btn--primary" href={EXPORT_URL} download data-export-download>
        Download all my scenes
      </a>
      <BackToSettings />
    </div>
  </>
);

/** after the deletion: this browser forgets the account's cloud scenes and signs out everywhere */
const leaveDeletedAccount = async (email: string) => {
  await scenesController.leaveForReload().catch(() => {});
  await clearSpaceData(currentSpace).catch(() => {});
  rememberCloud(email, false);
  try {
    localStorage.removeItem(OWN_SPACE_KEY);
  } catch {}
  // every session (other browsers, the local install, agents) ends too
  await authPost("/auth/logout-all").catch(() => {});
  window.location.replace("/");
};

const DeleteAccountView = () => {
  const conn = useSyncExternalStore(connection.subscribe, connection.getState);
  const email = conn.user?.email ?? spaceAccountOf(currentSpace);
  const [typed, setTyped] = useState("");
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const confirmed = confirmsEmail(typed, email);
  const remove = () => {
    setBusy(true);
    setError(null);
    account.remove(typed).then(
      () => {
        setDone(true);
        leaveDeletedAccount(email ?? "").catch(() => {});
      },
      (error_: Error) => {
        setError(error_.message);
        setBusy(false);
      },
    );
  };
  if (done) {
    return (
      <output className="kq-settings__info" data-account-deleted>
        Your account was deleted. Signing you out…
      </output>
    );
  }
  return (
    <>
      <p>This deletes your Kurviq account and everything it keeps in Kurviq cloud, at once and for good:</p>
      <ul className="kq-settings__list">
        <li>every scene you own, the trash included, with its images (gone from storage within a day), comments and history: the people you shared them with lose them too;</li>
        <li>your access to scenes others shared with you;</li>
        <li>your Drive backup setting and Kurviq’s access for it.</li>
      </ul>
      <p>
        <strong>Your Google Drive is not touched:</strong> your files there, the scenes you imported and the folder “Kurviq backup”, stay as they are. Comments you wrote in
        other people’s scenes stay there. Kurviq’s encrypted backups still hold your data until they expire, within 15 days.
      </p>
      <p>
        <button type="button" className="kq-settings__link" onClick={() => showSettings(true, "export")}>
          Download all your scenes first
        </button>{" "}
        if you want to keep them.
      </p>
      <label className="kq-settings__field">
        <span>Type your email address ({email}) to confirm</span>
        <input type="email" autoComplete="off" value={typed} disabled={busy} onChange={(event) => setTyped(event.target.value)} data-delete-confirm />
      </label>
      {error && (
        <p className="kq-settings__error" role="alert">
          {error}
        </p>
      )}
      <div className="scenes-row">
        <button type="button" className="scenes-btn kq-settings__danger" disabled={!confirmed || busy} onClick={remove} data-delete-account>
          {busy ? "Deleting…" : "Delete my account"}
        </button>
        <BackToSettings disabled={busy} />
      </div>
    </>
  );
};

// -----------------------------------------------------------------------------
// sign out everywhere
// -----------------------------------------------------------------------------

const SignInSection = () => (
  <section className="kq-settings__section" aria-labelledby="kq-signin-title" data-signin-section>
    <h3 id="kq-signin-title">Sign-in</h3>
    <p className="kq-muted">Lost a device, or signed in somewhere you shouldn’t stay signed in? End every sign-in of your account at once.</p>
    <div className="scenes-row">
      <button type="button" className="scenes-btn kq-settings__danger" onClick={() => showSettings(true, "sign-out-everywhere")} data-sign-out-everywhere>
        Sign out everywhere…
      </button>
    </div>
  </section>
);

/** POST /auth/logout-all's answer: ok, or what to do when Google couldn't be told */
type EverywhereAnswer = { ok?: boolean; message?: string; removeAccess?: string };

const SignOutEverywhereView = () => {
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState<EverywhereAnswer | null>(null);
  const [error, setError] = useState<string | null>(null);
  const signOut = () => {
    setBusy(true);
    setError(null);
    authPost("/auth/logout-all").then(
      (answer: EverywhereAnswer) => setDone(answer),
      (error_: Error) => {
        setError(error_.message);
        setBusy(false);
      },
    );
  };
  // this browser is signed out too: once the answer was read (Done, or the dialog closed), its tabs forget the sign-in and
  // this one goes to the signed-out scenes (the cloud scenes stay in this browser and come back with the next sign-in)
  useEffect(() => {
    if (!done) {
      return;
    }
    return () => {
      disconnectGoogle().catch(() => {});
    };
  }, [done]);
  if (done) {
    return (
      <>
        <output className="kq-settings__info" data-signed-out-everywhere>
          You are signed out everywhere: in every browser, the local install and every agent. Sign in again where you want to keep working.
        </output>
        {done.ok === false && done.message && (
          <p className="kq-settings__error" role="alert">
            {done.message}
            {done.removeAccess && (
              <a href={done.removeAccess} target="_blank" rel="noopener noreferrer">
                Open your Google account’s permissions
              </a>
            )}
          </p>
        )}
        <div className="scenes-row">
          <button type="button" className="scenes-btn scenes-btn--primary" onClick={close}>
            Done
          </button>
        </div>
      </>
    );
  }
  return (
    <>
      <p>This ends every sign-in of your account at once:</p>
      <ul className="kq-settings__list">
        <li>in every browser and on every device, this one included;</li>
        <li>in the local install;</li>
        <li>for every agent you allowed to use Kurviq (they have to be allowed again).</li>
      </ul>
      <p className="kq-muted">Your scenes are not touched. Kurviq’s access to your Google account is revoked too; sign in again where you want to keep working.</p>
      {error && (
        <p className="kq-settings__error" role="alert">
          {error}
        </p>
      )}
      <div className="scenes-row">
        <button type="button" className="scenes-btn kq-settings__danger" disabled={busy} onClick={signOut} data-confirm-sign-out-everywhere>
          {busy ? "Signing out…" : "Sign out everywhere"}
        </button>
        <BackToSettings disabled={busy} />
      </div>
    </>
  );
};

/** what went wrong with the last change of the setting, and what helps */
type Refusal = { message: string; needsDrive: boolean; needsSignIn: boolean };

const BackupSection = () => {
  const { status, setStatus, error, setError } = useBackupStatus();
  const conn = useSyncExternalStore(connection.subscribe, connection.getState);
  const [busy, setBusy] = useState(false);
  const [refusal, setRefusal] = useState<Refusal | null>(null);

  const change = (on: boolean) => {
    setBusy(true);
    setRefusal(null);
    (on ? api.turnOn() : api.turnOff())
      .then(setStatus, (error_: Error) => {
        if (error_ instanceof BackupError) {
          setRefusal({ message: error_.message, needsDrive: error_.needsDrive, needsSignIn: error_.needsSignIn });
        } else {
          setError(error_.message);
        }
      })
      .finally(() => setBusy(false));
  };

  const on = status?.backup === "on";
  return (
    <section className="kq-settings__section" aria-labelledby="kq-backup-title" data-backup={status?.backup ?? "loading"}>
      <h3 id="kq-backup-title">Google Drive backup</h3>
      <label className="kq-settings__switch">
        <input type="checkbox" role="switch" checked={on} disabled={!status || busy || (!on && !status.available)} onChange={(event) => change(event.target.checked)} />
        <span>Back up my cloud scenes to Google Drive</span>
      </label>
      <p className="kq-muted">
        Kurviq writes each cloud scene you own as a .excalidraw file (with its comments and images) into the folder “Kurviq backup” in your Google Drive, a few minutes after
        you change it. Renaming or deleting a scene renames the file or moves it to Drive’s bin. Drive is never read back: changes made there are overwritten. Turning
        the backup off keeps the files.
      </p>
      {status && !status.available && <p className="kq-settings__info">The backup is not available on this Kurviq server yet.</p>}
      {error && <p className="kq-settings__error">{error}</p>}
      {refusal && <RefusalNote refusal={refusal} drive={conn.drive} />}
      {status && on && <BackupState status={status} onRetry={() => change(true)} busy={busy} />}
    </section>
  );
};

const RefusalNote = ({ refusal, drive }: { refusal: Refusal; drive: boolean }) => (
  <div className="kq-settings__error" role="alert">
    <p>{refusal.message}</p>
    {(refusal.needsDrive || refusal.needsSignIn || !drive) && (
      <div className="scenes-row">
        <button type="button" className="scenes-btn" onClick={() => connectGoogle({ consent: true })}>
          {refusal.needsDrive ? "Allow Google Drive" : "Sign in again"}
        </button>
      </div>
    )}
  </div>
);

/** the backup's problem: what it means, when Kurviq tries again, and the button that helps */
const ProblemNote = ({ problem, onRetry, busy }: { problem: NonNullable<BackupStatus["error"]>; onRetry: () => void; busy: boolean }) => {
  const stops = stopsBackup(problem.kind);
  const label = stops ? "Turn the backup on again" : "Try again now";
  return (
    <div className="kq-settings__error" role="alert" data-problem={problem.kind}>
      <p>{problemText(problem.kind)}</p>
      {problem.message && <p className="kq-settings__detail">Google said: {problem.message}</p>}
      {!stops && problem.retryAt && <p className="kq-settings__detail">Next try: {when(problem.retryAt)}</p>}
      <div className="scenes-row">
        <button type="button" className="scenes-btn" disabled={busy} onClick={onRetry}>
          {label}
        </button>
      </div>
    </div>
  );
};

/** the scenes whose file Drive refused, with why */
const StuckNote = ({ stuck, onRetry, busy }: { stuck: NonNullable<BackupStatus["stuck"]>; onRetry: () => void; busy: boolean }) => (
  <div className="kq-settings__error" role="alert" data-stuck={stuck.length}>
    <p>{stuckText(stuck)}</p>
    <ul className="kq-settings__detail">
      {stuck.map((scene) => (
        <li key={scene.id}>
          {scene.name}
          {scene.message ? `: ${scene.message}` : ""}
        </li>
      ))}
    </ul>
    <div className="scenes-row">
      <button type="button" className="scenes-btn" disabled={busy} onClick={onRetry}>
        Try again now
      </button>
    </div>
  </div>
);

const BackupState = ({ status, onRetry, busy }: { status: BackupStatus; onRetry: () => void; busy: boolean }) => {
  const problem = status.error;
  return (
    <div className="kq-settings__state">
      {!problem && !!status.stuck?.length && <StuckNote stuck={status.stuck} onRetry={onRetry} busy={busy} />}
      {problem ? (
        <ProblemNote problem={problem} onRetry={onRetry} busy={busy} />
      ) : (
        <p className="kq-settings__info" data-progress>
          {progressText(status)}
          {status.lastAt ? ` Last backup: ${when(status.lastAt)}.` : ""}
        </p>
      )}
      {status.folderUrl && (
        <p>
          <a href={status.folderUrl} target="_blank" rel="noopener noreferrer">
            Open “Kurviq backup” in Google Drive
          </a>
        </p>
      )}
    </div>
  );
};

// -----------------------------------------------------------------------------
// in the scene list
// -----------------------------------------------------------------------------

/** "Settings…" in the scene list, with a notice when the backup has a problem */
export const SettingsMenuEntry = ({ onClose, icon }: { onClose: () => void; icon?: ReactNode }) => {
  const [notice, setNotice] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    api.status().then(
      (status) => live && setNotice(listNotice(status)),
      () => {},
    );
    return () => {
      live = false;
    };
  }, []);
  const open = () => {
    onClose();
    showSettings(true);
  };
  return (
    <>
      <button type="button" className="scenes-switcher__manage" onClick={open}>
        {icon && <span className="scenes-switcher__manage-icon">{icon}</span>} Settings…
      </button>
      {notice && (
        <button type="button" className="scenes-switcher__manage kq-settings__notice" data-backup-notice onClick={open}>
          {notice}: open Settings
        </button>
      )}
    </>
  );
};
