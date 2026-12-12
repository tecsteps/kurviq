// What an agent may do while it works through Kurviq's server tab (no user
// tab open; specs/2026-12-12-server-tab-concept.md §4): the account's own
// cloud scenes by name, nothing that shows anything to the user, nothing
// local to a browser, nothing fetched from the web on its behalf. Checked by
// ./tools.mjs before any work; the server's hub refuses the same commands as
// a second line (online/server/src/agents/serverTabCommands.ts). Tools not
// listed (open_scene, set_local_only, short_link, get_conflict, resolve_conflict,
// export_to_excalidraw, …) are refused.

/** the tools that work on the server tab (with the argument rules below) */
export const SERVER_TAB_TOOLS = new Set([
  "list_scenes",
  "read_scene",
  "get_scene",
  "edit_scene",
  "view_scene",
  "save_scene",
  "rename_scene",
  "delete_scene",
  "clone_scene",
  "measure_text",
  "validate_deck",
  "add_font",
  "create_view",
  "save_checkpoint",
  "read_checkpoint",
  "app_status",
  "read_me",
  "send_feedback",
]);

/** what app_status (and list_scenes) say while the server tab works */
export const SERVER_TAB_NOTE =
  "The user has no Kurviq tab open; you work on Kurviq's server on their own cloud scenes. Nobody watches; they see your changes when they open the scene.";

const WHY = "while you work on Kurviq's server (the user has no Kurviq tab open)";

/**
 * Why a tool call is refused on the server tab, or null (allowed): tools
 * outside SERVER_TAB_TOOLS; open, replace, a local-only save; a picture
 * without a scene name (there is no open canvas).
 */
export const serverTabRefusal = (name, args = {}) => {
  if (!SERVER_TAB_TOOLS.has(name)) {
    return `${name} doesn't work ${WHY}: it needs the user's open Kurviq tab. Ask the user to open Kurviq, or do without it.`;
  }
  if (args?.open === true) {
    return `open: true doesn't work ${WHY}: nothing can be shown to the user. Leave open out; they see the scene when they open it.`;
  }
  if (args?.replace === true) {
    return `replace: true doesn't work ${WHY}: change the scene with read_scene + edit_scene instead (or save under a new name).`;
  }
  if (name === "save_scene" && args?.local === true) {
    return `A local-only scene doesn't work ${WHY}: it would live in no browser of the user's. Save it without local.`;
  }
  if (name === "view_scene" && !args?.name && !args?.checkpointId) {
    return `view_scene needs a scene name ${WHY}: there is no open canvas.`;
  }
  return null;
};

/** image elements with a web address as src (fetching it on the agent's behalf is refused on the server tab) */
export const externalImageIds = (elements) =>
  (Array.isArray(elements) ? elements : [])
    .filter((el) => el?.type === "image" && !el.fileId && /^[a-z][a-z0-9+.-]*:/i.test(String(el.src || "")) && !/^data:/i.test(String(el.src)))
    .map((el) => String(el.id ?? "(no id)"));

/** the refusal of web images on the server tab (throws), before anything is fetched */
export const refuseExternalImages = (elements) => {
  const ids = externalImageIds(elements);
  if (ids.length) {
    throw new Error(
      `Images from web addresses are not fetched ${WHY} (${ids.slice(0, 10).join(", ")}): upload them (read_me: "Images from your machine") and use their fileId, or use a data URL, inline svg or an icon. Nothing was saved.`,
    );
  }
};
