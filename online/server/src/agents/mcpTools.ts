// The agent tools counted by name in the statistics (mcp_calls; CLAUDE.md
// "Usage statistics"): scenes-mcp/tools.mjs and excalidraw-mcp's. Anything
// else counts as "other". The same list as the Worker's (online/worker/stats.ts,
// removed with the Worker's MCP in phase 8).

export const MCP_TOOLS: ReadonlySet<string> = new Set([
  "read_me",
  "create_view",
  "export_to_excalidraw",
  "save_checkpoint",
  "read_checkpoint",
  "add_font",
  "app_status",
  "clone_scene",
  "delete_scene",
  "edit_open_scene",
  "edit_scene",
  "export_pdf",
  "get_conflict",
  "get_scene",
  "list_scenes",
  "measure_text",
  "open_scene",
  "read_open_scene",
  "read_scene",
  "rename_scene",
  "resolve_conflict",
  "save_open_scene",
  "save_scene",
  "send_feedback",
  "set_local_only",
  "short_link",
  "validate_deck",
  "view_scene",
]);

/** the dim a tool call is counted under */
export const mcpToolOf = (name: string) => (MCP_TOOLS.has(name) ? name : "other");
