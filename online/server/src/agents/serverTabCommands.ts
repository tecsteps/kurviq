// The hub's second line for a server tab (specs/2026-12-12-server-tab-concept.md
// §4): the commands it never runs, whatever the MCP tools let through
// (scenes-mcp/serverTabPolicy.mjs is the first line). Nothing is shown to a
// user there, nothing is kept in a browser, nobody resolves a sync conflict.

type Command = { type?: unknown; open?: unknown; replace?: unknown; sceneName?: unknown; scene?: unknown; targetScene?: unknown; conflict?: unknown };

/** command types a server tab never takes */
const NEVER = new Set(["open", "local-only", "short-link", "conflict-info", "conflict-resolve"]);

/** a picture of the open canvas (no scene named or handed over; targetScene alone draws the open canvas) or of a sync conflict */
const rendersOpenCanvas = (command: Command) => !!command.conflict || (!command.sceneName && !command.scene);

/** why a server tab refuses this command, or null */
export const serverTabCommandRefusal = (command: Command): string | null => {
  const type = typeof command?.type === "string" ? command.type : "";
  if (NEVER.has(type)) {
    return `"${type}" needs the user's open Kurviq tab`;
  }
  if (type === "create" && command.open) {
    return "Opening a scene needs the user's open Kurviq tab";
  }
  if (type === "local-save") {
    return command.replace || command.open ? "Replacing or opening a scene needs the user's open Kurviq tab" : "A local-only scene needs the user's open Kurviq tab";
  }
  if (type === "render" && rendersOpenCanvas(command)) {
    return "A picture without a scene name needs the user's open Kurviq tab";
  }
  return null;
};
