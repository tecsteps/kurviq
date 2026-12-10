// The pure rules of Kurviq cloud sharing in the app (no storage, no network):
// labels, what a role may do in the share dialog, links, the dialog's URL,
// "Shared with me" entries. Tested in ../../test/cloudAccess.test.ts.

export type CloudRole = "owner" | "write" | "comment" | "read";
export type MemberRole = Exclude<CloudRole, "owner">;
export type LinkAccess = "none" | "read" | "comment" | "write";

export const ROLE_LABELS: Record<MemberRole, string> = { read: "Can view", comment: "Can comment", write: "Can edit" };

export const LINK_LABELS: Record<LinkAccess, string> = {
  none: "Only people added",
  read: "Anyone with the link can view",
  comment: "Anyone with the link can comment",
  write: "Anyone with the link can edit",
};

/** what a role may do in the dialog (the server decides; this only hides what it would refuse) */
export const sharingRights = (role: CloudRole, canAdd = true) => ({
  /** add people (Write by their own entry: Read-only and Comment only) */
  add: canAdd && (role === "owner" || role === "write"),
  /** add people who may edit, change or remove anyone, the switches */
  manage: role === "owner",
  roles: (role === "owner" ? ["read", "comment", "write"] : ["read", "comment"]) as MemberRole[],
});

/** a scene's link (it works for everyone it is shared with; the owner's own opens among their scenes) */
export const cloudSceneLink = (origin: string, sceneId: string, name: string, { present = false } = {}) =>
  `${origin}/s/${sceneId}/${encodeURIComponent(name)}${present ? "?present" : ""}`;

/** someone added, as the dialog lists them (addedBy: only the owner gets it) */
export type MemberLine = { email: string; pending: boolean; addedBy?: string | null };

/**
 * The line under someone's name: their address, whether they haven't
 * accepted yet, and (for the owner) who added them when it wasn't the owner,
 * so additions by an editor stay visible after that editor is removed.
 */
export const memberNote = (member: MemberLine, ownerEmail: string) => {
  const parts = [member.email];
  if (member.pending) {
    parts.push("invited, not signed in yet");
  }
  if (member.addedBy && member.addedBy.toLowerCase() !== ownerEmail.toLowerCase()) {
    parts.push(`added by ${member.addedBy}`);
  }
  return parts.join(" · ");
};

export const shareSuffix = "/share";

const SCENE_ID_RE = /^[0-9a-f-]{36}$/;

/** the path without slashes at its end (no regex: nothing to backtrack) */
const withoutTrailingSlashes = (pathname: string) => {
  let end = pathname.length;
  while (end > 0 && pathname[end - 1] === "/") {
    end--;
  }
  return pathname.slice(0, end);
};

/** /s/<sceneId>/<name>/share: a cloud scene's link with its share dialog */
const isCloudLinkShare = (trimmed: string) => {
  const parts = trimmed.split("/");
  return parts.length === 5 && parts[0] === "" && parts[1] === "s" && SCENE_ID_RE.test(parts[2]) && parts[4] === "share";
};

/** the path ends in the share dialog's /share (a scene name never holds a "/") */
export const isShareSuffix = (pathname: string, cloud: boolean) => {
  const trimmed = withoutTrailingSlashes(pathname);
  if (!trimmed.endsWith(shareSuffix) || trimmed.length <= shareSuffix.length + 1) {
    return false;
  }
  return cloud || isCloudLinkShare(trimmed);
};

/** the scene's path without /share, and whether it was there; cloud: this tab's scenes are in Kurviq cloud */
export const splitShare = (pathname: string, cloud: boolean) => {
  if (!isShareSuffix(pathname, cloud)) {
    return { path: pathname, share: false };
  }
  const trimmed = withoutTrailingSlashes(pathname);
  return { path: trimmed.slice(0, -shareSuffix.length), share: true };
};

/** a cloud scene shared with this account, as the scene list shows it (its id where Drive's list has a file id) */
export type SharedCloudEntry = { fileId: string; name: string; owner: string; canEdit: boolean; unread: number };

/** the owner's name, with the unread threads when there are any */
const ownerLine = (owner: string, unread: number) => (unread ? `${owner} · ${unread} unread` : owner);

/** "Shared with me": the cloud scenes others shared with this account, with their unread comment threads */
export const sharedCloudEntries = (
  scenes: Array<{ id: string; name: string; role: CloudRole; owner: { email: string; name: string | null } }>,
  unread: Record<string, number>,
): SharedCloudEntry[] =>
  scenes.map((scene) => ({
    fileId: scene.id,
    name: scene.name,
    owner: ownerLine(scene.owner.name ?? scene.owner.email, unread[scene.id] ?? 0),
    canEdit: scene.role === "write",
    unread: unread[scene.id] ?? 0,
  }));
