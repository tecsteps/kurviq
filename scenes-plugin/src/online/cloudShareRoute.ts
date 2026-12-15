// URLs of Kurviq cloud sharing (concept, "URLs"): a cloud scene shared with
// someone is at /s/<sceneId>/<name> (its own space "k:<sceneId>", ../spaces.ts),
// and every cloud scene's share dialog at /<name>/share (or
// /s/<sceneId>/<name>/share). The dialog follows the URL: reload, back and
// forward open and close it.

import { createStore } from "../externalStore";
import { currentSpace } from "../storage";
import { isCloudSceneId, isCloudSpace } from "../spaces";

import { cloudHome } from "../homes/cloud";

import { checkCloud } from "./cloud";
import { cloudSharing } from "./cloudSharing";
import { cloudLinkTarget, sharedCloudEntries, shareSuffix, splitShare as splitShareIn } from "./cloudShareRules";
import { enterSpace, sharedCloudId } from "./drive";

export { shareSuffix } from "./cloudShareRules";

/** the scene's path without /share (this tab's space decides whether /<name>/share is one) */
export const splitShare = (pathname: string, cloud = isCloudSpace(currentSpace)) => splitShareIn(pathname, cloud);

const open = createStore<string | null>(null);
/** the last change came from the user (open / close: a new history entry), not from the URL */
let byUser = false;

/** the share dialog of a cloud scene (by name), as the URL says */
export const cloudShare = {
  get: open.get,
  subscribe: open.subscribe,
  use: open.use,
  /** the user opens (name) or closes (null) the dialog */
  set: (name: string | null) => {
    byUser = true;
    open.set(name);
    byUser = false;
  },
  /** the change to follow is the user's (the URL gets a new history entry) */
  pushed: () => byUser,
  /** the URL changed (start, back, forward): the dialog of the open scene, if it ends in /share */
  fromUrl: (current: string | null) => {
    const wanted = current !== null && isCloudSpace(currentSpace) && splitShare(window.location.pathname).share ? current : null;
    if (open.get() !== wanted) {
      open.set(wanted);
    }
  },
};

type Listed = { id: string; name: string; shared: boolean };

/**
 * A cloud scene's link opened by someone signed in with Kurviq cloud: their
 * own scene opens among their scenes, someone else's in its own space (the
 * page reloads into it), one they may not open nowhere: `{ noAccess: email }`
 * (the app shows why, at the same URL). "viewer": not signed in with Kurviq
 * cloud (the viewer shows its public snapshot instead, or offers to sign in).
 */
export const enterCloudScene = async (
  sceneId: string,
  name: string,
  leave: () => Promise<void>,
  fetchImpl: typeof fetch = (...args) => fetch(...args),
): Promise<"viewer" | "entered" | { noAccess: string }> => {
  if (!isCloudSceneId(sceneId) || sceneId === sharedCloudId) {
    return "viewer";
  }
  const me = await checkCloud(fetchImpl);
  if (!me?.enabled) {
    return "viewer";
  }
  const res = await fetchImpl("/api/scenes", { credentials: "same-origin" });
  const scenes = res.ok ? ((await res.json()) as { scenes?: Listed[] }).scenes ?? [] : [];
  const probe = async () => (await fetchImpl(`/api/scenes/${sceneId}/members`, { credentials: "same-origin" })).status;
  const target = await cloudLinkTarget(sceneId, scenes, probe);
  if (target.kind === "noAccess") {
    return { noAccess: me.email };
  }
  await leave();
  const share = splitShare(window.location.pathname, true).share ? shareSuffix : "";
  if (target.kind === "own") {
    enterSpace(null, `/${encodeURIComponent(target.name)}${share}`);
  } else {
    enterSpace(sceneId, `/s/${sceneId}/${encodeURIComponent(name)}${share}`);
  }
  return "entered";
};

/** "Shared with me" in the scene list: the cloud scenes others shared with this account (none when they can't be read now) */
export const cloudSharedWithMe = async () => {
  try {
    await cloudHome.list();
  } catch {
    return [];
  }
  const unread = await cloudSharing.unread().catch((): Record<string, number> => ({}));
  return sharedCloudEntries(cloudHome.sharedScenes(), unread);
};
