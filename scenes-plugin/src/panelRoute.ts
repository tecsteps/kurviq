// The open scene's panel (the pen in the pill: save, rename, share, history)
// and the version opened in its History have their own address, so reload,
// Back and links work (the scene itself is the path, see ./router.ts):
//   ?panel=scene               the panel
//   ?panel=scene&history=<id>  with that version open (its preview, Restore)
// Another scene drops the version (router.ts): its ids are the last scene's.

export type PanelRoute = { scene: boolean; version: string | null };

const PANEL = "panel";
const HISTORY = "history";

/** what the address shows */
export const panelRouteOf = (search: string): PanelRoute => {
  const params = new URLSearchParams(search);
  const scene = params.get(PANEL) === "scene";
  return { scene, version: scene ? params.get(HISTORY) || null : null };
};

/** the address's query with the panel (and a version) open, or closed (null) */
export const searchWithPanel = (search: string, route: PanelRoute | null) => {
  const params = new URLSearchParams(search);
  params.delete(PANEL);
  params.delete(HISTORY);
  if (route?.scene) {
    params.set(PANEL, "scene");
    if (route.version) {
      params.set(HISTORY, route.version);
    }
  }
  const query = params.toString();
  return query ? `?${query}` : "";
};

const EVENT = "kurviq-panel-route";

export const subscribePanelRoute = (listener: () => void) => {
  window.addEventListener("popstate", listener);
  window.addEventListener(EVENT, listener);
  return () => {
    window.removeEventListener("popstate", listener);
    window.removeEventListener(EVENT, listener);
  };
};

/** the query string: a stable snapshot for useSyncExternalStore (the route is read from it) */
export const panelSearch = () => window.location.search;

/** open or close the panel, or a version in it: a new history entry (push), or in place of this one (replace) */
export const showPanel = (route: PanelRoute | null, mode: "push" | "replace" = "push") => {
  const search = searchWithPanel(window.location.search, route);
  if (search === window.location.search) {
    return;
  }
  const url = `${window.location.pathname}${search}${window.location.hash}`;
  if (mode === "push") {
    window.history.pushState(window.history.state, "", url);
  } else {
    window.history.replaceState(window.history.state, "", url);
  }
  window.dispatchEvent(new Event(EVENT));
};

/** another scene is open: a version of the last one is not this one's (the panel stays) */
export const dropPanelVersion = () => {
  const route = panelRouteOf(window.location.search);
  if (route.version) {
    showPanel({ scene: true, version: null }, "replace");
  }
};
