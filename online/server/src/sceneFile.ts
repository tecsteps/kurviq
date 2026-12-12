// A scene as a .excalidraw file with its images inline: the one renderer of
// GET /api/scenes/<id>, the account export, the public snapshot and the Drive
// backup. Only the images the state's live elements use are fetched (a scene
// keeps the rows of images removed long ago); one at a time, they can be MBs.
// An image the elements use but Kurviq doesn't have (no row, or no bytes in
// R2) is named in `missing`: the file is served without it (logged once), the
// Drive backup counts it as a failed attempt (./driveBackup.ts).

import { fileKey } from "./r2";
import { dataUrlOf, liveFileIdOf, sceneJsonOf } from "./scenesJson";
import { logSafe } from "./http";
import { filesOf } from "./store";

import type { Sql } from "./db";
import type { BlobStore } from "./r2";
import type { SceneState } from "./room/core";
import type { SceneFile } from "./scenesJson";

/** the file ids the state's live (not deleted) elements use */
export const liveFileIds = (state: Pick<SceneState, "elements">): Set<string> => {
  const ids = new Set<string>();
  for (const el of state.elements.values()) {
    const fileId = liveFileIdOf(el);
    if (fileId !== null) {
      ids.add(fileId);
    }
  }
  return ids;
};

type Deps = { sql: Sql; blobs: BlobStore };

/** the images of `ids` in the scene, as the scene file carries them (data URLs, by file id); missing: those Kurviq doesn't have */
export const inlineFilesOf = async ({ sql, blobs }: Deps, sceneId: string, ids: ReadonlySet<string>): Promise<{ files: Map<string, SceneFile>; missing: string[] }> => {
  const files = new Map<string, SceneFile>();
  if (!ids.size) {
    return { files, missing: [] };
  }
  for (const file of await filesOf(sql, sceneId)) {
    if (!ids.has(file.file_id)) {
      continue;
    }
    const bytes = await blobs.get(fileKey(file.sha256)); // NOSONAR S9382: one at a time, images can be MBs
    if (bytes) {
      files.set(file.file_id, { id: file.file_id, mimeType: file.mime, dataURL: dataUrlOf(file.mime, bytes), created: 0 });
    }
  }
  return { files, missing: [...ids].filter((id) => !files.has(id)) };
};

/** the scene file of a state (the newest, or a version from its history): live elements, their images inline; the images missing */
export const renderSceneFile = async (deps: Deps, sceneId: string, state: SceneState, name: string) => {
  const { files, missing } = await inlineFilesOf(deps, sceneId, liveFileIds(state));
  return { text: sceneJsonOf(state, name, files), missing };
};

/** missing images already logged (scene id + file id), so a scene read often logs each once */
const logged = new Set<string>();

/** the scene file as it is served (read, exported, public snapshot): without the images Kurviq doesn't have, those logged once */
export const servedSceneFile = async (deps: Deps, sceneId: string, state: SceneState, name: string) => {
  const { text, missing } = await renderSceneFile(deps, sceneId, state, name);
  for (const fileId of missing) {
    const key = `${sceneId} ${fileId}`;
    if (!logged.has(key)) {
      if (logged.size >= 10_000) {
        logged.clear();
      }
      logged.add(key);
      console.warn(`[scene-file] scene ${sceneId}: image ${logSafe(fileId, 100)} is used but missing (served without it)`);
    }
  }
  return text;
};
