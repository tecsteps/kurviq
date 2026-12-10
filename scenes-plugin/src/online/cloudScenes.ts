// The agents' way to Kurviq cloud scenes: the same calls as driveScenes
// (./drive.ts) for the tab's scenes server (./tabServer.ts) and agent edits
// (../cowork.ts), over the cloud home (../homes/cloud.ts). Versions are the
// scenes' sequence numbers; they travel in the fields named md5 (the wire's
// word for "a version" since Drive).

import { cloudHome } from "../homes/cloud";
import { currentSpace } from "../storage";
import { isCloudSpace } from "../spaces";

import { connection, driveScenes, prepareSceneSave } from "./drive";

import type { RemoteInfo, RemoteScene } from "../api";

export const cloudScenes = {
  list: async (refresh = false): Promise<{ scenes: RemoteScene[]; remote: RemoteInfo }> => {
    const listing = await cloudHome.list(refresh);
    return {
      scenes: listing.scenes.map((scene) => ({ name: scene.name, md5: scene.version, updatedAt: scene.updatedAt, ...(scene.public ? { public: true } : {}) })),
      remote: { online: listing.status.online, lastFetchAt: listing.status.lastFetchAt, lastError: listing.status.lastError, readOnly: listing.status.readOnly ?? null },
    };
  },

  load: async (name: string, version?: string) => {
    const content = await cloudHome.load(name, version);
    return { json: content.json, md5: content.version };
  },

  save: async (name: string, given: string, base?: string, source?: string) => {
    const json = await prepareSceneSave(name, given, source);
    const saved = await cloudHome.save(name, json, base, source);
    return { md5: saved.version, driveRevision: null as string | null, changed: saved.changed };
  },

  remove: async (name: string, base?: string | null) => {
    await cloudHome.remove(name, base ?? undefined);
    return { md5: null };
  },

  rename: async (from: string, to: string) => {
    const renamed = await cloudHome.rename(from, to);
    return { md5: renamed.version, driveRevision: null as string | null };
  },

  agentVersion: async (name: string) => {
    const version = await cloudHome.agentVersion(name);
    return version ? { md5: version.version, driveRevision: null as string | null, at: version.at } : null;
  },
};

/** this tab's scenes in Kurviq cloud ("c:" space) */
export const inCloud = isCloudSpace(currentSpace);

/** the remote scenes of this tab's space, for agents: Kurviq cloud or Google Drive */
export const remoteScenes: Pick<typeof cloudScenes, keyof typeof cloudScenes> = inCloud ? cloudScenes : driveScenes;

/** the remote scenes can be used now: signed in with this space's account (cloud), or Drive connected */
export const remoteActive = () => connection.remoteActive();
