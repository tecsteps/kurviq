// Scene URLs: http://draw.test/<scene name> opens that scene (creating it
// locally if it doesn't exist yet) and the URL follows the current scene.
// Two more kinds open in a viewer above the editor instead (see
// publicScene.tsx): Kurviq's own (kurviq.com/features) and shared ones,
// kurviq.com/s/<fileId>/<name> (a Google Drive file), also through a short
// link kurviq.com/pub/<name>. A shared scene this tab edits (its space, see
// storage.ts) opens in the editor, at the same URL.

import { scenesController } from "./controller";
import { pubNameHolder, sceneElsewhere, sharedCloudId, sharedFileId } from "./online/drive";
import { cloudShare, enterCloudScene, shareSuffix, splitShare } from "./online/cloudShareRoute";
import { isCloudSceneId } from "./spaces";
import { offerSharedLookup } from "./online/linkHint";
import { PRIVATE_PUB, pubNameFromPath } from "./online/pubName";
import { isPublicScene, publicScene } from "./publicScene";
import { deck } from "./deck";
import { getSlides } from "./slides";
import { dropPanelVersion } from "./panelRoute";

/** short links: name → file id (null: none). The page names its file (meta kurviq-pub, see online/worker/shared.ts) */
const pubFiles = new Map<string, string | null>();
{
  const [name, fileId] = (document.querySelector('meta[name="kurviq-pub"]')?.getAttribute("content") ?? "").split(" ");
  if (name && fileId) {
    pubFiles.set(name, fileId);
  }
}

/** a short link the page didn't name (offline start, history): asked for */
const resolvePub = async () => {
  const name = pubNameFromPath(window.location.pathname);
  if (name && !pubFiles.has(name)) {
    pubFiles.set(name, await pubNameHolder(name).catch(() => null));
  }
};

/** /pub/<name> of a cloud scene this person may not open (the page or the lookup says it is private): its name, else null */
const privatePubFromPath = () => {
  const pub = pubNameFromPath(window.location.pathname);
  return pub && pubFiles.get(pub) === PRIVATE_PUB ? pub : null;
};

/** /s/<fileId>/<name> or /pub/<name>: a shared scene (the name only makes the link readable) */
const sharedFromPath = (): { fileId: string; name: string } | null => {
  const pub = pubNameFromPath(window.location.pathname);
  if (pub) {
    const fileId = pubFiles.get(pub);
    return fileId && fileId !== PRIVATE_PUB ? { fileId, name: pub.replaceAll("-", " ") } : null;
  }
  const match = /^\/s\/([\w-]{10,200})(?:\/([^/]*))?\/?$/.exec(splitShare(window.location.pathname).path);
  if (!match) {
    return null;
  }
  try {
    return { fileId: match[1], name: decodeURIComponent(match[2] ?? "").replaceAll("-", " ") };
  } catch {
    return { fileId: match[1], name: "" };
  }
};

/** a presentation link: ?present (and &slide=3) */
const presentFromSearch = () => {
  const params = new URLSearchParams(window.location.search);
  const slide = Number(params.get("slide"));
  return { present: params.has("present"), ...(slide >= 1 ? { slide } : {}) };
};

/**
 * The shared scene this tab edits (its space) opens in the editor, unless
 * the link is a presentation link: that one is presented for everyone.
 */
const isThisSpace = (fileId: string) => !presentFromSearch().present && (sharedFileId === fileId || sharedCloudId === fileId);

/**
 * A cloud scene's link this account may not open: the dialog that says so,
 * at the link's URL (the editor may have put its own scene's path there
 * meanwhile). Only the name in the link is shown, never the scene's own.
 */
const showNoAccess = (link: string, shared: { fileId: string; name: string }, email: string) => {
  if (`${window.location.pathname}${window.location.search}` !== link) {
    window.history.replaceState(window.history.state, "", link);
  }
  publicScene.show(shared.name, { fileId: shared.fileId, noAccess: { email } });
};

/**
 * show a shared link's scene in the viewer (true), or leave it to the editor.
 * A Kurviq cloud scene's link (its id is a UUID) opens in the editor for
 * people signed in with Kurviq cloud (the page reloads into the scene's space,
 * or their own scenes if it is theirs); for everyone else in the viewer, from
 * its public snapshot.
 */
const showShared = () => {
  const hidden = privatePubFromPath();
  if (hidden) {
    publicScene.show(hidden.replaceAll("-", " "), { privateLink: true }); // signed out: offered to sign in
    return true;
  }
  const shared = sharedFromPath();
  if (shared && !isThisSpace(shared.fileId)) {
    if (isCloudSceneId(shared.fileId) && !presentFromSearch().present) {
      const viewer = () => publicScene.show(shared.name, { fileId: shared.fileId, ...presentFromSearch() });
      // the link as it came: it stays the URL when this account may not open the scene (reload shows the same)
      const link = `${window.location.pathname}${window.location.search}`;
      enterCloudScene(shared.fileId, shared.name, () => scenesController.leaveForReload())
        .then((entered) => {
          if (entered === "viewer") {
            viewer();
          } else if (entered !== "entered") {
            showNoAccess(link, shared, entered.noAccess);
          }
        })
        .catch(viewer);
      return true;
    }
    publicScene.show(shared.name, { fileId: shared.fileId, ...presentFromSearch() });
    return true;
  }
  return false;
};

const sceneFromPath = (): string | null => {
  if (sharedFromPath() || pubNameFromPath(window.location.pathname)) {
    return null;
  }
  // a cloud scene's share dialog: /<name>/share (the dialog follows the URL, ./online/cloudShareRoute.ts)
  const path = splitShare(window.location.pathname).path;
  let start = 0;
  let end = path.length;
  while (start < end && path[start] === "/") start++;
  while (end > start && path[end - 1] === "/") end--;
  const raw = path.slice(start, end);
  if (!raw) {
    return null;
  }
  try {
    return decodeURIComponent(raw);
  } catch {
    return null;
  }
};

const pathFor = (name: string | null) => `${scenePathFor(name)}${name !== null && cloudShare.get() === name ? shareSuffix : ""}`;

const scenePathFor = (name: string | null) => {
  // a shared cloud scene's space: its link
  if (sharedCloudId) {
    return name === null ? "/" : `/s/${sharedCloudId}/${encodeURIComponent(name)}`;
  }
  // a shared scene's space keeps its link (the short one, if it came through that)
  if (sharedFileId) {
    const pub = pubNameFromPath(window.location.pathname);
    if (pub && pubFiles.get(pub) === sharedFileId) {
      return name === null ? "/" : window.location.pathname;
    }
    return name === null ? "/" : `/s/${sharedFileId}/${encodeURIComponent(name)}`;
  }
  return name === null ? "/" : `/${encodeURIComponent(name)}`;
};

/**
 * a scene link: the tab's scene of that name, else one shared with the user or in a shared
 * folder (sceneElsewhere), else a new one (with an offer to look among the scenes shared with
 * the user that Kurviq can't see yet)
 */
const navigateTo = (name: string) =>
  scenesController
    .openOrCreate(name, { elsewhere: sceneElsewhere })
    .then((created) => {
      if (created) {
        offerSharedLookup(name);
      }
    })
    .catch((error) => {
      console.error(`[scenes] could not open "${name}" from URL`, error);
    });

/** open a public scene from a link in the app (e.g. the welcome screen) */
export const openPublicScene = (name: string) => {
  if (window.location.pathname !== pathFor(name)) {
    window.history.pushState(null, "", pathFor(name));
  }
  publicScene.show(name);
};

/**
 * Until 22 Oct 2026 a visit to /features put a local-only copy "features"
 * into the visitor's scenes, noted under this key. The copies stay (the
 * visitor may have changed them, and a hash over some of their content
 * can't tell); only the note goes. Remove after 31 Jan 2027.
 */
const forgetOldPublicCopies = () => {
  try {
    localStorage.removeItem("kurviq-public-scenes");
  } catch {}
};

/** ?slide=N: the slide picked last in the slide list, so the link can be bookmarked */
export const setSlideParam = (number: number | null) => {
  const params = new URLSearchParams(window.location.search);
  if (params.has("present") || publicScene.shown()) {
    return;
  }
  if (number) {
    params.set("slide", String(number));
  } else {
    params.delete("slide");
  }
  const query = params.toString();
  const search = query ? `?${query}` : "";
  const url = `${window.location.pathname}${search}${window.location.hash}`;
  if (url !== `${window.location.pathname}${window.location.search}${window.location.hash}`) {
    window.history.replaceState(window.history.state, "", url);
  }
};

/** a scene opened with ?slide=N shows that slide (once the scene is on the canvas) */
const showSlideFromUrl = async () => {
  const params = new URLSearchParams(window.location.search);
  const number = Number(params.get("slide"));
  if (params.has("present") || number < 1 || Number.isNaN(number)) {
    return;
  }
  for (let tries = 0; tries < 40; tries++) {
    const api = deck.getApi();
    const slide = api && getSlides(api.getSceneElements())[number - 1];
    if (api && slide) {
      api.setViewport({ target: slide, fit: "contain", offsets: { ui: true } });
      deck.setActive(slide.id);
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 250)); // NOSONAR S9382: in order on purpose (polling and scene removal must finish before proceeding)
  }
};

const openSharedSpace = async () => {
  // this space's one scene (its name comes from Drive, with the first sync)
  for (let tries = 0; tries < 120; tries++) {
    const { list, remote, current } = scenesController.getState();
    const name = list.find((item) => item.name !== null)?.name ?? remote?.[0]?.name;
    if (name) {
      if (name !== current) {
        await navigateTo(name);
      }
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 250)); // NOSONAR S9382: in order on purpose (polling and scene removal must finish before proceeding)
  }
};

let connected = false;

export const connectRouter = async () => {
  if (connected) {
    return;
  }
  connected = true;

  const syncUrl = (mode: "push" | "replace") => {
    const { current, busy } = scenesController.getState();
    if (busy === "loading" || publicScene.shown()) {
      return;
    }
    const path = pathFor(current);
    if (window.location.pathname !== path) {
      const url = `${path}${window.location.search}${window.location.hash}`;
      if (mode === "push") {
        window.history.pushState(null, "", url);
      } else {
        window.history.replaceState(null, "", url);
      }
    }
  };

  // the browser tab: the open scene's name; the generic title for Untitled (and Kurviq's own public pages)
  const baseTitle = document.title;
  const syncTitle = () => {
    const viewer = publicScene.shown();
    let name: string | null;
    if (viewer) {
      name = viewer.fileId ? viewer.name : null;
    } else {
      name = scenesController.getState().current;
    }
    const title = name ? `${name} · Kurviq` : baseTitle;
    if (document.title !== title) {
      document.title = title;
    }
  };
  scenesController.subscribe(syncTitle);
  publicScene.subscribe(syncTitle);

  await resolvePub();
  const target = sceneFromPath();
  // right away, the editor loads underneath
  if (!showShared() && isPublicScene(target)) {
    publicScene.show(target, presentFromSearch());
  }

  await scenesController.ready;
  forgetOldPublicCopies();

  if (target !== null && !isPublicScene(target)) {
    await navigateTo(target);
  } else if ((sharedFileId && sharedFromPath()?.fileId === sharedFileId) || (sharedCloudId && sharedFromPath()?.fileId === sharedCloudId)) {
    await openSharedSpace();
  }
  cloudShare.fromUrl(scenesController.getState().current);
  syncUrl("replace");
  syncTitle();
  showSlideFromUrl().catch((error) => console.error("[scenes] could not show linked slide", error));

  // viewer closed: the URL goes back to the current scene (without the viewer's ?present / ?slide)
  publicScene.subscribe(() => {
    if (!publicScene.shown()) {
      const params = new URLSearchParams(window.location.search);
      params.delete("present");
      params.delete("slide");
      const query = params.toString();
      const search = query ? `?${query}` : "";
      window.history.replaceState(window.history.state, "", `${window.location.pathname}${search}`);
    }
    syncUrl("replace");
  });

  let lastCurrent = scenesController.getState().current;
  scenesController.subscribe(() => {
    const { current, busy, urlMode } = scenesController.getState();
    if (busy === "loading" || current === lastCurrent) {
      return;
    }
    lastCurrent = current;
    if (cloudShare.get() !== null && cloudShare.get() !== current) {
      cloudShare.fromUrl(null); // the share dialog was another scene's
    }
    // another scene: the slide number (and a version opened in its History) was the last one's
    setSlideParam(null);
    dropPanelVersion();
    // a rename or a delete replaces the URL: Back must not lead to a name that is gone (it would create it anew)
    syncUrl(urlMode);
  });

  // the share dialog opened or closed: the URL follows (/<name>/share)
  cloudShare.subscribe(() => syncUrl(cloudShare.pushed() ? "push" : "replace"));

  window.addEventListener("popstate", async () => {
    cloudShare.fromUrl(scenesController.getState().current);
    await resolvePub();
    if (showShared()) {
      return;
    }
    const name = sceneFromPath();
    if (isPublicScene(name)) {
      publicScene.show(name, presentFromSearch());
      return;
    }
    if (publicScene.shown()) {
      publicScene.close();
    }
    if (name !== null && name !== scenesController.getState().current) {
      void navigateTo(name);
    }
  });
};
