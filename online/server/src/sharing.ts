// Sharing a cloud scene (phase 4; concept, "Sharing" and "Comments"):
//
//   GET    /api/scenes/<id>/members          who has access (owner, people added, link access)
//   POST   /api/scenes/<id>/members          {email, role}: add someone (pending until they sign in) or change their role
//   DELETE /api/scenes/<id>/members?email=   remove someone: their open sockets are closed at once
//   PATCH  /api/scenes/<id>/sharing          {linkAccess?, membersEnabled?}: the switches (owner)
//   GET    /api/scenes/<id>/reads            the comment threads I have seen ({threads: {<id>: at}})
//   PUT    /api/scenes/<id>/reads            {threads: {<id>: at}}: seen now (the newer time is kept)
//   GET    /api/scenes/<id>/public           the public snapshot (anyone, signed out too, while link access is on)
//   GET    /api/scenes/unread                unread comment threads per scene ({scenes: {<id>: n}})
//   GET    /api/scenes/drive/<driveFileId>   the link-readable cloud scene imported from that Drive file, or (a cloud
//                                            scene's id) that scene itself (short links)
//   GET    /api/scenes/drive/<driveFileId>/scene  the cloud scene imported from that Drive file (or, a cloud scene's
//                                            id, that scene), for whoever may read it (old /s/<driveFileId>/… links
//                                            and short links lead there); 404 for everyone else
//   GET    /api/scenes/<id>/short-link       {name, role, entry, linkAccess}: its short link kurviq.com/pub/<name> (null: none)
//   PUT    /api/scenes/<id>/short-link       {name}: give it this short link (Can edit by their own entry; its old one is freed)
//   DELETE /api/scenes/<id>/short-link       free its short link (Can edit by their own entry)
//
// Short links are stored with the Drive files' (./pubLinks.ts, the scene's id
// in place of the file id). With SERVER_STATE off the Worker keeps them in D1:
// it asks GET here for the role (the same check) and stores there
// (online/worker/pubStore.ts). A short link opens the scene for those who may
// (members in the editor, others the public snapshot while the link reads it):
// it never shows a private scene.
//
// Every check goes through ./access.ts. No invitation emails are sent
// (open question 2): the owner copies the link.

import { authorKey, threadsOf } from "../../../scenes-mcp/sceneComments.mjs";
import { pubNameProblem } from "../../../scenes-plugin/src/online/pubName";

import { addAction, atLeast } from "./access";
import { refreshRoles, requireUser, sceneFor } from "./api";
import { HttpError, json, readJson } from "./http";
import { claimPubName, CLOUD_ID_RE, pubNameOf, publicCloudScene } from "./pubLinks";
import { accountLimits } from "./rateLimit";
import { inviteeOf, sceneById, userOf } from "./store";

import type { IncomingMessage, ServerResponse } from "node:http";

import type { LinkAccess, Role } from "./access";
import type { Ctx } from "./api";
import type { EdgeIdentity } from "./edge";
import type { PublicSnapshots } from "./publicSnapshot";
import type { SceneRow } from "./store";

/** the sharing routes need the snapshots (./publicSnapshot.ts) next to the API's context */
export type SharingCtx = Ctx & { snapshots: PublicSnapshots };

/** at most this many people per scene (pending invites included) */
export const MAX_MEMBERS = 200;
/** at most this many threads in one "seen" call */
export const MAX_READS = 500;

const EMAIL_RE = /^[^\s@<>(),;:"]{1,64}@[^\s@<>(),;:"]{1,190}\.[^\s@<>(),;:".]{2,63}$/;
const THREAD_RE = /^[A-Za-z0-9_-]{6,40}$/;
const MEMBER_ROLES: ReadonlySet<unknown> = new Set<Role>(["read", "comment", "write"]);
const LINK_ACCESS: ReadonlySet<unknown> = new Set<LinkAccess>(["none", "read", "comment", "write"]);

/** an address as stored and compared: trimmed, lowercased; null: not an address */
export const cleanEmail = (value: unknown): string | null => {
  if (typeof value !== "string") {
    return null;
  }
  const email = value.trim().toLowerCase();
  return EMAIL_RE.test(email) ? email : null;
};

const sceneAllowed = sceneFor;

type MemberRow = { email: string; role: Role; accepted: boolean; name: string | null; avatar: string | null; added_by: string | null; created_at: Date };

const membersOf = (ctx: Ctx, sceneId: string) =>
  ctx.sql<MemberRow[]>`
    select m.email, m.role, m.accepted_at is not null as accepted, u.name, u.avatar, i.email as added_by, m.created_at
      from scene_members m left join users u on u.id = m.user_id left join users i on i.id = m.invited_by
     where m.scene_id = ${sceneId}
     order by m.created_at, m.email`;

/**
 * Someone added, as the dialog shows them: name and picture only once they
 * accepted by their own sign-in (before, only the address: adding an address
 * tells nothing about whether it has an account); who added them for the
 * owner (an editor's additions stay visible after the editor is removed).
 */
export const memberView = (member: MemberRow, ownerView: boolean) => ({
  email: member.email,
  role: member.role,
  name: member.accepted ? member.name : null,
  avatar: member.accepted ? member.avatar : null,
  pending: !member.accepted,
  ...(ownerView ? { addedBy: member.added_by } : {}),
});

/** the dialog's facts; the people added are listed to those who may add people (the owner, Can edit by their own entry) */
const sharingOf = async (ctx: Ctx, scene: SceneRow, role: Role, entry: Role | null) => {
  const [owner] = await ctx.sql<{ email: string; name: string | null; avatar: string | null }[]>`select email, name, avatar from users where id = ${scene.owner_id}`;
  const members = await membersOf(ctx, scene.id);
  return {
    id: scene.id,
    name: scene.name,
    version: String(scene.seq),
    updatedAt: scene.updated_at.toISOString(),
    role,
    linkAccess: scene.link_access,
    membersEnabled: scene.members_enabled !== false,
    owner: { email: owner?.email ?? "", name: owner?.name ?? null, avatar: owner?.avatar ?? null },
    /** may add people (the owner, Can edit by their own entry; not through the link) */
    canAdd: atLeast(entry, "write"),
    members: (atLeast(entry, "write") ? members : []).map((member) => memberView(member, role === "owner")),
  };
};

/** GET /api/scenes/<id>/members */
const listMembers = async (ctx: Ctx, id: EdgeIdentity, res: ServerResponse, sceneId: string) => {
  const me = await requireUser(ctx, id);
  const { scene, role, entry } = await sceneAllowed(ctx, sceneId, me, "members.list");
  json(res, 200, await sharingOf(ctx, scene, role, entry));
};

/** POST /api/scenes/<id>/members {email, role} */
const addMember = async (ctx: Ctx, id: EdgeIdentity, req: IncomingMessage, res: ServerResponse, sceneId: string) => {
  const me = await requireUser(ctx, id);
  const body = await readJson<{ email?: unknown; role?: unknown }>(req);
  const email = cleanEmail(body.email);
  if (!email) {
    throw new HttpError(400, "Not an email address");
  }
  if (!MEMBER_ROLES.has(body.role)) {
    throw new HttpError(400, "role: read, comment or write");
  }
  const memberRole = body.role as Role;
  const { scene, role, entry } = await sceneAllowed(ctx, sceneId, me, addAction(memberRole));
  accountLimits.check("addMember", me.id, "addMemberDay");
  const [owner] = await ctx.sql<{ email: string }[]>`select email from users where id = ${scene.owner_id}`;
  if (owner?.email.toLowerCase() === email) {
    throw new HttpError(400, "That is the scene's owner");
  }
  const [existing] = await ctx.sql<{ role: Role }[]>`select role from scene_members where scene_id = ${scene.id} and lower(email) = ${email}`;
  if (existing && existing.role !== memberRole) {
    await sceneAllowed(ctx, sceneId, me, "members.change"); // someone added already: only the owner changes their role
  }
  if (!existing) {
    const [{ count }] = await ctx.sql<{ count: number }[]>`select count(*)::int as count from scene_members where scene_id = ${scene.id}`;
    if (count >= MAX_MEMBERS) {
      throw new HttpError(413, `A scene can be shared with at most ${MAX_MEMBERS} people`);
    }
  }
  // the account whose current, Google-verified address this is: the entry is theirs now (else when they sign in, ./store.ts userOf),
  // unless it has an entry in the scene already (under its old address: this one stays unbound); the answer is the same either way
  // (pending until their own sign-in accepts it)
  const account = await inviteeOf(ctx.sql, email);
  await ctx.sql`
    insert into scene_members (scene_id, user_id, email, role, invited_by)
    values (${scene.id}, (select ${account}::uuid where not exists (select 1 from scene_members where scene_id = ${scene.id} and user_id = ${account}::uuid)), ${email}, ${memberRole}, ${me.id})
    on conflict (scene_id, lower(email)) do update set role = excluded.role, user_id = coalesce(scene_members.user_id, excluded.user_id)`;
  await refreshRoles(ctx, scene.id);
  json(res, 200, await sharingOf(ctx, (await sceneById(ctx.sql, scene.id)) ?? scene, role, entry));
};

/** DELETE /api/scenes/<id>/members?email= (the owner; or someone removing themselves) */
const removeMember = async (ctx: Ctx, id: EdgeIdentity, res: ServerResponse, url: URL, sceneId: string) => {
  const me = await requireUser(ctx, id);
  const email = cleanEmail(url.searchParams.get("email"));
  if (!email) {
    throw new HttpError(400, "Not an email address");
  }
  const leaving = email === me.email.toLowerCase();
  const { scene, role, entry } = await sceneAllowed(ctx, sceneId, me, leaving ? "members.list" : "members.remove");
  await ctx.sql`delete from scene_members where scene_id = ${scene.id} and lower(email) = ${email}`;
  await refreshRoles(ctx, scene.id);
  json(res, 200, leaving ? { ok: true } : await sharingOf(ctx, scene, role, entry));
};

/** the columns a sharing change sets: only those it names */
export const sharingChangesOf = (body: { linkAccess?: unknown; membersEnabled?: unknown }): { link_access?: LinkAccess; members_enabled?: boolean } => ({
  ...(body.linkAccess === undefined ? {} : { link_access: body.linkAccess as LinkAccess }),
  ...(body.membersEnabled === undefined ? {} : { members_enabled: body.membersEnabled as boolean }),
});

/** PATCH /api/scenes/<id>/sharing {linkAccess?, membersEnabled?} */
const changeSharing = async (ctx: SharingCtx, id: EdgeIdentity, req: IncomingMessage, res: ServerResponse, sceneId: string) => {
  const me = await requireUser(ctx, id);
  const { scene, role, entry } = await sceneAllowed(ctx, sceneId, me, "sharing.change");
  accountLimits.check("sharing", me.id);
  const body = await readJson<{ linkAccess?: unknown; membersEnabled?: unknown }>(req);
  if (body.linkAccess !== undefined && !LINK_ACCESS.has(body.linkAccess)) {
    throw new HttpError(400, "linkAccess: none, read, comment or write");
  }
  if (body.membersEnabled !== undefined && typeof body.membersEnabled !== "boolean") {
    throw new HttpError(400, "membersEnabled: true or false");
  }
  // only the switches asked for: another tab's change of the other one (made meanwhile) stays
  const changes = sharingChangesOf(body);
  if (!Object.keys(changes).length) {
    throw new HttpError(400, "Nothing to change: linkAccess or membersEnabled");
  }
  await ctx.sql`update scenes set ${ctx.sql(changes)} where id = ${scene.id}`;
  await refreshRoles(ctx, scene.id);
  await ctx.snapshots.refresh(scene.id);
  json(res, 200, await sharingOf(ctx, (await sceneById(ctx.sql, scene.id)) ?? scene, role, entry));
};

/** GET /api/scenes/<id>/reads */
const readReads = async (ctx: Ctx, id: EdgeIdentity, res: ServerResponse, sceneId: string) => {
  const me = await requireUser(ctx, id);
  const { scene } = await sceneAllowed(ctx, sceneId, me, "reads.read");
  const rows = await ctx.sql<{ thread_id: string; seen_u: number }[]>`select thread_id, seen_u from comment_reads where user_id = ${me.id} and scene_id = ${scene.id}`;
  json(res, 200, { threads: Object.fromEntries(rows.map((row) => [row.thread_id, row.seen_u])), since: await readsSince(ctx, scene, me.id) });
};

/**
 * Since when the person's unread threads count in a scene (ms; null: not
 * kept, e.g. only through its link): as the scene list's counts
 * (unreadThreads), the same on every device.
 */
const readsSince = async (ctx: Ctx, scene: SceneRow, userId: string): Promise<number | null> => {
  const [row] =
    scene.owner_id === userId
      ? await ctx.sql<{ since: Date }[]>`select created_at as since from users where id = ${userId}`
      : await ctx.sql<{ since: Date }[]>`select created_at as since from scene_members where scene_id = ${scene.id} and user_id = ${userId}`;
  return row ? row.since.getTime() : null;
};

/** the threads of a "seen" call, checked (thread id → time in ms) */
export const readsOf = (value: unknown): Array<[string, number]> => {
  if (!value || typeof value !== "object") {
    return [];
  }
  return Object.entries(value as Record<string, unknown>)
    .filter((entry): entry is [string, number] => THREAD_RE.test(entry[0]) && typeof entry[1] === "number" && Number.isFinite(entry[1]) && entry[1] >= 0)
    .slice(0, MAX_READS)
    .map(([thread, at]) => [thread, Math.floor(at)]);
};

/** the ids of the scene's comment threads now (a "seen" mark is kept only for those) */
const threadIdsOf = async (ctx: Ctx, sceneId: string) => {
  const [row] = await ctx.sql<{ comments: unknown }[]>`select doc -> 'kurviqComments' as comments from scene_docs where scene_id = ${sceneId} order by seq desc limit 1`;
  return new Set((threadsOf(row?.comments ?? []) as Array<{ id: string }>).map((thread) => thread.id));
};

/** PUT /api/scenes/<id>/reads {threads} */
const writeReads = async (ctx: Ctx, id: EdgeIdentity, req: IncomingMessage, res: ServerResponse, sceneId: string) => {
  const me = await requireUser(ctx, id);
  const { scene } = await sceneAllowed(ctx, sceneId, me, "reads.write");
  const body = await readJson<{ threads?: unknown }>(req, 100_000);
  const threads = await threadIdsOf(ctx, scene.id);
  const rows = readsOf(body.threads)
    .filter(([thread]) => threads.has(thread))
    .map(([thread_id, seen_u]) => ({ user_id: me.id, scene_id: scene.id, thread_id, seen_u }));
  if (rows.length) {
    await ctx.sql`
      insert into comment_reads ${ctx.sql(rows, "user_id", "scene_id", "thread_id", "seen_u")}
      on conflict (user_id, scene_id, thread_id) do update set seen_u = greatest(comment_reads.seen_u, excluded.seen_u)`;
  }
  json(res, 200, { ok: true });
};

/**
 * The threads with comments by others newer than what the person has seen
 * (a thread never opened: newer than `since`, when they got access).
 */
export const unreadThreads = (comments: unknown, myKey: string, seen: Map<string, number>, since: number) => {
  let unread = 0;
  for (const thread of threadsOf(comments) as Array<{ id: string; root: any; replies: any[] }>) {
    const others = [thread.root, ...thread.replies].filter((comment) => !comment.gone && comment.by?.key !== myKey);
    const newest = Math.max(0, ...others.map((comment) => Number(comment.at) || 0));
    if (newest > (seen.get(thread.id) ?? since)) {
      unread++;
    }
  }
  return unread;
};

/** GET /api/scenes/unread */
const unreadCounts = async (ctx: Ctx, id: EdgeIdentity, res: ServerResponse) => {
  const me = await requireUser(ctx, id);
  const rows = await ctx.sql<{ id: string; since: Date; comments: unknown }[]>`
    with mine as (
      select s.id, u.created_at as since from scenes s join users u on u.id = s.owner_id where s.owner_id = ${me.id} and s.trashed_at is null
      union all
      select s.id, m.created_at as since from scene_members m join scenes s on s.id = m.scene_id
       where m.user_id = ${me.id} and s.trashed_at is null and s.members_enabled and s.owner_id <> ${me.id}
    )
    select mine.id, mine.since, d.doc -> 'kurviqComments' as comments
      from mine
      join lateral (select doc from scene_docs where scene_id = mine.id order by seq desc limit 1) d on true
     where jsonb_typeof(d.doc -> 'kurviqComments') = 'array' and jsonb_array_length(d.doc -> 'kurviqComments') > 0`;
  const reads = await ctx.sql<{ scene_id: string; thread_id: string; seen_u: number }[]>`select scene_id, thread_id, seen_u from comment_reads where user_id = ${me.id}`;
  const seenBy = new Map<string, Map<string, number>>();
  for (const row of reads) {
    const seen = seenBy.get(row.scene_id) ?? new Map<string, number>();
    seen.set(row.thread_id, row.seen_u);
    seenBy.set(row.scene_id, seen);
  }
  const key = await authorKey(me.email);
  const scenes: Record<string, number> = {};
  for (const row of rows) {
    const count = unreadThreads(row.comments, key, seenBy.get(row.id) ?? new Map(), row.since.getTime());
    if (count) {
      scenes[row.id] = count;
    }
  }
  json(res, 200, { scenes });
};

/** GET /api/scenes/<id>/public: the snapshot, cacheable for 60 s */
const publicSnapshot = async (ctx: SharingCtx, res: ServerResponse, sceneId: string) => {
  const snapshot = await ctx.snapshots.read(sceneId);
  if (!snapshot) {
    throw new HttpError(404, "This scene is not shared with a link");
  }
  res.writeHead(200, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "public, max-age=60",
    "X-Kurviq-Version": String(snapshot.seq),
    "X-Kurviq-Name": encodeURIComponent(snapshot.scene.name),
    "X-Content-Type-Options": "nosniff",
  });
  res.end(Buffer.from(snapshot.bytes));
};

const DRIVE_ID_RE = /^[\w-]{10,200}$/;

/** GET /api/scenes/drive/<driveFileId>: the cloud scene imported from it (or, a cloud id, that scene), if anyone with the link may read it */
const importedPublic = async (ctx: Ctx, res: ServerResponse, driveFileId: string) => {
  if (!DRIVE_ID_RE.test(driveFileId)) {
    throw new HttpError(404, "Not found");
  }
  const scene = await publicCloudScene(ctx.sql, driveFileId);
  if (!scene) {
    throw new HttpError(404, "No public cloud scene for this file");
  }
  json(res, 200, scene);
};

/**
 * GET /api/scenes/drive/<driveFileId>/scene: the cloud scene its owner
 * imported from that Drive file (concept, "Import": old /s/<driveFileId>/…
 * links lead to it), {id, name}, for whoever may read it now: the owner,
 * people added, anyone through the link access. Not imported, in the trash,
 * or not readable by me: the same 404, so no one without access learns the
 * scene's id or name, or that it exists.
 */
const importedScene = async (ctx: Ctx, id: EdgeIdentity, res: ServerResponse, driveFileId: string) => {
  const none = new HttpError(404, "No cloud scene for this file");
  if (!DRIVE_ID_RE.test(driveFileId)) {
    throw none;
  }
  // a cloud scene's own id (a short link of a scene only its people may open, online/worker/shared.ts): itself
  const [row] = CLOUD_ID_RE.test(driveFileId)
    ? [{ scene_id: driveFileId }]
    : await ctx.sql<{ scene_id: string }[]>`select scene_id from drive_files where drive_file_id = ${driveFileId} and role = 'import'`;
  if (!row) {
    throw none;
  }
  const me = id.user ? await userOf(ctx.sql, id.user) : null;
  const found = await sceneFor(ctx, row.scene_id, me, "scene.read").catch((error: unknown) => {
    if (error instanceof HttpError) {
      return null; // no access: answered as if there were no such scene
    }
    throw error;
  });
  if (!found || found.scene.trashed_at) {
    throw none;
  }
  json(res, 200, { id: found.scene.id, name: found.scene.name });
};

/** GET /api/scenes/<id>/short-link: its short name, my role, the link access */
const readShortLink = async (ctx: Ctx, id: EdgeIdentity, res: ServerResponse, sceneId: string) => {
  const me = await requireUser(ctx, id);
  const { scene, role, entry } = await sceneAllowed(ctx, sceneId, me, "shortLink.read");
  // entry: the role through their own entry (changing the short link needs Can edit by it; the Worker checks it with D1)
  json(res, 200, { name: await pubNameOf(ctx.sql, scene.id), role, entry, linkAccess: scene.link_access });
};

/** PUT /api/scenes/<id>/short-link {name}: claimed for the scene (its old one freed) */
const claimShortLink = async (ctx: Ctx, id: EdgeIdentity, req: IncomingMessage, res: ServerResponse, sceneId: string) => {
  const me = await requireUser(ctx, id);
  const { scene } = await sceneAllowed(ctx, sceneId, me, "shortLink.change");
  const body = await readJson<{ name?: unknown }>(req, 2_000);
  const wanted = typeof body.name === "string" ? body.name : "";
  const problem = pubNameProblem(wanted);
  if (problem) {
    throw new HttpError(400, problem);
  }
  accountLimits.check("sharing", me.id);
  if ((await claimPubName(ctx.sql, scene.id, wanted)) === "taken") {
    throw new HttpError(409, `kurviq.com/pub/${wanted} is already taken`);
  }
  json(res, 200, { name: wanted });
};

/** DELETE /api/scenes/<id>/short-link: freed */
const freeShortLink = async (ctx: Ctx, id: EdgeIdentity, res: ServerResponse, sceneId: string) => {
  const me = await requireUser(ctx, id);
  const { scene } = await sceneAllowed(ctx, sceneId, me, "shortLink.change");
  await ctx.sql`delete from pub_links where file_id = ${scene.id}`;
  json(res, 200, { name: null });
};

const SCENE_ROUTE = /^\/api\/scenes\/([0-9a-f-]{36})\/(members|sharing|reads|public|short-link)\/?$/;
const DRIVE_ROUTE = /^\/api\/scenes\/drive\/([^/]+)(\/scene)?$/;

type Handler = (ctx: SharingCtx, id: EdgeIdentity, req: IncomingMessage, res: ServerResponse, url: URL, sceneId: string) => Promise<void>;

const SCENE_HANDLERS: Record<string, Partial<Record<string, Handler>>> = {
  members: {
    GET: (ctx, id, _req, res, _url, sceneId) => listMembers(ctx, id, res, sceneId),
    POST: (ctx, id, req, res, _url, sceneId) => addMember(ctx, id, req, res, sceneId),
    DELETE: (ctx, id, _req, res, url, sceneId) => removeMember(ctx, id, res, url, sceneId),
  },
  sharing: { PATCH: (ctx, id, req, res, _url, sceneId) => changeSharing(ctx, id, req, res, sceneId) },
  reads: {
    GET: (ctx, id, _req, res, _url, sceneId) => readReads(ctx, id, res, sceneId),
    PUT: (ctx, id, req, res, _url, sceneId) => writeReads(ctx, id, req, res, sceneId),
  },
  public: { GET: (ctx, _id, _req, res, _url, sceneId) => publicSnapshot(ctx, res, sceneId) },
  "short-link": {
    GET: (ctx, id, _req, res, _url, sceneId) => readShortLink(ctx, id, res, sceneId),
    PUT: (ctx, id, req, res, _url, sceneId) => claimShortLink(ctx, id, req, res, sceneId),
    DELETE: (ctx, id, _req, res, _url, sceneId) => freeShortLink(ctx, id, res, sceneId),
  },
};

export const handleSharing = async (ctx: SharingCtx, id: EdgeIdentity, req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> => {
  const method = req.method ?? "GET";
  if (url.pathname === "/api/scenes/unread") {
    if (method !== "GET") {
      throw new HttpError(405, "Not allowed");
    }
    await unreadCounts(ctx, id, res);
    return true;
  }
  const drive = DRIVE_ROUTE.exec(url.pathname);
  if (drive) {
    if (method !== "GET") {
      throw new HttpError(405, "Not allowed");
    }
    await (drive[2] ? importedScene(ctx, id, res, drive[1]) : importedPublic(ctx, res, drive[1]));
    return true;
  }
  const match = SCENE_ROUTE.exec(url.pathname);
  if (!match) {
    return false;
  }
  const handler = SCENE_HANDLERS[match[2]]?.[method];
  if (!handler) {
    throw new HttpError(405, "Not allowed");
  }
  await handler(ctx, id, req, res, url, match[1]);
  return true;
};
