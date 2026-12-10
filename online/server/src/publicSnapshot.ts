// The public snapshot of a scene that anyone with the link may read
// (concept, "Sharing"): the scene file (images inline, as the viewer reads a
// Drive file) in R2 under pub/<sceneId>.json, written by the room 10 s after
// its last commit (debounced) while the scene's link access isn't "none".
// Signed-out viewers read it through GET /api/scenes/<id>/public, which the
// Worker caches for 60 s: guests never hold a socket. Turning link access off,
// trashing or deleting the scene removes it at once.

import { fileKey } from "./r2";
import { sceneJsonOf, dataUrlOf } from "./scenesJson";
import { filesOf, sceneById } from "./store";

import type { Sql } from "./db";
import type { BlobStore } from "./r2";
import type { Rooms } from "./room/rooms";
import type { SceneFile } from "./scenesJson";
import type { SceneRow } from "./store";

/** after the last commit, the snapshot waits this long (more changes push it back) */
export const SNAPSHOT_DELAY_MS = 10_000;

export const publicKey = (sceneId: string) => `pub/${sceneId}.json`;

/** the scene can be read by anyone with the link */
export const linkReadable = (scene: SceneRow | null): boolean => !!scene && !scene.trashed_at && scene.link_access !== "none";

type Deps = { sql: Sql; rooms: Rooms; blobs: BlobStore };

/** the images of a scene as the scene file carries them (data URLs) */
export const inlineFilesOf = async ({ sql, blobs }: Pick<Deps, "sql" | "blobs">, sceneId: string): Promise<Record<string, SceneFile>> => {
  const files: Record<string, SceneFile> = {};
  for (const file of await filesOf(sql, sceneId)) {
    const bytes = await blobs.get(fileKey(file.sha256)); // NOSONAR S9382: one at a time, images can be MBs
    if (bytes) {
      files[file.file_id] = { id: file.file_id, mimeType: file.mime, dataURL: dataUrlOf(file.mime, bytes), created: 0 };
    }
  }
  return files;
};

export class PublicSnapshots {
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  /** one write per scene at a time (a later call waits for it) */
  private readonly writing = new Map<string, Promise<number | null>>();

  constructor(
    private readonly deps: Deps,
    private readonly delayMs = SNAPSHOT_DELAY_MS,
  ) {}

  /** the room committed a change: the snapshot follows 10 s after the last one */
  committed(sceneId: string) {
    const timer = this.timers.get(sceneId);
    if (timer) {
      clearTimeout(timer);
    }
    const next = setTimeout(() => {
      this.timers.delete(sceneId);
      this.refresh(sceneId).catch((error) => console.error(`[public] ${sceneId}: ${(error as Error).message}`));
    }, this.delayMs);
    next.unref?.();
    this.timers.set(sceneId, next);
  }

  /** written now (link access on), or removed (off, trashed, deleted); the seq written (null: none) */
  refresh(sceneId: string): Promise<number | null> {
    const before = this.writing.get(sceneId) ?? Promise.resolve(null);
    const run = before.catch(() => null).then(() => this.write(sceneId));
    this.writing.set(sceneId, run);
    return run.finally(() => {
      if (this.writing.get(sceneId) === run) {
        this.writing.delete(sceneId);
      }
    });
  }

  private async write(sceneId: string): Promise<number | null> {
    const { sql, rooms, blobs } = this.deps;
    const scene = await sceneById(sql, sceneId);
    if (!scene || !linkReadable(scene)) {
      await blobs.remove(publicKey(sceneId));
      if (scene && scene.public_seq !== null && scene.public_seq !== undefined) {
        await sql`update scenes set public_seq = null where id = ${sceneId}`;
      }
      return null;
    }
    const state = await rooms.get(sceneId).current();
    if (scene.public_seq === state.seq && (await blobs.has(publicKey(sceneId)))) {
      return state.seq;
    }
    const text = sceneJsonOf(state, scene.name, await inlineFilesOf(this.deps, sceneId));
    await blobs.put(publicKey(sceneId), new TextEncoder().encode(text), "application/json");
    await sql`update scenes set public_seq = ${state.seq} where id = ${sceneId}`;
    return state.seq;
  }

  /** the snapshot of a link-readable scene (written now if there is none yet); null: not public */
  async read(sceneId: string): Promise<{ scene: SceneRow; seq: number; bytes: Uint8Array } | null> {
    let scene = await sceneById(this.deps.sql, sceneId);
    if (!scene || !linkReadable(scene)) {
      return null;
    }
    let bytes = scene.public_seq === null || scene.public_seq === undefined ? null : await this.deps.blobs.get(publicKey(sceneId));
    if (!bytes) {
      await this.refresh(sceneId);
      scene = await sceneById(this.deps.sql, sceneId);
      bytes = linkReadable(scene) ? await this.deps.blobs.get(publicKey(sceneId)) : null;
    }
    return bytes && scene && linkReadable(scene) ? { scene, seq: scene.public_seq ?? 0, bytes } : null;
  }

  stop() {
    for (const timer of this.timers.values()) {
      clearTimeout(timer);
    }
    this.timers.clear();
  }
}
