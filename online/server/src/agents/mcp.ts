// The remote MCP for agents on the server (phase 6; before: the Worker's
// online/worker/index.ts, kept there for the way back):
//
//   /mcp                  Streamable HTTP, signed in (OAuth, ./oauth.ts); every
//                         tool runs in the user's open Kurviq tab, reached
//                         through the pairing (./pairing.ts)
//   /mcp/<key>            the old link with the key in the URL: refused (410)
//   /mcp/upload/<token>   images and big edits of a signed-in agent (curl)
//
// Stateless per request: a new MCP server for each, nothing kept between them.
// One request stays with the tab its first call picked (./pairing.ts RequestPin).
// An agent allowed to work without an open tab, with no user tab there, gets
// the account's server tab (./serverTabs.ts): started on initialize /
// tools/list, waited for (at most START_WAIT_MS) by tool calls and uploads.

import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";

import { createScenesMcp } from "../../../../scenes-mcp/tools.mjs";
import { feedbackSender, saveFeedback } from "../feedback";
import { IMAGE_TYPES, MAX_IMAGE_BYTES, sniffMatches } from "../scenesJson";
import { countStat } from "../stats";
import { readLimitedBytes } from "./bytes";
import { mcpToolOf } from "./mcpTools";
import { AGENT_KEY_RE, bearerAccess, sealKeysOf, unauthorized, uploadAccess, uploadToken } from "./oauth";
import { otherAccountMessage, WITHOUT_TAB_HINT } from "./pairing";
import { kurviqReference, kurviqSkill, registerTools } from "./upstream.mjs";

import type { StateCtx } from "../serverState";
import type { AgentAccess } from "./oauth";
import type { PairingHub, RequestPin } from "./pairing";
import type { EnsureResult, ServerTabs } from "./serverTabs";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Accept, Authorization, Mcp-Session-Id, Mcp-Protocol-Version, Last-Event-ID",
  "Access-Control-Expose-Headers": "Mcp-Session-Id, Mcp-Protocol-Version",
};

const withCors = (response: Response) => {
  const next = new Response(response.body, response);
  Object.entries(CORS).forEach(([key, value]) => next.headers.set(key, value));
  return next;
};

const jsonAnswer = (status: number, body: unknown) =>
  withCors(new Response(JSON.stringify(body, null, 2), { status, headers: { "Content-Type": "application/json" } }));

/** what an agent with the old link (the key in the URL, before agents signed in) is told */
const legacyRefused = (app: string) =>
  `This agent uses the old Kurviq link (the key in the URL), which doesn't work any more. Connect with ${app}/mcp instead: the agent signs in once and the user allows it in Kurviq (e.g. claude mcp add --transport http kurviq ${app}/mcp). Ask the user to do this.`;

/** images an agent uploads: at most this big (the tab keeps them, the scene file carries them) */
export const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;
/** big edits an agent uploads instead of pasting them into a tool call */
export const MAX_PAYLOAD_BYTES = 1_000_000;

/** the image type, from the file's first bytes (agents often send no or a wrong Content-Type) */
export const imageType = (bytes: Uint8Array): string | null => {
  const starts = (...values: number[]) => values.every((value, i) => bytes[i] === value);
  if (starts(0x89, 0x50, 0x4e, 0x47)) return "image/png";
  if (starts(0xff, 0xd8, 0xff)) return "image/jpeg";
  if (starts(0x47, 0x49, 0x46, 0x38)) return "image/gif";
  if (starts(0x52, 0x49, 0x46, 0x46) && Buffer.from(bytes.subarray(8, 12)).toString("latin1") === "WEBP") return "image/webp";
  // SVG: after an optional <?xml …?>, <!DOCTYPE …> and comments (icon sets start with a license comment)
  const head = new TextDecoder()
    .decode(bytes.subarray(0, 4096))
    .toLowerCase()
    .replace(/^(\s|<\?xml[^>]*\?>|<!doctype[^>]*>|<!--[\s\S]*?-->)*/, "");
  return head.startsWith("<svg") ? "image/svg+xml" : null;
};

/** an MCP message's largest body (tool calls carry scenes of at most ~1.5 MB; uploads go to their own route) */
export const MAX_MCP_BODY = 2 * 1024 * 1024;

/**
 * The request with its body read, unless it is larger than `max` bytes
 * (null: answer 413). Read before any parsing, so a huge body is never held.
 */
export const boundedBody = async (request: Request, max = MAX_MCP_BODY): Promise<Request | null> => {
  if (!request.body) {
    return request;
  }
  const declared = Number(request.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > max) {
    return null;
  }
  const body = await readLimitedBytes(request.body, max);
  if (!body) {
    return null;
  }
  return new Request(request.url, { method: request.method, headers: request.headers, body: body as Uint8Array<ArrayBuffer> });
};

const tooLarge = () => jsonAnswer(413, { error: `Too large: an MCP message may have at most ${MAX_MCP_BODY / 1024 / 1024} MB (images go through the upload address)` });

/** tools that work without the user's tab (everything else runs there) */
const WITHOUT_TAB = new Set(["read_me"]);

/**
 * The tools this agent may call without a tab: read_me; send_feedback too
 * for an agent with a grant or bound to an account (it can be signed out;
 * one allowed signed out only through its open tab, as before).
 */
export const withoutTabTools = (access: AgentAccess) => (access.grant || access.user ? new Set([...WITHOUT_TAB, "send_feedback"]) : WITHOUT_TAB);

/** how long a tool call or an upload waits for a server tab that starts */
export const START_WAIT_MS = 10_000;

/** what an agent hears when its server tab isn't ready (concept §3; never a 5xx) */
export const serverTabText = (result: EnsureResult, app: string) => {
  switch (result) {
    case "starting":
      return "Kurviq's server is opening your scenes, try again in a few seconds.";
    case "busy":
      return `Kurviq's server is busy right now (too many agents work without an open tab): try again in a minute, or ask the user to open ${app}.`;
    default:
      return `Kurviq's server could not open the user's scenes right now: try again in a minute, or ask the user to open ${app}.`;
  }
};

/** the agent may use a server tab and has none yet (and no user tab that pinged): it is to be started */
const needsServerTab = (hub: PairingHub, access: AgentAccess) => !!access.withoutTab && !!access.user && !hub.hasFreshUserTab(access) && !hub.hasServerTab(access.user);

/** JSON-RPC methods in a request (initialize, tools/list, …) */
const rpcMethods = async (request: Request): Promise<string[]> => {
  if (request.method !== "POST") {
    return [];
  }
  try {
    const body = await request.clone().json();
    return (Array.isArray(body) ? body : [body]).map((message) => String(message?.method ?? ""));
  } catch {
    return [];
  }
};

/** JSON-RPC tool calls in a request (single or batch), if any */
export const toolCalls = async (request: Request): Promise<Array<{ id: unknown; name: string }>> => {
  if (request.method !== "POST") {
    return [];
  }
  try {
    const body = await request.clone().json();
    return (Array.isArray(body) ? body : [body])
      .filter((message) => message?.method === "tools/call")
      .map((message) => ({ id: message.id, name: String(message.params?.name ?? "") }));
  } catch {
    return [];
  }
};

/** tool calls answered with an error text each, without running them (JSON-RPC results, isError) */
const toolErrors = (calls: Array<{ id: unknown }>, text: string) => {
  const answers = calls.map((call) => ({ jsonrpc: "2.0", id: call.id, result: { content: [{ type: "text", text }], isError: true } }));
  return withCors(new Response(JSON.stringify(answers.length === 1 ? answers[0] : answers), { status: 200, headers: { "Content-Type": "application/json" } }));
};

/** a command to the user's tab (or the server tab) through the pairing (an upload) */
const tabCommand = async (hub: PairingHub, access: AgentAccess, command: unknown, pin?: RequestPin) => {
  const res = await hub.fetch(access, "/api/app/command", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(command) }, pin);
  return { res, body: (await res.json().catch(() => ({}))) as { result?: any; error?: string } };
};

const uploadPayload = async (hub: PairingHub, access: AgentAccess, id: string, bytes: Uint8Array, pin?: RequestPin) => {
  if (bytes.length > MAX_PAYLOAD_BYTES) {
    return jsonAnswer(413, { error: `An edit payload may be at most ${MAX_PAYLOAD_BYTES / 1_000_000} MB: split it into several edits` });
  }
  const { res, body } = await tabCommand(hub, access, { type: "upload-payload", payload: { id, json: new TextDecoder().decode(bytes) } }, pin);
  if (!res.ok || !body.result) {
    return jsonAnswer(res.status >= 400 ? res.status : 502, {
      error: body.error || "The Kurviq tab did not take the edit. Is Kurviq open in the browser where the user allowed this agent?",
    });
  }
  return jsonAnswer(200, {
    ...body.result,
    use: `Apply it with edit_scene(name, payloadId: "${id}") (or save_scene(name, payloadId: "${id}") for a new scene); add basedOn, upsert, view etc. as usual.`,
  });
};

/**
 * POST /mcp/upload/<token> with an image file (or a JSON edit) as the body:
 * it goes straight to the user's Kurviq tab (nothing is stored here). The
 * image's bytes never pass through the model.
 */
/** an image a server tab takes: what the cloud stores (5 MiB, a type it keeps, bytes that match it); null: fine */
const cloudImageRefusal = (mimeType: string, bytes: Uint8Array) => {
  if (bytes.length > MAX_IMAGE_BYTES) {
    return jsonAnswer(413, { error: `At most ${MAX_IMAGE_BYTES / 1024 / 1024} MB per image for cloud scenes (use JPEG or WebP for photos)` });
  }
  if (!IMAGE_TYPES.has(mimeType) || !sniffMatches(mimeType, bytes)) {
    return jsonAnswer(415, { error: "Not an image Kurviq's cloud scenes keep (PNG, JPEG, WebP, GIF, SVG)" });
  }
  return null;
};

/** an upload's request refused before its body is read (method, address, server tab); null: go on */
const uploadGateRefusal = async (request: Request, hub: PairingHub, access: AgentAccess | null, tabs: ServerTabs | undefined, app: string) => {
  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: CORS });
  }
  if (!access) {
    return jsonAnswer(404, { error: "Unknown or expired upload address: read_me has the current one" });
  }
  if (request.method !== "POST") {
    return jsonAnswer(405, { error: "POST the image file as the request body: curl --data-binary @image.png <this URL>" });
  }
  // the server tab, if this agent works without an open tab (an upload is often its first call after read_me)
  if (tabs && needsServerTab(hub, access)) {
    const started = await tabs.ensure(access, START_WAIT_MS);
    if (started !== "ready" && started !== "unavailable") {
      return jsonAnswer(503, { error: serverTabText(started, app), retry: true });
    }
  }
  return null;
};

/** an upload's body, read only up to the limit, or the answer that refuses it */
const readUploadBody = async (request: Request): Promise<{ bytes: Uint8Array } | { refused: Response }> => {
  if (Number(request.headers.get("Content-Length") || 0) > MAX_UPLOAD_BYTES) {
    return { refused: jsonAnswer(413, { error: `At most ${MAX_UPLOAD_BYTES / 1024 / 1024} MB per image (use JPEG or WebP for photos)` }) };
  }
  // read only up to the limit, whatever Content-Length said (a chunked body has none)
  const bytes = await readLimitedBytes(request.body, MAX_UPLOAD_BYTES);
  if (!bytes) {
    return { refused: jsonAnswer(413, { error: `At most ${MAX_UPLOAD_BYTES / 1024 / 1024} MB per image` }) };
  }
  if (!bytes.length) {
    return { refused: jsonAnswer(400, { error: "Empty body: send the image file as the request body (curl --data-binary @image.png)" }) };
  }
  return { bytes };
};

export const handleUpload = async (request: Request, hub: PairingHub, access: AgentAccess | null, tabs?: ServerTabs, app = "Kurviq") => {
  const gate = await uploadGateRefusal(request, hub, access, tabs, app);
  if (gate || !access) {
    return gate ?? jsonAnswer(404, { error: "Unknown or expired upload address: read_me has the current one" });
  }
  // the upload and the command it makes go to one tab
  const pin: RequestPin = {};
  const read = await readUploadBody(request);
  if ("refused" in read) {
    return read.refused;
  }
  const { bytes } = read;
  const id = Buffer.from(await crypto.subtle.digest("SHA-1", bytes as unknown as ArrayBuffer)).toString("hex"); // NOSONAR S4790: Excalidraw content identifier only, not authentication or integrity verification
  const first = bytes.find((byte) => byte !== 0x20 && byte !== 0x0a && byte !== 0x0d && byte !== 0x09);
  if (first === 0x7b || first === 0x5b) {
    return uploadPayload(hub, access, id, bytes, pin);
  }
  const mimeType = imageType(bytes);
  if (!mimeType) {
    return jsonAnswer(415, { error: "Not an image (PNG, JPEG, GIF, WebP or SVG) and not an edit (JSON)" });
  }
  // to a server tab: only what the cloud stores (a user tab may keep it in a Drive scene)
  const refusal = hub.servedByServerTab(access, pin) ? cloudImageRefusal(mimeType, bytes) : null;
  if (refusal) {
    return refusal;
  }
  const { res, body } = await tabCommand(hub, access, { type: "upload", file: { id, mimeType, dataURL: `data:${mimeType};base64,${Buffer.from(bytes).toString("base64")}` } }, pin);
  if (!res.ok || !body.result) {
    return jsonAnswer(res.status >= 400 ? res.status : 502, {
      error: body.error || "The Kurviq tab did not take the image. Is Kurviq open in the browser where the user allowed this agent?",
    });
  }
  const { fileId, width, height } = body.result as { fileId: string; width: number; height: number };
  return jsonAnswer(200, {
    fileId,
    mimeType,
    width,
    height,
    use: `Add it with edit_scene (or save_scene): { "type": "image", "id": "<your id>", "x": 0, "y": 0, "width": ${Math.min(width, 1200)}, "fileId": "${fileId}" } (width or height alone keeps the aspect ratio).`,
  });
};

/** agent tool calls, by tool name */
const countCalls = (names: string[]) => {
  for (const name of names) {
    countStat("mcp_calls", mcpToolOf(name));
  }
};

/**
 * The server tab, when this agent may use one and has none: started (in the
 * background on initialize / tools/list), waited for by tool calls. A tool
 * error text when it isn't ready (null: go on).
 */
const serverTabFirst = async (request: Request, hub: PairingHub, access: AgentAccess, tabs: ServerTabs | undefined, calls: unknown[], app: string) => {
  if (!tabs || !needsServerTab(hub, access)) {
    return null;
  }
  if (!calls.length) {
    const methods = await rpcMethods(request);
    if (methods.includes("initialize") || methods.includes("tools/list")) {
      void tabs.ensure(access, 0);
    }
    return null;
  }
  const started = await tabs.ensure(access, START_WAIT_MS);
  return started === "ready" || started === "unavailable" ? null : serverTabText(started, app);
};

const handleMcp = async (request: Request, ctx: StateCtx, hub: PairingHub, access: AgentAccess, tabs?: ServerTabs) => {
  // the commands this request sends carry the app's build, as the Worker passing it on knows it
  hub.noteAppBuild(request.headers.get("x-kurviq-app-build"));
  const app = ctx.config.publicOrigin;
  const hint = access.user && !access.withoutTab ? ` ${WITHOUT_TAB_HINT}` : "";
  const notReached = `Kurviq could not reach the user's browser: no Kurviq tab is open in the browser where the user allowed this agent, or the user signed out all agents since (then sign in again: in Claude Code /mcp → kurviq → Re-authenticate). Ask the user to open ${app} there.${hint}`;
  // no tab behind this link: nothing runs (and nothing is fetched on its behalf)
  const allCalls = await toolCalls(request);
  countCalls(allCalls.map((call) => call.name));
  const free = withoutTabTools(access);
  const calls = allCalls.filter((call) => !free.has(call.name));
  const waiting = await serverTabFirst(request, hub, access, tabs, calls, app);
  if (waiting) {
    return toolErrors(calls, waiting);
  }
  // every call of this request goes to the tab its first one picks
  const pin: RequestPin = {};
  if (calls.length) {
    const state = (await (await hub.fetch(access, "/api/app/state", {}, pin)).json()) as { connected?: boolean; otherAccountTabs?: number };
    if (!state.connected) {
      return toolErrors(calls, state.otherAccountTabs ? otherAccountMessage(app) : notReached);
    }
  }
  const keys = sealKeysOf(ctx)!;
  // the upload address (a sealed token) only where it is shown: read_me's reference
  const uploadUrl = allCalls.some((call) => call.name === "read_me") ? `${app}/mcp/upload/${await uploadToken(keys, access)}` : undefined;
  const server = createScenesMcp({
    name: "Kurviq",
    mode: "detached",
    appHint: app,
    // scenes full of images: read without their bytes, the tab fills them in for pictures
    leanReads: true,
    // no access to the agent's files here: images and big edits are uploaded
    localFiles: false,
    skill: kurviqSkill(app),
    reference: kurviqReference(uploadUrl),
    unreachable: notReached,
    serverFetch: (pathname: string, init: RequestInit = {}) => hub.fetch(access, pathname, init, pin),
    registerUpstream: (mcp: unknown, store: unknown) => registerTools(mcp, "/bundle", store),
    // bug reports / change requests from the agent (counted per agent pairing; ../feedback.ts counts them)
    sendFeedback: async (report: unknown) => saveFeedback(ctx.sql, report, { source: "agent", sender: await feedbackSender(ctx.config, `pairing:${access.pairing}`) }),
  }) as { connect: (transport: unknown) => Promise<void>; close: () => Promise<void> };
  // stateless: a new server per request, nothing kept between requests
  const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  await server.connect(transport);
  try {
    return withCors(await transport.handleRequest(request));
  } finally {
    server.close().catch(() => {});
  }
};

const notAddress = (app: string) =>
  jsonAnswer(404, {
    error: `Not a Kurviq agent address. Add ${app}/mcp as a remote MCP server: the agent signs in and the user allows it in Kurviq. See ${app}/llms.txt`,
  });

/** the old link: nothing runs; tool calls get the explanation as their result, anything else 410 */
const legacy = async (request: Request, app: string) => {
  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: CORS });
  }
  const calls = await toolCalls(request);
  return calls.length ? toolErrors(calls, legacyRefused(app)) : jsonAnswer(410, { error: legacyRefused(app) });
};

/** /mcp, /mcp/<key>, /mcp/upload/<token>, /mcp/<key>/upload: null for other paths */
export const handleMcpRoute = async (request: Request, ctx: StateCtx, hub: PairingHub, tabs?: ServerTabs): Promise<Response | null> => {
  const url = new URL(request.url);
  const app = ctx.config.publicOrigin;
  const keys = sealKeysOf(ctx);
  // uploads of a signed-in agent (curl can't sign in; the token names the pairing, for a week)
  const signedUpload = /^\/mcp\/upload\/([^/]+)\/?$/.exec(url.pathname);
  if (signedUpload) {
    if (!keys) {
      return jsonAnswer(503, { error: "Agents are not configured on this Kurviq server" });
    }
    return handleUpload(request, hub, await uploadAccess(ctx, keys, signedUpload[1]), tabs, app);
  }
  // the old link: /mcp/<key>/upload (refused without reading the body)
  if (/^\/mcp\/[^/]+\/upload\/?$/.test(url.pathname)) {
    return request.method === "OPTIONS" ? new Response(null, { status: 204, headers: CORS }) : jsonAnswer(410, { error: legacyRefused(app) });
  }
  const mcp = /^\/mcp(?:\/([^/]*))?\/?$/.exec(url.pathname);
  if (!mcp) {
    return null;
  }
  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: CORS });
  }
  // no server-sent event stream (stateless: it would end at once, and clients
  // reconnect every second, forever); 405 tells them not to ask again
  if (request.method === "GET") {
    return withCors(new Response("Method Not Allowed", { status: 405, headers: { Allow: "POST, DELETE, OPTIONS" } }));
  }
  if (mcp[1] && !AGENT_KEY_RE.test(mcp[1])) {
    return notAddress(app);
  }
  const bounded = await boundedBody(request);
  if (!bounded) {
    return tooLarge();
  }
  if (mcp[1]) {
    return legacy(bounded, app);
  }
  if (!keys) {
    return jsonAnswer(503, { error: "Agents are not configured on this Kurviq server" });
  }
  // signed in (OAuth); without a token: where to sign in
  const access = await bearerAccess(bounded, ctx, keys);
  if (!access || access === "invalid") {
    return unauthorized(app, access === "invalid");
  }
  return handleMcp(bounded, ctx, hub, access, tabs);
};
