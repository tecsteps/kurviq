// "Import from Google Drive" (Kurviq cloud spaces only): the user's scene
// files in Drive, picked and imported one after the other, then the report.
// Its address: ?dialog=import (the files), ?dialog=import&view=report (the
// report), so reload, Back and links work. The rules: ./driveImport.ts.

import { useEffect, useRef, useState, useSyncExternalStore } from "react";

import { useDialogFocus } from "../dialogFocus";
import { currentSpace } from "../storage";
import { isCloudSpace, sharedCloudIdOf, spaceAccountOf } from "../spaces";

import { connectGoogle, connection, driveSceneFiles, getToken, listPermissions, readDriveFile } from "./drive";
import { droppedText, fileStateOf, importApi, importViewOf, preselected, runImports, searchWithImportView } from "./driveImport";

import type { DriveSceneFile, Permission } from "./drive";
import type { FileState, ImportedFile, ImportRow, ImportView, Outcome, RunResult } from "./driveImport";

const api = importApi(() => spaceAccountOf(currentSpace), getToken);

// -----------------------------------------------------------------------------
// the address
// -----------------------------------------------------------------------------

const VIEW_EVENT = "kurviq-import-view";

const subscribeView = (listener: () => void) => {
  window.addEventListener("popstate", listener);
  window.addEventListener(VIEW_EVENT, listener);
  return () => {
    window.removeEventListener("popstate", listener);
    window.removeEventListener(VIEW_EVENT, listener);
  };
};

const currentView = () => importViewOf(window.location.search);

/** open the dialog (a view of it) or close it: a new history entry, so Back goes to where one was */
export const showImport = (view: ImportView | null) => {
  const search = searchWithImportView(window.location.search, view);
  if (search !== window.location.search) {
    window.history.pushState(window.history.state, "", `${window.location.pathname}${search}${window.location.hash}`);
    window.dispatchEvent(new Event(VIEW_EVENT));
  }
};

/** the next files view starts importing what is pre-selected by itself (the launch's move, ./launchUI.tsx) */
let autoStart = false;
export const startImportOnOpen = () => {
  autoStart = true;
};

/** the import is offered in Kurviq cloud spaces */
export const importAvailable = () => isCloudSpace(currentSpace) && !sharedCloudIdOf(currentSpace);

// -----------------------------------------------------------------------------
// the dialog
// -----------------------------------------------------------------------------

const STATE_LABEL: Record<FileState, string> = {
  new: "New",
  unchanged: "Imported, unchanged",
  changed: "Changed in Drive since the import",
  other: "Owned by someone else",
};

const OUTCOME_LABEL: Record<Outcome, string> = {
  imported: "Imported",
  merged: "Changes merged",
  unchanged: "Unchanged",
  copied: "Copied",
  notOwner: "Not imported: owned by someone else",
  skipped: "Skipped",
  failed: "Failed",
};

/** what a skipped import's note means */
const ROW_DETAIL: Record<string, string> = {
  notOwner: "Only its owner in Google Drive can import it as the scene. Tick “Make my own copy” to import a copy.",
  trashed: "Its scene is in your trash: restore it first to import the changes.",
};

const when = (iso: string | null) => (iso ? new Date(iso).toLocaleString() : "");

/** who had access to a file in Drive (display only) */
const accessText = (permissions: Permission[]) =>
  permissions
    .map((permission) => {
      const who = permission.displayName || permission.emailAddress || permission.domain || (permission.type === "anyone" ? "Anyone with the link" : "Someone");
      return `${who} (${permission.role})`;
    })
    .join(", ");

const close = () => showImport(null);

export const ImportDialogHost = () => {
  const view = useSyncExternalStore(subscribeView, currentView);
  if (!view || !importAvailable()) {
    return null;
  }
  return <ImportDialog view={view} />;
};

/** the last run of this tab (the report shows it on top) */
let lastRun: RunResult[] | null = null;

const ImportDialog = ({ view }: { view: ImportView }) => {
  const dialog = useRef<HTMLDialogElement>(null);
  useDialogFocus(dialog, close);
  const conn = useSyncExternalStore(connection.subscribe, connection.getState);
  return (
    <div className="kq-overlay" onPointerDown={(event) => event.target === event.currentTarget && close()}>
      <dialog open className="kq-dialog kq-import" aria-modal="true" aria-labelledby="kq-import-title" ref={dialog}>
        <div className="kq-dialog__head">
          <h2 id="kq-import-title">{view === "report" ? "Import report" : "Import from Google Drive"}</h2>
          <button type="button" className="kq-close" aria-label="Close" onClick={close}>
            ×
          </button>
        </div>
        <DialogBody view={view} user={conn.user?.email ?? null} drive={conn.drive} />
      </dialog>
    </div>
  );
};

const DialogBody = ({ view, user, drive }: { view: ImportView; user: string | null; drive: boolean }) => {
  if (!user) {
    return <p className="kq-muted">Sign in with Google to import your scenes.</p>;
  }
  if (!drive) {
    return <ConnectDrive />;
  }
  return view === "report" ? <ImportReport /> : <ImportFiles me={user} />;
};

const ConnectDrive = () => (
  <>
    <p>Kurviq may not read your Google Drive yet: allow it once, then your scenes there are listed here.</p>
    <p className="kq-muted">Kurviq only sees the files it created (your Kurviq folder) and scenes others shared with you that you opened in Kurviq. It never changes them.</p>
    <div className="scenes-row">
      <button type="button" className="scenes-btn scenes-btn--primary" onClick={() => connectGoogle({ consent: true })}>
        Allow Google Drive
      </button>
    </div>
  </>
);

type Listing = { files: DriveSceneFile[]; imported: Map<string, ImportedFile> };

const loadListing = async (): Promise<Listing> => {
  const [files, server] = await Promise.all([driveSceneFiles(), api.list()]);
  return { files, imported: new Map(server.files.map((file) => [file.driveFileId, file])) };
};

const toggled = (set: Set<string>, id: string) => {
  const next = new Set(set);
  if (next.has(id)) {
    next.delete(id);
  } else {
    next.add(id);
  }
  return next;
};

type Progress = { done: number; total: number; name: string };

/** import the chosen files one after the other, then show the report */
const importChosen = async (chosen: DriveSceneFile[], copies: Set<string>, setProgress: (progress: Progress) => void) => {
  setProgress({ done: 0, total: chosen.length, name: chosen[0]?.name ?? "" });
  lastRun = await runImports(chosen, copies, { read: readDriveFile, send: api.send }, (done) => setProgress({ done, total: chosen.length, name: chosen[done]?.name ?? "" }));
  showImport("report");
};

const ImportFiles = ({ me }: { me: string }) => {
  const [listing, setListing] = useState<Listing | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [copies, setCopies] = useState<Set<string>>(new Set());
  const [progress, setProgress] = useState<Progress | null>(null);
  const [auto, setAuto] = useState(false);

  // the launch's move: the pre-selected files are imported right away (one click was enough)
  useEffect(() => {
    if (auto && listing) {
      setAuto(false);
      importChosen(listing.files.filter((file) => picked.has(file.fileId)), copies, setProgress).catch((error_: Error) => setError(error_.message));
    }
  }, [auto, listing, picked, copies]);

  useEffect(() => {
    let live = true;
    loadListing().then(
      (found) => {
        if (live) {
          setListing(found);
          setPicked(preselected(found.files, me, found.imported));
          setAuto(autoStart);
          autoStart = false;
        }
      },
      (error_: Error) => live && setError(error_.message),
    );
    return () => {
      live = false;
    };
  }, [me]);

  if (error) {
    return <p className="kq-import__error">{error}</p>;
  }
  if (!listing) {
    return <p className="kq-muted">Looking for your scenes in Google Drive…</p>;
  }
  const chosen = listing.files.filter((file) => picked.has(file.fileId));
  const start = () => {
    importChosen(chosen, copies, setProgress).catch((error_: Error) => setError(error_.message));
  };
  return (
    <>
      <p className="kq-muted">
        Your scenes in Google Drive become scenes in your Kurviq cloud. The files in Drive stay as they are. Importing a file again brings over only what changed in Drive since.
      </p>
      {listing.files.length === 0 && <p>Kurviq sees no scenes in your Google Drive.</p>}
      <ul className="kq-import__list">
        {listing.files.map((file) => (
          <FileRow
            key={file.fileId}
            file={file}
            state={fileStateOf(file, me, listing.imported)}
            picked={picked.has(file.fileId)}
            copy={copies.has(file.fileId)}
            disabled={!!progress}
            onPick={() => setPicked((set) => toggled(set, file.fileId))}
            onCopy={() => setCopies((set) => toggled(set, file.fileId))}
          />
        ))}
      </ul>
      {progress ? (
        <output className="kq-import__progress">
          Importing {Math.min(progress.done + 1, progress.total)} of {progress.total}: {progress.name}…
        </output>
      ) : (
        <div className="scenes-row">
          <button type="button" className="scenes-btn scenes-btn--primary" disabled={!chosen.length} onClick={start}>
            Import {chosen.length === 1 ? "1 scene" : `${chosen.length} scenes`}
          </button>
          <button type="button" className="scenes-btn" onClick={() => showImport("report")}>
            Earlier imports
          </button>
        </div>
      )}
    </>
  );
};

const FileRow = ({
  file,
  state,
  picked,
  copy,
  disabled,
  onPick,
  onCopy,
}: {
  file: DriveSceneFile;
  state: FileState;
  picked: boolean;
  copy: boolean;
  disabled: boolean;
  onPick: () => void;
  onCopy: () => void;
}) => (
  <li className="kq-import__file" data-file={file.fileId} data-state={state}>
    <label className="kq-import__pick">
      <input type="checkbox" checked={picked} disabled={disabled} onChange={onPick} />
      <span className="kq-import__name">{file.name}</span>
    </label>
    <span className="kq-import__meta">
      {file.ownerName} · {when(file.modifiedTime)}
    </span>
    <span className={`kq-import__state kq-import__state--${state}`}>{STATE_LABEL[state]}</span>
    {state === "other" && (
      <label className="kq-import__copy">
        <input type="checkbox" checked={copy} disabled={disabled} onChange={onCopy} /> Make my own copy
      </label>
    )}
  </li>
);

/** a report row's outcome (the server's rows: status and detail) */
const rowOutcome = (row: ImportRow): Outcome => {
  if (row.status === "failed") {
    return "failed";
  }
  if (row.detail && ["imported", "merged", "unchanged", "copied", "notOwner"].includes(row.detail)) {
    return row.detail as Outcome;
  }
  return "skipped";
};

const ImportReport = () => {
  const [rows, setRows] = useState<ImportRow[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    api.list().then(
      (found) => live && setRows(found.imports),
      (error_: Error) => live && setError(error_.message),
    );
    return () => {
      live = false;
    };
  }, []);
  const run = lastRun;
  return (
    <>
      {run && <RunSummary results={run} />}
      {error && <p className="kq-import__error">{error}</p>}
      {!rows && !error && <p className="kq-muted">Loading the report…</p>}
      {rows?.length === 0 && <p>Nothing imported yet.</p>}
      {rows && rows.length > 0 && (
        <ul className="kq-import__list kq-import__report">
          {rows.map((row) => (
            <ReportRow key={`${row.driveFileId}-${row.at}`} row={row} />
          ))}
        </ul>
      )}
      <div className="scenes-row">
        <button type="button" className="scenes-btn scenes-btn--primary" onClick={close}>
          Done
        </button>
        <button type="button" className="scenes-btn" onClick={() => showImport("files")}>
          Import more
        </button>
      </div>
    </>
  );
};

const RunSummary = ({ results }: { results: RunResult[] }) => {
  const counts = new Map<Outcome, number>();
  for (const result of results) {
    counts.set(result.outcome, (counts.get(result.outcome) ?? 0) + 1);
  }
  const parts = (Object.keys(OUTCOME_LABEL) as Outcome[]).filter((outcome) => counts.has(outcome)).map((outcome) => `${OUTCOME_LABEL[outcome]}: ${counts.get(outcome)}`);
  const withDropped = results.filter((result) => droppedText(result.dropped));
  return (
    <output className="kq-import__summary">
      Last import: {parts.join(" · ")}
      {withDropped.map((result) => (
        <span key={result.fileId} className="kq-import__detail" data-dropped={result.dropped}>
          {result.name}: {droppedText(result.dropped)}
        </span>
      ))}
    </output>
  );
};

/** permissions of the files shown, asked one at a time (display only) */
const accessCache = new Map<string, Promise<string>>();
const accessOf = (fileId: string) => {
  let known = accessCache.get(fileId);
  if (!known) {
    known = listPermissions(fileId).then(accessText, () => "");
    accessCache.set(fileId, known);
  }
  return known;
};

const ReportRow = ({ row }: { row: ImportRow }) => {
  const [access, setAccess] = useState<string>("");
  useEffect(() => {
    let live = true;
    accessOf(row.driveFileId).then((text) => live && setAccess(text), () => {});
    return () => {
      live = false;
    };
  }, [row.driveFileId]);
  const outcome = rowOutcome(row);
  const detail = ROW_DETAIL[row.detail ?? ""] ?? (outcome === "failed" ? row.detail : null);
  return (
    <li className="kq-import__file" data-file={row.driveFileId} data-outcome={outcome}>
      <span className="kq-import__name">
        {row.name}
        {row.sceneName && row.sceneName !== row.name ? ` → ${row.sceneName}` : ""}
      </span>
      <span className="kq-import__meta">{when(row.at)}</span>
      <span className={`kq-import__state kq-import__state--${outcome}`}>{OUTCOME_LABEL[outcome]}</span>
      {detail && <span className="kq-import__detail">{detail}</span>}
      {droppedText(row.dropped) && (
        <span className="kq-import__detail" data-dropped={row.dropped}>
          {droppedText(row.dropped)}
        </span>
      )}
      {access && <span className="kq-import__access">Access in Google Drive: {access}</span>}
    </li>
  );
};
