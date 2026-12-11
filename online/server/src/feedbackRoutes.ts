// Feedback, contact messages and short links on the server (phase 6):
//
//   POST /api/feedback                    a bug report or change request from Kurviq's pages (./feedback.ts)
//   /api/pub…                             short links (./pubLinks.ts)
//   POST /internal/contact                the Worker stores a contact message (./contact.ts)
//   POST /internal/contact/<id>/emailed   the Worker emailed it
//   GET  /internal/pub/<name>             the Worker's short-link page: the Drive file
//
// The client's address is the one the Worker signed (CF-Connecting-IP, set by ./web.ts).

import { contactOf, contactSender, markEmailed, saveContact } from "./contact";
import { feedbackSender, saveFeedback, senderKey } from "./feedback";
import { handleInternalPub, handlePubApi } from "./pubLinks";
import { jsonResponse, readLimitedText } from "./web";

import type { StateCtx, WebHandler } from "./serverState";

/** the largest feedback body read (the report's fields are capped far below) */
const MAX_FEEDBACK_BODY = 10_000;
/** a contact message as JSON (its fields are capped below that) */
const MAX_CONTACT_BODY = 30_000;

const clientIp = (request: Request) => request.headers.get("cf-connecting-ip") || "unknown";

/** a JSON body of at most `limit` bytes: the value, or the answer to give */
const jsonBody = async (request: Request, limit: number): Promise<{ value: unknown } | Response> => {
  const text = await readLimitedText(request.body, limit);
  if (text === null) {
    return jsonResponse(413, { error: "Too long" });
  }
  try {
    return { value: JSON.parse(text) };
  } catch {
    return jsonResponse(400, { error: "Not JSON" });
  }
};

/** POST /api/feedback from Kurviq's own pages */
const feedbackRoute = async (request: Request, ctx: StateCtx) => {
  if (request.method !== "POST") {
    return jsonResponse(405, { error: "POST only" });
  }
  if (request.headers.get("Origin") !== ctx.config.publicOrigin) {
    return jsonResponse(403, { error: "Forbidden" });
  }
  const body = await jsonBody(request, MAX_FEEDBACK_BODY);
  if (body instanceof Response) {
    return body;
  }
  const sender = await feedbackSender(ctx.config, senderKey(clientIp(request)));
  const result = await saveFeedback(ctx.sql, body.value, { source: "app", sender });
  return "error" in result ? jsonResponse(result.status, { error: result.error }) : jsonResponse(200, { ok: true, id: result.id });
};

/** POST /internal/contact and /internal/contact/<id>/emailed (the Worker's own calls) */
const contactRoute = async (request: Request, ctx: StateCtx, path: string) => {
  if (request.method !== "POST") {
    return jsonResponse(405, { error: "POST only" });
  }
  const emailed = /^\/internal\/contact\/(\d{1,15})\/emailed$/.exec(path);
  if (emailed) {
    return (await markEmailed(ctx.sql, Number(emailed[1]))) ? jsonResponse(200, { ok: true }) : jsonResponse(404, { error: "No such message" });
  }
  if (path !== "/internal/contact") {
    return jsonResponse(404, { error: "Not found" });
  }
  const body = await jsonBody(request, MAX_CONTACT_BODY);
  if (body instanceof Response) {
    return body;
  }
  const input = contactOf(body.value);
  if (!input) {
    return jsonResponse(400, { error: "name, email, message" });
  }
  const id = await saveContact(ctx.sql, input, await contactSender(ctx.config, clientIp(request)));
  return id === null ? jsonResponse(429, { error: "Too many messages from here" }) : jsonResponse(200, { id });
};

export const handleFeedbackRoutes: WebHandler = async (request, ctx) => {
  const path = new URL(request.url).pathname;
  if (path === "/api/feedback" || path === "/api/feedback/") {
    return feedbackRoute(request, ctx);
  }
  if (path.startsWith("/internal/contact")) {
    return contactRoute(request, ctx, path);
  }
  if (path.startsWith("/internal/pub/")) {
    return handleInternalPub(ctx.sql, request);
  }
  return handlePubApi({ sql: ctx.sql, googleApiBase: ctx.config.googleApiBase, publicOrigin: ctx.config.publicOrigin, fetch: ctx.fetch }, request);
};
