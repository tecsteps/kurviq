// The role of this tab in the open cloud scene's room ("owner", "write",
// "comment", "read"; null: no live session), as the room last said. Kept here
// so code that must respect it (agent edits, ../cowork.ts) needs no import of
// the live session itself (./cloudLive.ts sets it).

let getter: () => string | null = () => null;

export const liveRole = {
  get: () => getter(),
  /** the live session names where its role is read */
  provide: (next: () => string | null) => {
    getter = next;
  },
};

/** what of an agent's edit matters for its role */
type AgentEdit = { add?: unknown[]; update?: unknown[]; delete?: unknown[]; reset?: unknown; restyle?: boolean; addTitleBlock?: boolean; isPresentation?: boolean };

/** an edit with more than comments (elements, slides, settings) */
const changesMoreThanComments = (command: AgentEdit) =>
  !!(command.add?.length || command.update?.length || command.delete?.length || command.reset || command.restyle || command.addTitleBlock || command.isPresentation !== undefined);

/**
 * An agent acts with the role of the person whose tab it uses (concept,
 * "Permissions"): why its edit of the open cloud scene is refused, or null.
 */
export const agentEditRefusal = (role: string | null, command: AgentEdit): string | null => {
  if (role === "read") {
    return "You have read-only access to this scene: an agent can read it, not edit it";
  }
  if (role === "comment" && changesMoreThanComments(command)) {
    return "You can only comment on this scene: an agent can add comments (comments), not change its elements";
  }
  return null;
};


/** a role that may not draw: the canvas is in view mode for it */
export const viewOnlyRole = (role: string | null) => role === "read" || role === "comment";

/**
 * The read-only bar's hold on the editor's view mode (./ui.tsx
 * ReadOnlyGuard): on while the scene is read only here; when it no longer is
 * (a reader made an editor, access back), off again, unless the live role
 * still can't draw (the live session holds it then). set: the view mode to
 * set (null: leave it); held: whether the bar holds it now.
 */
export const guardedViewMode = (readOnly: boolean, held: boolean, role: string | null): { set: boolean | null; held: boolean } => {
  if (readOnly) {
    return { set: true, held: true };
  }
  if (!held || viewOnlyRole(role)) {
    return { set: null, held: false };
  }
  return { set: false, held: false };
};
