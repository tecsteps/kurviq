// Sharing a Kurviq cloud scene from the app: the server's sharing routes
// (online/server/src/sharing.ts). Pure fetch helpers; the dialog is
// ./cloudShareUI.tsx.

import { spaceAccountOf } from "../spaces";
import { currentSpace } from "../storage";

import { readsAnswer } from "../comments/cloudReads";

import type { CloudRole, LinkAccess, MemberRole } from "./cloudShareRules";

export type { CloudRole, LinkAccess, MemberRole } from "./cloudShareRules";
export { LINK_LABELS, ROLE_LABELS, cloudSceneLink, memberNote, sharedCloudEntries, sharingRights } from "./cloudShareRules";

/** pending: not accepted by their own sign-in yet (no name or picture before); addedBy: who added them (the owner only gets it) */
export type CloudMember = { email: string; role: MemberRole; name: string | null; avatar: string | null; pending: boolean; addedBy?: string | null };

export type CloudSharing = {
  id: string;
  name: string;
  version: string;
  /** the asking person's role */
  role: CloudRole;
  linkAccess: LinkAccess;
  /** false: the people added have no access (switched off by the owner) */
  membersEnabled: boolean;
  owner: { email: string; name: string | null; avatar: string | null };
  /** may add people: the owner, or Can edit by their own entry (a role through the link may not) */
  canAdd?: boolean;
  /** only for those who may add people */
  members: CloudMember[];
};

export type CloudShortLink = { name: string | null; role: CloudRole; linkAccess: LinkAccess };

type Fetch = typeof fetch;

const request = async <T>(path: string, init: RequestInit = {}, fetchImpl: Fetch = (...args) => fetch(...args)): Promise<T> => {
  const account = spaceAccountOf(currentSpace);
  const res = await fetchImpl(path, {
    credentials: "same-origin",
    ...init,
    headers: { ...(init.body ? { "Content-Type": "application/json" } : {}), ...(account ? { "X-Kurviq-Account": account } : {}), ...init.headers },
  });
  const body = (await res.json().catch(() => ({}))) as T & { error?: string };
  if (!res.ok) {
    throw Object.assign(new Error(body.error ?? `Kurviq's server answered ${res.status}`), { status: res.status });
  }
  return body;
};

const base = (sceneId: string) => `/api/scenes/${sceneId}`;

export const cloudSharing = {
  of: (sceneId: string, fetchImpl?: Fetch) => request<CloudSharing>(`${base(sceneId)}/members`, {}, fetchImpl),
  add: (sceneId: string, email: string, role: MemberRole, fetchImpl?: Fetch) =>
    request<CloudSharing>(`${base(sceneId)}/members`, { method: "POST", body: JSON.stringify({ email, role }) }, fetchImpl),
  remove: (sceneId: string, email: string, fetchImpl?: Fetch) =>
    request<CloudSharing>(`${base(sceneId)}/members?email=${encodeURIComponent(email)}`, { method: "DELETE" }, fetchImpl),
  set: (sceneId: string, change: { linkAccess?: LinkAccess; membersEnabled?: boolean }, fetchImpl?: Fetch) =>
    request<CloudSharing>(`${base(sceneId)}/sharing`, { method: "PATCH", body: JSON.stringify(change) }, fetchImpl),
  /** the comment threads seen (thread id → time of its newest comment seen), and since when unread ones count (null: not kept) */
  reads: async (sceneId: string, fetchImpl?: Fetch) => readsAnswer(await request<{ threads?: unknown; since?: unknown }>(`${base(sceneId)}/reads`, {}, fetchImpl)),
  markRead: (sceneId: string, threads: Record<string, number>, fetchImpl?: Fetch) =>
    request<{ ok: true }>(`${base(sceneId)}/reads`, { method: "PUT", body: JSON.stringify({ threads }) }, fetchImpl),
  /** its short link kurviq.com/pub/<name> (null: none), the asking person's role, the link access */
  shortLink: (sceneId: string, fetchImpl?: Fetch) => request<CloudShortLink>(`${base(sceneId)}/short-link`, {}, fetchImpl),
  /** claim a short name for the scene (Can edit; its old one is freed), or (null) free it */
  setShortLink: (sceneId: string, name: string | null, fetchImpl?: Fetch) =>
    request<{ name: string | null }>(
      `${base(sceneId)}/short-link`,
      name === null ? { method: "DELETE" } : { method: "PUT", body: JSON.stringify({ name }) },
      fetchImpl,
    ),
  /** unread comment threads per scene id */
  unread: async (fetchImpl?: Fetch) => (await request<{ scenes: Record<string, number> }>("/api/scenes/unread", {}, fetchImpl)).scenes,
};
