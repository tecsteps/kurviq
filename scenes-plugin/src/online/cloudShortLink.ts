// The agents' short_link for Kurviq cloud scenes (../live.ts commandShortLink
// asks Drive for a Drive scene's): the scene's long link /s/<id>/<name>, its
// optional short link kurviq.com/pub/<name> (stored with the Drive files'
// short links, online/server/src/sharing.ts), and who may open them. The
// server decides: a short link needs Can edit, the link access the owner. A
// short link never opens a private scene to anyone the scene isn't shared with.

import { cloudSceneLink } from "./cloudShareRules";

import type { CloudRole, LinkAccess } from "./cloudShareRules";
import type { CloudShortLink } from "./cloudSharing";

/** short_link's generalAccess (Drive's words, the tool's schema) */
export type GeneralAccess = "restricted" | "reader" | "writer";

/** generalAccess as a cloud scene's link access */
export const LINK_ACCESS_OF: Record<GeneralAccess, LinkAccess> = { restricted: "none", reader: "read", writer: "write" };

/** a cloud scene's link access in the tool's words */
const GENERAL_ACCESS_OF: Record<LinkAccess, string> = { none: "restricted", read: "reader", comment: "commenter", write: "writer" };

export type ShortLinkCommand = { name: string; shortName?: string | null; access?: GeneralAccess };

/** what the tool answers (pure, from what the server said) */
export const cloudShortLinkAnswer = (args: { origin: string; sceneId: string; scene: string; short: string | null; linkAccess: LinkAccess; role: CloudRole }) => {
  const longLink = cloudSceneLink(args.origin, args.sceneId, args.scene);
  const shortLink = args.short ? `${args.origin}/pub/${args.short}` : null;
  return {
    scene: args.scene,
    shortLink,
    longLink,
    presentLink: `${shortLink ?? longLink}?present`,
    generalAccess: GENERAL_ACCESS_OF[args.linkAccess],
    yourRole: args.role,
    ...(args.linkAccess === "none"
      ? { note: "Only people the scene is shared with can open these links (signed in). For everyone: generalAccess \"reader\", only if the user wants it public (the scene's owner can)." }
      : {}),
  };
};

export type CloudShortLinkDeps = {
  /** the cloud scene's id (null: not in the cloud yet) */
  idOf(name: string): Promise<string | null>;
  /** what waits goes to the cloud (a new scene is made there) */
  flush(name: string): Promise<unknown>;
  isLocalOnly(name: string): boolean;
  setLinkAccess(sceneId: string, linkAccess: LinkAccess): Promise<unknown>;
  shortLink(sceneId: string): Promise<CloudShortLink>;
  setShortLink(sceneId: string, name: string | null): Promise<{ name: string | null }>;
  origin: string;
};

/** the cloud scene's id: it goes to the cloud first if it isn't there yet */
const sceneIdOf = async (name: string, deps: CloudShortLinkDeps) => {
  if (deps.isLocalOnly(name)) {
    throw new Error(`"${name}" is kept in this browser only: it has no link (move it to Kurviq cloud first)`);
  }
  const known = await deps.idOf(name);
  if (known) {
    return known;
  }
  await deps.flush(name);
  const id = await deps.idOf(name);
  if (!id) {
    throw new Error(`"${name}" is not in Kurviq cloud yet: try again once it is saved`);
  }
  return id;
};

/** short_link on a cloud scene: change what the command asks (the server checks the role), then the links */
export const cloudShortLink = async (command: ShortLinkCommand, deps: CloudShortLinkDeps) => {
  const sceneId = await sceneIdOf(command.name, deps);
  if (command.access) {
    await deps.setLinkAccess(sceneId, LINK_ACCESS_OF[command.access]);
  }
  const before = await deps.shortLink(sceneId);
  let short = before.name;
  if (command.shortName === null && before.name) {
    short = (await deps.setShortLink(sceneId, null)).name;
  } else if (command.shortName && command.shortName !== before.name) {
    short = (await deps.setShortLink(sceneId, command.shortName)).name;
  }
  return cloudShortLinkAnswer({ origin: deps.origin, sceneId, scene: command.name, short, linkAccess: before.linkAccess, role: before.role });
};
