// The public snapshot of a scene that anyone with the link may read
// (concept, "Sharing"): the scene file (images inline, as the viewer reads a
// Drive file) in R2 under pub/<sceneId>.json, written by the room 10 s after
// its last commit (debounced, at least once a minute while it is edited
// without a pause) while the scene's link access isn't "none".
// Signed-out viewers read it through GET /api/scenes/<id>/public, which the
// Worker caches for 60 s: guests never hold a socket. Turning link access off,
// trashing or deleting the scene removes it at once.

import { oneAtATime } from "./http";
import { servedSceneFile } from "./sceneFile";
import { sceneById } from "./store";

import type { Sql } from "./db";
import type { BlobStore } from "./r2";
import type { Rooms } from "./room/rooms";
import type { SceneRow } from "./store";

/** after the last commit, the snapshot waits this long (more changes push it back) */
export const SNAPSHOT_DELAY_MS = 10_000;

/** a scene edited without a pause of SNAPSHOT_DELAY_MS still gets a new snapshot this often */
export const SNAPSHOT_MAX_WAIT_MS = 60_000;

/** public_seq while a first snapshot is being written (it may be in R2): removed like a written one */
export const UNSURE_SEQ = -1;

export const publicKey = (sceneId: string) => `pub/${sceneId}.json`;

/** the scene can be read by anyone with the link */
export const linkReadable = (scene: SceneRow | null): boolean => !!scene && !scene.trashed_at && scene.link_access !== "none";

type Deps = { sql: Sql; rooms: Rooms; blobs: BlobStore };

export class PublicSnapshots {
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  /** one write per scene at a time (a later call waits for it) */
  private readonly oneWrite = oneAtATime();
  /** since when a scene's pending snapshot has waited (a scene edited without a pause still gets one every maxWaitMs) */
  private readonly waitingSince = new Map<string, number>();

  constructor(
    private readonly deps: Deps,
    private readonly delayMs = SNAPSHOT_DELAY_MS,
    private readonly maxWaitMs = SNAPSHOT_MAX_WAIT_MS,
  ) {}

  /** the room committed a change: the snapshot follows 10 s after the last one, at the latest maxWaitMs after the first */
  committed(sceneId: string) {
    const timer = this.timers.get(sceneId);
    if (timer) {
      clearTimeout(timer);
    }
    const now = Date.now();
    const since = this.waitingSince.get(sceneId) ?? now;
    this.waitingSince.set(sceneId, since);
    const next = setTimeout(
      () => {
        this.timers.delete(sceneId);
        this.waitingSince.delete(sceneId);
        this.refresh(sceneId).catch((error) => console.error(`[public] ${sceneId}: ${(error as Error).message}`));
      },
      Math.max(0, Math.min(this.delayMs, since + this.maxWaitMs - now)),
    );
    next.unref?.();
    this.timers.set(sceneId, next);
  }

  /** written now (link access on), or removed (off, trashed, deleted); the seq written (null: none) */
  refresh(sceneId: string): Promise<number | null> {
    return this.oneWrite(sceneId, () => this.write(sceneId));
  }

  private async write(sceneId: string): Promise<number | null> {
    const { sql, rooms, blobs } = this.deps;
    const scene = await sceneById(sql, sceneId);
    if (!scene || !linkReadable(scene)) {
      // public_seq not null: a snapshot was written, or a write was begun (UNSURE_SEQ); a scene that never had one
      // costs no request to R2 (a deleted one: removed, just in case)
      const had = scene?.public_seq !== null && scene?.public_seq !== undefined;
      if (!scene || had) {
        await blobs.remove(publicKey(sceneId));
      }
      if (had) {
        await sql`update scenes set public_seq = null where id = ${sceneId}`;
      }
      return null;
    }
    const state = await rooms.get(sceneId).current();
    if (scene.public_seq === state.seq && (await blobs.has(publicKey(sceneId)))) {
      return state.seq;
    }
    const text = await servedSceneFile(this.deps, sceneId, state, scene.name);
    // noted before the object is written: if the write lands but its seq isn't noted, the removal still knows of it
    await sql`update scenes set public_seq = ${UNSURE_SEQ} where id = ${sceneId} and public_seq is null`;
    await blobs.put(publicKey(sceneId), new TextEncoder().encode(text), "application/json");
    const noted = await sql`update scenes set public_seq = ${state.seq} where id = ${sceneId} returning id`;
    if (!noted.length) {
      // the scene was deleted (its account too) while this was written: the object goes with it
      await blobs.remove(publicKey(sceneId));
      return null;
    }
    return state.seq;
  }

  /**
   * A scene's snapshot removed (its scene deleted, e.g. with its account),
   * after any write of it under way: in the same line as the writes, so an
   * earlier write can't land after the removal.
   */
  removeSnapshot(sceneId: string): Promise<void> {
    const timer = this.timers.get(sceneId);
    if (timer) {
      clearTimeout(timer);
      this.timers.delete(sceneId);
      this.waitingSince.delete(sceneId);
    }
    return this.oneWrite(sceneId, () => this.deps.blobs.remove(publicKey(sceneId)));
  }

  /**
   * The snapshot of a link-readable scene; null: not public. Written now if
   * there is none yet, or if it is behind the scene with no write on its way
   * (a restart dropped the timer, or the last write failed); if that write
   * fails, the older snapshot is served.
   */
  async read(sceneId: string): Promise<{ scene: SceneRow; seq: number; bytes: Uint8Array } | null> {
    let scene = await sceneById(this.deps.sql, sceneId);
    if (!scene || !linkReadable(scene)) {
      return null;
    }
    let bytes = scene.public_seq === null || scene.public_seq === undefined ? null : await this.deps.blobs.get(publicKey(sceneId));
    const stale = !!bytes && scene.public_seq !== scene.seq && !this.timers.has(sceneId);
    if (!bytes || stale) {
      await this.refresh(sceneId).catch((error) => {
        if (!stale) {
          throw error;
        }
        console.error(`[public] ${sceneId}: ${(error as Error).message}`);
      });
      scene = await sceneById(this.deps.sql, sceneId);
      bytes = linkReadable(scene) ? await this.deps.blobs.get(publicKey(sceneId)) : null;
    }
    return bytes && scene && linkReadable(scene) ? { scene, seq: Math.max(0, scene.public_seq ?? 0), bytes } : null;
  }

  stop() {
    for (const timer of this.timers.values()) {
      clearTimeout(timer);
    }
    this.timers.clear();
    this.waitingSince.clear();
  }
}
