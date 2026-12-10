// A Kurviq cloud scene in the public viewer (../publicScene.tsx), for people
// signed out: its public snapshot (kurviq.com/api/scenes/<id>/public), which
// exists while anyone with the link may read the scene. The server writes it
// 10 s after the last change; Cloudflare keeps it 60 s. Guests hold no
// socket and aren't shown to the others.

import type { SharedSceneAnswer } from "./drive";

const snapshotUrl = (sceneId: string) => `/api/scenes/${sceneId}/public`;

/** the snapshot as the viewer shows a shared scene (not public: "sign in", maybe it is shared with you) */
export const readCloudPublic = async (sceneId: string, fetchImpl: typeof fetch = (...args) => fetch(...args)): Promise<SharedSceneAnswer> => {
  const res = await fetchImpl(snapshotUrl(sceneId), { credentials: "omit" });
  if (res.status === 404) {
    return { signIn: true };
  }
  if (!res.ok) {
    throw new Error(`Kurviq's server answered ${res.status}`);
  }
  const json = await res.text();
  let name = "";
  try {
    name = decodeURIComponent(res.headers.get("X-Kurviq-Name") ?? "");
  } catch {}
  return { scene: { json, version: res.headers.get("X-Kurviq-Version") ?? "0", name, public: true, canEdit: false, canComment: false } };
};

/** the snapshot's version (null: not public now, or not reachable) */
export const cloudPublicVersion = async (sceneId: string, fetchImpl: typeof fetch = (...args) => fetch(...args)): Promise<string | null> => {
  const res = await fetchImpl(snapshotUrl(sceneId), { credentials: "omit" }).catch(() => null);
  return res?.ok ? res.headers.get("X-Kurviq-Version") : null;
};
