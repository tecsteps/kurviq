// The launch (phase 7): a signed-in Drive user to whom the server offers
// Kurviq cloud (flag `on`, or `owner` for the owners; never with `off`) sees
// a banner in their Drive space: "Kurviq now keeps scenes in its own cloud,
// with live collaboration. Import your N scenes from Google Drive." It opens
// the move (?dialog=cloud-move), where they agree to the new privacy terms
// with one click; the import and the Drive backup are pre-selected. Then the
// tab moves into the cloud space and the import starts there by itself
// (./importUI.tsx). Rules and addresses: ./account.ts.

import { useEffect, useRef, useState, useSyncExternalStore } from "react";

import { scenesController } from "../controller";
import { useDialogFocus } from "../dialogFocus";
import { currentSpace } from "../storage";
import { spaceAccountOf } from "../spaces";

import { accountApi, bannerShows, bannerText, CLOUD_MOVE_DIALOG, cloudMoveOpenIn, LAUNCH_KEY, laterKey, planFor, searchWithDialog } from "./account";
import { cloudOffer, rememberCloud } from "./cloud";
import { connection, driveSceneFiles } from "./drive";
import { sameAccount } from "./driveImport";
import { backupApi } from "./driveBackup";
import { showImport, startImportOnOpen } from "./importUI";

const VIEW_EVENT = "kurviq-launch-view";

const subscribeView = (listener: () => void) => {
  window.addEventListener("popstate", listener);
  window.addEventListener(VIEW_EVENT, listener);
  return () => {
    window.removeEventListener("popstate", listener);
    window.removeEventListener(VIEW_EVENT, listener);
  };
};

const moveOpen = () => cloudMoveOpenIn(window.location.search);

/** open or close the move: a new history entry, so Back goes to where one was */
const showMove = (open: boolean) => {
  const search = searchWithDialog(window.location.search, open ? CLOUD_MOVE_DIALOG : null);
  if (search !== window.location.search) {
    window.history.pushState(window.history.state, "", `${window.location.pathname}${search}${window.location.hash}`);
    window.dispatchEvent(new Event(VIEW_EVENT));
  }
};

const readLater = (email: string | null) => {
  try {
    const value = email ? Number(localStorage.getItem(laterKey(email))) : 0;
    return value > 0 ? value : null;
  } catch {
    return null;
  }
};

/** the tab is in the signed-in account's own Drive space */
const inOwnDriveSpace = (email: string | null) => !!email && currentSpace.startsWith("a:") && sameAccount(spaceAccountOf(currentSpace), email);

/** the banner's facts as they are now */
const useBanner = () => {
  const offered = useSyncExternalStore(cloudOffer.subscribe, cloudOffer.get);
  const conn = useSyncExternalStore(connection.subscribe, connection.getState);
  const email = conn.user?.email ?? null;
  const [laterAt, setLaterAt] = useState(() => readLater(email));
  useEffect(() => setLaterAt(readLater(email)), [email]);
  const shows = bannerShows({ email, offered: !!offered && sameAccount(offered, email), ownDriveSpace: inOwnDriveSpace(email), laterAt, now: Date.now() });
  const later = () => {
    try {
      localStorage.setItem(laterKey(email ?? ""), String(Date.now()));
    } catch {}
    setLaterAt(Date.now());
    showMove(false);
  };
  return { shows, email, drive: conn.drive, later };
};

/** the user's own scene files in Drive (null: not known) */
const useDriveCount = (active: boolean, email: string | null) => {
  const [count, setCount] = useState<number | null>(null);
  useEffect(() => {
    if (!active || !email) {
      return;
    }
    let live = true;
    driveSceneFiles().then(
      (files) => live && setCount(files.filter((file) => sameAccount(file.ownerEmail, email)).length),
      () => {},
    );
    return () => {
      live = false;
    };
  }, [active, email]);
  return count;
};

/** the banner and the move's dialog (in the Drive space), the plan's next step (in the cloud space) */
export const LaunchHost = () => {
  const { shows, email, drive, later } = useBanner();
  const open = useSyncExternalStore(subscribeView, moveOpen);
  const count = useDriveCount(shows && drive, email);
  useLaunchPlan();
  if (!shows || !email) {
    return null;
  }
  return (
    <>
      {!open && (
        <output className="kq-launch" data-launch-banner>
          <span>{bannerText(drive ? count : null)}</span>
          <button type="button" className="scenes-btn scenes-btn--primary" onClick={() => showMove(true)}>
            Move to Kurviq cloud…
          </button>
          <button type="button" className="scenes-btn" onClick={later}>
            Not now
          </button>
        </output>
      )}
      {open && <MoveDialog email={email} drive={drive} count={count} onLater={later} />}
    </>
  );
};

/** after the move's reload, in the cloud space: the import starts by itself (once) */
const useLaunchPlan = () => {
  useEffect(() => {
    if (!currentSpace.startsWith("c:")) {
      return; // the account's own cloud space only
    }
    let raw: string | null = null;
    try {
      raw = localStorage.getItem(LAUNCH_KEY);
      localStorage.removeItem(LAUNCH_KEY); // once
    } catch {}
    const plan = planFor(raw, spaceAccountOf(currentSpace), Date.now());
    if (plan?.importScenes) {
      startImportOnOpen();
      showImport("files");
    }
  }, []);
};

type Choice = { importScenes: boolean; backup: boolean };

/**
 * The move: agreement first (stored on the server), the backup turned on if
 * chosen, the plan kept for after the reload, Drive work not pushed yet sent
 * one last time, then the tab moves into the cloud space.
 */
const moveToCloud = async (email: string, choice: Choice) => {
  await accountApi(() => email).consent();
  if (choice.backup) {
    // a problem shows in Settings (and by the scene list) later; the move goes on
    await backupApi(() => email)
      .turnOn()
      .catch((error: Error) => console.warn("[launch] backup:", error.message));
  }
  try {
    localStorage.setItem(LAUNCH_KEY, JSON.stringify({ account: email, importScenes: choice.importScenes, at: Date.now() }));
  } catch {}
  // what this browser hasn't sent to Drive yet goes there first, so the import finds it (at most 20 s)
  await Promise.race([scenesController.syncNow().catch(() => {}), new Promise((resolve) => setTimeout(resolve, 20_000))]);
  cloudOffer.set(null);
  rememberCloud(email, true);
  connection.notify(); // the tab moves into the cloud space (./ui.tsx) and reloads there
};

const MoveDialog = ({ email, drive, count, onLater }: { email: string; drive: boolean; count: number | null; onLater: () => void }) => {
  const dialog = useRef<HTMLDialogElement>(null);
  const close = () => showMove(false);
  useDialogFocus(dialog, close);
  const [choice, setChoice] = useState<Choice>({ importScenes: drive, backup: drive });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const confirm = () => {
    setBusy(true);
    setError(null);
    moveToCloud(email, choice).catch((error_: Error) => {
      setError(error_.message);
      setBusy(false);
    });
  };
  let scenesWord = "my scenes";
  if (count !== null) {
    scenesWord = count === 1 ? "my scene" : `my ${count} scenes`;
  }
  return (
    <div className="kq-overlay" onPointerDown={(event) => event.target === event.currentTarget && close()}>
      <dialog open className="kq-dialog kq-launch-dialog" aria-modal="true" aria-labelledby="kq-launch-title" ref={dialog} data-cloud-move>
        <div className="kq-dialog__head">
          <h2 id="kq-launch-title">Move to Kurviq cloud</h2>
          <button type="button" className="kq-close" aria-label="Close" onClick={close}>
            ×
          </button>
        </div>
        <p>Kurviq now keeps scenes in its own cloud, with live collaboration: everyone in a scene draws at once and sees the others’ cursors.</p>
        <ul className="kq-launch-dialog__facts">
          <li>Kurviq (Tecsteps GmbH) stores your cloud scenes, their comments and images on servers in Germany (Hetzner, Nürnberg) and the EU (Cloudflare R2).</li>
          <li>Your files in Google Drive stay as they are: the import only reads them, Kurviq never changes them.</li>
          <li>In Settings you can download all your scenes or delete your account at any time.</li>
          <li>Scenes kept only in this browser stay there.</li>
        </ul>
        <label className="kq-launch-dialog__choice">
          <input type="checkbox" checked={choice.importScenes} disabled={!drive || busy} onChange={(event) => setChoice({ ...choice, importScenes: event.target.checked })} />
          <span>Import {scenesWord} from Google Drive</span>
        </label>
        <label className="kq-launch-dialog__choice">
          <input type="checkbox" checked={choice.backup} disabled={!drive || busy} onChange={(event) => setChoice({ ...choice, backup: event.target.checked })} />
          <span>Back up my cloud scenes to Google Drive (folder “Kurviq backup”)</span>
        </label>
        {!drive && <p className="kq-muted">Allow Google Drive later (Settings, Import) to import or back up your scenes.</p>}
        <p className="kq-muted">
          By moving you agree to the{" "}
          <a href="/privacy" target="_blank" rel="noopener">
            new privacy terms
          </a>{" "}
          and the{" "}
          <a href="/terms" target="_blank" rel="noopener">
            terms
          </a>
          .
        </p>
        {error && (
          <p className="kq-settings__error" role="alert">
            {error}
          </p>
        )}
        <div className="scenes-row">
          <button type="button" className="scenes-btn scenes-btn--primary" disabled={busy} onClick={confirm} data-cloud-move-confirm>
            {busy ? "Moving…" : "Agree and move to Kurviq cloud"}
          </button>
          <button type="button" className="scenes-btn" disabled={busy} onClick={onLater}>
            Not now
          </button>
        </div>
      </dialog>
    </div>
  );
};
