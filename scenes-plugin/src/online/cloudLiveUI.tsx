// Live collaboration's status by the scene name (./cloudLive.ts): "Live · 2
// here", "Reconnecting…", "Offline · 3 changes waiting", "Read-only", and
// "Kurviq was updated · Reload" for a bundle the server no longer speaks to.

import { useSyncExternalStore } from "react";

import { cloudLive } from "./cloudLive";
import { liveChipText } from "./livePresence";

import "./cloudLive.scss";

export const CloudLiveChip = () => {
  const view = useSyncExternalStore(cloudLive.subscribe, cloudLive.getView);
  const text = liveChipText(view);
  if (!text) {
    return null;
  }
  const waiting = view.status === "reconnecting" || view.status === "offline" || view.reload;
  return (
    <output className={`kq-live-chip${waiting ? " is-waiting" : ""}`} data-live={view.status}>
      <span className="kq-live__dot" aria-hidden />
      <span>{text}</span>
      {view.notice && view.status === "live" && <span className="kq-live__muted">· {view.notice}</span>}
      {view.reload && (
        <button type="button" className="scenes-btn" title="Your changes stay in this browser and are sent after the reload" onClick={cloudLive.reloadPage}>
          Reload
        </button>
      )}
    </output>
  );
};

/** the person this tab follows (Excalidraw's userToFollow): Kurviq cloud's, else the upstream app's */
export const useKurviqFollow = <T,>(upstream: T): T | { socketId: string; username: string } =>
  useSyncExternalStore(cloudLive.subscribeFollow, cloudLive.following) ?? upstream;

/** the "Following …" frame's close button */
export const kurviqUnfollow = () => cloudLive.unfollow();

/** the browser's saved canvas is written now (false: not, this tab holds another open tab's unsent work), see ../../vite.config.mts liveCopy */
export const kurviqCopyWrite = (appState: { name?: string | null }) => cloudLive.copyWrite(appState);

/** the canvas the browser saves (the app's LocalData.save): without others' live previews */
export const kurviqOwnElements = <T extends { id: string }>(elements: readonly T[]): T[] => cloudLive.ownElements(elements) as T[];
