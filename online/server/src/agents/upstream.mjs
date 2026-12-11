// What the server's MCP takes from elsewhere, compiled by our esbuild
// (../../build.mjs): the upstream excalidraw-mcp tools from their TypeScript
// source (no npm package, no bun on the host; the image clones the pinned
// commit, see ../../Dockerfile), and the agent instructions the Worker's MCP
// has used (online/worker/skill.ts). Typed by ./upstream.d.mts, so tsc does
// not check upstream's sources with the server's settings.
export { registerTools } from "../../../../excalidraw-mcp/src/server.ts";
export { kurviqReference, kurviqSkill } from "../../../worker/skill.ts";
