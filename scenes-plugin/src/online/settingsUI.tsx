// Settings (Kurviq cloud spaces): "Back up my cloud scenes to Google Drive".
// Its address: ?dialog=settings, so reload, Back and links work. The scene
// list shows "Settings…" and, when the backup has a problem, a notice.
// The state comes from the server when the view opens and when the tab comes
// back into view (no polling). The rules and the API: ./driveBackup.ts.

import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";

import { useDialogFocus } from "../dialogFocus";
import { currentSpace } from "../storage";
import { isCloudSpace, spaceAccountOf } from "../spaces";

import { connectGoogle, connection } from "./drive";
import { BackupError, backupApi, listNotice, problemText, progressText, searchWithSettings, settingsOpenIn, stopsBackup, stuckText } from "./driveBackup";

import type { ReactNode } from "react";

import type { BackupStatus } from "./driveBackup";

const api = backupApi(() => spaceAccountOf(currentSpace));

const VIEW_EVENT = "kurviq-settings-view";

const subscribeView = (listener: () => void) => {
  window.addEventListener("popstate", listener);
  window.addEventListener(VIEW_EVENT, listener);
  return () => {
    window.removeEventListener("popstate", listener);
    window.removeEventListener(VIEW_EVENT, listener);
  };
};

const currentOpen = () => settingsOpenIn(window.location.search);

/** open or close Settings: a new history entry, so Back goes to where one was */
export const showSettings = (open: boolean) => {
  const search = searchWithSettings(window.location.search, open);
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
  const open = useSyncExternalStore(subscribeView, currentOpen);
  if (!open || !settingsAvailable()) {
    return null;
  }
  return <SettingsDialog />;
};

const SettingsDialog = () => {
  const dialog = useRef<HTMLDialogElement>(null);
  useDialogFocus(dialog, close);
  return (
    <div className="kq-overlay" onPointerDown={(event) => event.target === event.currentTarget && close()}>
      <dialog open className="kq-dialog kq-settings" aria-modal="true" aria-labelledby="kq-settings-title" ref={dialog}>
        <div className="kq-dialog__head">
          <h2 id="kq-settings-title">Settings</h2>
          <button type="button" className="kq-close" aria-label="Close" onClick={close}>
            ×
          </button>
        </div>
        <BackupSection />
        <div className="scenes-row">
          <button type="button" className="scenes-btn scenes-btn--primary" onClick={close}>
            Done
          </button>
        </div>
      </dialog>
    </div>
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
