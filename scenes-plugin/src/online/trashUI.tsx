// The trash of Kurviq cloud (own cloud spaces): the scenes the owner deleted,
// when, and when they are deleted for good (30 days); Restore, and "Delete
// forever" after a confirmation. Its address: ?dialog=trash, the confirmation
// ?dialog=trash&scene=<id> (./cloudTrash.ts), so reload, Back and links work.
// The scene list shows "Trash…".

import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";

import { scenesController } from "../controller";
import { useDialogFocus } from "../dialogFocus";
import { currentSpace } from "../storage";
import { spaceAccountOf } from "../spaces";

import { deletedInText, searchWithTrash, trashApi, trashViewOf } from "./cloudTrash";

import type { ReactNode } from "react";

import type { TrashedScene } from "./cloudTrash";

const api = trashApi(() => spaceAccountOf(currentSpace));

const VIEW_EVENT = "kurviq-trash-view";

const subscribeView = (listener: () => void) => {
  window.addEventListener("popstate", listener);
  window.addEventListener(VIEW_EVENT, listener);
  return () => {
    window.removeEventListener("popstate", listener);
    window.removeEventListener(VIEW_EVENT, listener);
  };
};

/** the query string (a stable snapshot); the view is read from it */
const currentSearch = () => window.location.search;

/** open the trash (scene: its "Delete forever" confirmation) or close it (null): a new history entry, so Back goes to where one was */
export const showTrash = (view: { scene: string | null } | null) => {
  const search = searchWithTrash(window.location.search, view);
  if (search !== window.location.search) {
    window.history.pushState(window.history.state, "", `${window.location.pathname}${search}${window.location.hash}`);
    window.dispatchEvent(new Event(VIEW_EVENT));
  }
};

/** the trash is the own cloud account's ("c:<email>"), not a shared scene's space */
export const trashAvailable = () => currentSpace.startsWith("c:") && !!spaceAccountOf(currentSpace);

const close = () => showTrash(null);

const day = (iso: string) => new Date(iso).toLocaleDateString([], { day: "numeric", month: "short", year: "numeric" });

export const TrashDialogHost = () => {
  const search = useSyncExternalStore(subscribeView, currentSearch);
  const view = trashViewOf(search);
  if (!view || !trashAvailable()) {
    return null;
  }
  return <TrashDialog scene={view.scene} />;
};

const useTrash = () => {
  const [scenes, setScenes] = useState<TrashedScene[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const reload = useCallback(() => {
    api.list().then(
      (list) => {
        setScenes(list);
        setError(null);
      },
      (error_: Error) => setError(error_.message),
    );
  }, []);
  useEffect(reload, [reload]);
  return { scenes, error, reload };
};

const TrashDialog = ({ scene }: { scene: string | null }) => {
  const dialog = useRef<HTMLDialogElement>(null);
  useDialogFocus(dialog, close);
  const { scenes, error, reload } = useTrash();
  const [busy, setBusy] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [restored, setRestored] = useState<string | null>(null);
  const confirming = scene ? (scenes?.find((item) => item.id === scene) ?? null) : null;

  const act = (id: string, run: () => Promise<unknown>, after: () => void) => {
    setBusy(id);
    setProblem(null);
    setRestored(null);
    run()
      .then(after, (error_: Error) => setProblem(error_.message))
      .finally(() => {
        setBusy(null);
        reload();
      });
  };

  const restore = (item: TrashedScene) =>
    act(
      item.id,
      () => api.restore(item.id),
      () => {
        setRestored(item.name);
        // the scene list shows it again
        scenesController.syncNow({ refresh: true }).catch(() => {});
      },
    );

  const deleteForever = (item: TrashedScene) => act(item.id, () => api.deleteForever(item.id), () => showTrash({ scene: null }));

  const openRestored = (name: string) => {
    close();
    scenesController.open(name).catch(() => {});
  };

  let body: ReactNode;
  if (scene) {
    body = <ConfirmDelete item={confirming} loading={!scenes && !error} busy={!!busy} onDelete={deleteForever} />;
  } else {
    body = <TrashList scenes={scenes} busy={busy} onRestore={restore} />;
  }

  return (
    <div className="kq-overlay" onPointerDown={(event) => event.target === event.currentTarget && close()}>
      <dialog open className="kq-dialog kq-settings kq-trash" aria-modal="true" aria-labelledby="kq-trash-title" ref={dialog} data-trash-view={scene ? "confirm" : "list"}>
        <div className="kq-dialog__head">
          <h2 id="kq-trash-title">{scene ? "Delete forever" : "Trash"}</h2>
          <button type="button" className="kq-close" aria-label="Close" onClick={close}>
            ×
          </button>
        </div>
        {error && (
          <p className="kq-settings__error" role="alert">
            {error}
          </p>
        )}
        {problem && (
          <p className="kq-settings__error" role="alert" data-trash-problem>
            {problem}
          </p>
        )}
        {restored && !scene && (
          <p className="kq-settings__info" data-trash-restored>
            “{restored}” is back among your scenes.{" "}
            <button type="button" className="kq-settings__link" onClick={() => openRestored(restored)}>
              Open it
            </button>
          </p>
        )}
        {body}
      </dialog>
    </div>
  );
};

const TrashList = ({ scenes, busy, onRestore }: { scenes: TrashedScene[] | null; busy: string | null; onRestore: (item: TrashedScene) => void }) => {
  const now = Date.now();
  if (!scenes) {
    return <p className="kq-muted">Loading the trash…</p>;
  }
  return (
    <>
      <p className="kq-muted">Scenes you delete stay here for 30 days, then they are deleted for good. Restore one to get it back with its drawing, comments and history.</p>
      {scenes.length === 0 ? (
        <p className="kq-settings__info" data-trash-empty>
          The trash is empty.
        </p>
      ) : (
        <ul className="kq-trash__list" data-trash-list>
          {scenes.map((item) => (
            <li key={item.id} className="kq-trash__item" data-trash-scene={item.id}>
              <div className="kq-trash__text">
                <span className="kq-trash__name">{item.name}</span>
                <span className="kq-settings__detail">
                  Deleted {day(item.trashedAt)} · deleted for good {deletedInText(item.deleteAt, now)} ({day(item.deleteAt)})
                </span>
              </div>
              <div className="scenes-row">
                <button type="button" className="scenes-btn" disabled={!!busy} onClick={() => onRestore(item)} data-trash-restore>
                  {busy === item.id ? "Restoring…" : "Restore"}
                </button>
                <button type="button" className="scenes-btn kq-settings__danger" disabled={!!busy} onClick={() => showTrash({ scene: item.id })} data-trash-delete>
                  Delete forever…
                </button>
              </div>
            </li>
          ))}
        </ul>
      )}
      <div className="scenes-row">
        <button type="button" className="scenes-btn scenes-btn--primary" onClick={close}>
          Done
        </button>
      </div>
    </>
  );
};

const ConfirmDelete = ({ item, loading, busy, onDelete }: { item: TrashedScene | null; loading: boolean; busy: boolean; onDelete: (item: TrashedScene) => void }) => {
  const back = (
    <button type="button" className="scenes-btn" disabled={busy} onClick={() => showTrash({ scene: null })}>
      Back to the trash
    </button>
  );
  if (loading) {
    return <p className="kq-muted">Loading…</p>;
  }
  if (!item) {
    return (
      <>
        <p className="kq-settings__info">This scene is not in the trash (any more).</p>
        <div className="scenes-row">{back}</div>
      </>
    );
  }
  return (
    <>
      <p>
        Delete “<strong>{item.name}</strong>” for good? Its drawing, comments and history are gone at once (its images within a day), for everyone you shared it with too.
        This can't be undone.
      </p>
      <div className="scenes-row">
        <button type="button" className="scenes-btn kq-settings__danger" disabled={busy} onClick={() => onDelete(item)} data-trash-confirm-delete>
          {busy ? "Deleting…" : "Delete forever"}
        </button>
        {back}
      </div>
    </>
  );
};

/** "Trash…" in the scene list */
export const TrashMenuEntry = ({ onClose, icon }: { onClose: () => void; icon?: ReactNode }) => (
  <button
    type="button"
    className="scenes-switcher__manage"
    onClick={() => {
      onClose();
      showTrash({ scene: null });
    }}
    data-trash-entry
  >
    {icon && <span className="scenes-switcher__manage-icon">{icon}</span>} Trash…
  </button>
);
