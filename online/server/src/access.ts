// Who may do what with a cloud scene: the one place that decides
// (specs/2026-12-10-cloud-scenes-concept.html, "Permissions" and "Security").
// Every route of the scene API (./api.ts, ./sharing.ts) and the room for every
// message kind (./live.ts, ./room/room.ts) ask `allowed` here; the permission
// matrix test (scenes-plugin/test/cloudAccess.test.ts, and over HTTP
// online/server/test/permissions.mjs) checks every role against every action.
//
// A person's role is the higher of their own entry (added by email, while the
// owner keeps added people switched on) and the scene's link access; signed
// out, the link gives at most Read-only. The owner always has everything; a
// scene in the trash is the owner's only.

import type { Sql } from "./db";
import type { LinkAccess, Role, SceneRow } from "./store";

export type { LinkAccess, Role };

const RANK: Record<Role, number> = { read: 1, comment: 2, write: 3, owner: 4 };

export const atLeast = (role: Role | null | undefined, needed: Role) => !!role && RANK[role] >= RANK[needed];

export const higherRole = (a: Role | null, b: Role | null): Role | null => {
  if (!a) return b;
  if (!b) return a;
  return RANK[a] >= RANK[b] ? a : b;
};

/** what the link gives: signed out never more than read */
export const linkRole = (link: LinkAccess, signedIn: boolean): Role | null => {
  if (link === "none") {
    return null;
  }
  return signedIn ? link : "read";
};

/** what decides a role, without the database: the scene's settings, who asks, their own entry */
export type RoleFacts = {
  ownerId: string;
  linkAccess: LinkAccess;
  membersEnabled: boolean;
  trashed: boolean;
  /** null: signed out */
  userId: string | null;
  /** their entry's role (null: none, or removed) */
  memberRole: Role | null;
};

/** a person's role in a scene (null: no access at all) */
export const effectiveRole = ({ ownerId, linkAccess, membersEnabled, trashed, userId, memberRole }: RoleFacts): Role | null => {
  if (userId !== null && userId === ownerId) {
    return "owner";
  }
  if (trashed) {
    return null;
  }
  const member = userId !== null && membersEnabled ? memberRole : null;
  return higherRole(member, linkRole(linkAccess, userId !== null));
};

/** a member's role as stored (null: no entry) */
export const memberRoleOf = async (sql: Sql, sceneId: string, userId: string): Promise<Role | null> => {
  const [row] = await sql<{ role: Role }[]>`select role from scene_members where scene_id = ${sceneId} and user_id = ${userId}`;
  return row?.role ?? null;
};

/**
 * The role a person has through being added by email (or owning the scene),
 * not through the link: adding people needs it (a link-only editor could
 * otherwise add themselves, or another account, and keep access after the
 * link is turned off).
 */
export const entryRole = ({ ownerId, membersEnabled, trashed, userId, memberRole }: RoleFacts): Role | null => {
  if (userId !== null && userId === ownerId) {
    return "owner";
  }
  return userId !== null && membersEnabled && !trashed ? memberRole : null;
};

/** a person's role in a scene and the part of it that comes from their own entry (both null: no access) */
export const accessOf = async (sql: Sql, scene: SceneRow, userId: string | null): Promise<{ role: Role | null; entry: Role | null }> => {
  const memberRole = userId && userId !== scene.owner_id && !scene.trashed_at ? await memberRoleOf(sql, scene.id, userId) : null;
  const facts: RoleFacts = {
    ownerId: scene.owner_id,
    linkAccess: scene.link_access,
    membersEnabled: scene.members_enabled !== false,
    trashed: !!scene.trashed_at,
    userId,
    memberRole,
  };
  return { role: effectiveRole(facts), entry: entryRole(facts) };
};

/** a person's role in a scene (null: no access) */
export const roleOf = async (sql: Sql, scene: SceneRow, userId: string | null): Promise<Role | null> => (await accessOf(sql, scene, userId)).role;

/**
 * Everything one can do with a scene: the API's routes and the room's
 * message kinds. The permission matrix covers each of them.
 */
export const ACTIONS = {
  // the scene API (./api.ts)
  "scene.read": { needs: "read", what: "GET /api/scenes/<id>: the scene" },
  "scene.readVersion": { needs: "write", what: "GET /api/scenes/<id>?version=: an older version" },
  "scene.save": { needs: "comment", what: "PUT /api/scenes/<id>: a whole save (a commenter's: only its comments)" },
  "scene.rename": { needs: "write", what: "PATCH /api/scenes/<id> {name}" },
  "scene.linkAccess": { needs: "owner", what: "PATCH /api/scenes/<id> {linkAccess}" },
  "scene.restore": { needs: "owner", what: "PATCH /api/scenes/<id> {trashed: false}" },
  "scene.trash": { needs: "owner", what: "DELETE /api/scenes/<id>" },
  "scene.delete": { needs: "owner", what: "DELETE /api/scenes/<id>?forever=1" },
  "scene.history": { needs: "write", what: "GET /api/scenes/<id>/history" },
  "scene.changes": { needs: "write", what: "GET /api/scenes/<id>/changes" },
  "scene.agentVersion": { needs: "write", what: "GET /api/scenes/<id>/agent-version" },
  "image.read": { needs: "read", what: "GET /api/scenes/<id>/files/<fileId>" },
  "image.write": { needs: "write", what: "PUT /api/scenes/<id>/files/<fileId>" },
  // sharing (./sharing.ts)
  "members.list": { needs: "read", what: "GET /api/scenes/<id>/members (who has access)", signedIn: true },
  "members.addLimited": { needs: "write", what: "POST /api/scenes/<id>/members {email, role: read | comment} (Can edit through their own entry, not the link)", signedIn: true, byEntry: true },
  "members.addWrite": { needs: "owner", what: "POST /api/scenes/<id>/members {email, role: write}", signedIn: true },
  "members.change": { needs: "owner", what: "POST /api/scenes/<id>/members: another role for someone added", signedIn: true },
  "members.remove": { needs: "owner", what: "DELETE /api/scenes/<id>/members?email=", signedIn: true },
  "sharing.change": { needs: "owner", what: "PATCH /api/scenes/<id>/sharing {linkAccess, membersEnabled}", signedIn: true },
  "reads.read": { needs: "read", what: "GET /api/scenes/<id>/reads (comments seen)", signedIn: true },
  "reads.write": { needs: "read", what: "PUT /api/scenes/<id>/reads", signedIn: true },
  "public.read": { needs: "link", what: "GET /api/scenes/<id>/public (the public snapshot, also signed out)" },
  "shortLink.read": { needs: "read", what: "GET /api/scenes/<id>/short-link (its kurviq.com/pub/<name>, my role, the link access)", signedIn: true },
  // by entry: a name claimed through the link (a link editor) would stay theirs after the link is off
  "shortLink.change": { needs: "write", what: "PUT / DELETE /api/scenes/<id>/short-link {name}: claim or free its short link (Can edit through their own entry, not the link)", signedIn: true, byEntry: true },
  // the room (./live.ts): the socket, then each message kind
  "live.join": { needs: "read", what: "GET /api/scenes/<id>/live (WebSocket)", signedIn: true },
  "msg.update": { needs: "write", what: "update: elements and settings", signedIn: true },
  "msg.comment": { needs: "comment", what: "update with comments only (own comments, own threads; editors all)", signedIn: true },
  "msg.preview": { needs: "write", what: "preview: unsaved strokes", signedIn: true },
  "msg.pointer": { needs: "read", what: "pointer, laser", signedIn: true },
  "msg.selection": { needs: "read", what: "selection", signedIn: true },
  "msg.state": { needs: "read", what: "state: active, idle, away", signedIn: true },
  "msg.viewport": { needs: "read", what: "viewport (for followers)", signedIn: true },
  "msg.ping": { needs: "read", what: "ping", signedIn: true },
} as const satisfies Record<string, { needs: Role | "link"; what: string; signedIn?: boolean; byEntry?: boolean }>;

export type Action = keyof typeof ACTIONS;

export const ACTION_NAMES = Object.keys(ACTIONS) as Action[];

/**
 * Who asks: their role in the scene (null: none) and whether they are signed
 * in; link: the scene's link access; entry: the role from their own entry
 * (`entryRole`; missing: none).
 */
export type Actor = { role: Role | null; signedIn: boolean; link?: LinkAccess; entry?: Role | null };

/** may this person do this? */
export const allowed = ({ role, signedIn, link = "none", entry = null }: Actor, action: Action): boolean => {
  const rule: { needs: Role | "link"; signedIn?: boolean; byEntry?: boolean } = ACTIONS[action];
  if (rule.signedIn && !signedIn) {
    return false;
  }
  if (rule.needs === "link") {
    // the public snapshot: for scenes anyone with the link may read
    return link !== "none";
  }
  return atLeast(role, rule.needs) && (!rule.byEntry || atLeast(entry, rule.needs));
};

/** the role a member may be given by someone with `role` (write: Read-only and Comment only) */
export const addAction = (memberRole: Role): Action => (memberRole === "write" ? "members.addWrite" : "members.addLimited");

/** the message kind of a room message, as an action (null: not one the room takes) */
export const messageAction = (type: unknown): Action | null => {
  switch (type) {
    case "update":
      return "msg.update";
    case "preview":
      return "msg.preview";
    case "pointer":
      return "msg.pointer";
    case "selection":
      return "msg.selection";
    case "state":
      return "msg.state";
    case "viewport":
      return "msg.viewport";
    case "ping":
      return "msg.ping";
    default:
      return null;
  }
};

/** the refusal for a role that may not do something (the client reads `readOnly`) */
export const refusalOf = (role: Role | null, action: Action): { status: number; message: string; readOnly?: boolean } => {
  if (!role && action !== "public.read") {
    return { status: 404, message: "Scene not found" };
  }
  const needs = (ACTIONS[action] as { needs: Role | "link" }).needs;
  if (needs === "owner") {
    return { status: 403, message: "Only the scene's owner can do this" };
  }
  if (needs === "link") {
    return { status: 404, message: "This scene is not shared with a link" };
  }
  if ((ACTIONS[action] as { byEntry?: boolean }).byEntry && atLeast(role, needs)) {
    const what = action === "shortLink.change" ? "change its short link" : "add people";
    return { status: 403, message: `Only the owner and people the owner added with edit access can ${what}` };
  }
  return { status: 403, message: role === "read" ? "You have read-only access to this scene" : "You can't change this scene", readOnly: true };
};
