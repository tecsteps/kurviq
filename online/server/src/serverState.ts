// Phase 6: the routes that lived in the Cloudflare Worker with their Durable
// Objects and D1, served here (specs/2026-12-10-cloud-scenes-concept.html,
// "Server routes"). The Worker forwards them when SERVER_STATE is "on"
// (online/worker/serverState.ts); before that, and for 30 days after as the
// way back, it still has its own copies.
//
//   /auth/*                       sign-in, sessions (./signIn.ts)
//   /internal/session, /internal/logout-all   the Worker asks who a session is (./signIn.ts)
//   /internal/server-session      who a server tab is (./serverTabSessions.ts)
//   /oauth/*, /.well-known/oauth-*, /mcp…, /live/<key>   agents (./agents/routes.ts)
//   /api/feedback, /api/pub…, /internal/contact, /internal/pub/…   (./feedbackRoutes.ts)
//   /internal/stats/…             the Worker's counts and the day's key (./statsRoutes.ts)
//
// /internal/* is never forwarded from a browser: the Worker calls it itself.
// Every request here was signed by the Worker (./edge.ts) like all others.

import { handleAgentRoutes } from "./agents/routes";
import { handleFeedbackRoutes } from "./feedbackRoutes";
import { handleServerSessionRoute } from "./serverTabSessions";
import { handleSignIn } from "./signIn";
import { handleStatsRoutes } from "./statsRoutes";
import { sendResponse, toRequest } from "./web";

import type { IncomingMessage, ServerResponse } from "node:http";

import type { Config } from "./config";
import type { Sql } from "./db";
import type { EdgeIdentity } from "./edge";

export type StateCtx = {
  sql: Sql;
  config: Config;
  /** Google's fetch (tests replace it) */
  fetch?: typeof fetch;
  /** an account signed out everywhere: its open scene and agent sockets close (./room/rooms.ts closeUser) */
  signedOutEverywhere?: (userId: string) => void;
  /** one session ended (signed out on that device, or its grant expired): the sockets opened with it close (`sid`: ./sessions.ts sidOf) */
  sessionEnded?: (sid: string) => void;
};

/** a route: the answer, or null when the request isn't its own */
export type WebHandler = (request: Request, ctx: StateCtx) => Promise<Response | null>;

const HANDLERS: WebHandler[] = [handleSignIn, handleServerSessionRoute, handleAgentRoutes, handleFeedbackRoutes, handleStatsRoutes];

/** the paths served here (anything else goes on to the scene API): sign-in and agents, the APIs */
const SIGN_IN_PATH = /^\/(?:auth\/|oauth\/|\.well-known\/(?:oauth-|openid-)|mcp(?:\/|$))/;
const API_PATH = /^\/(?:api\/feedback\/?$|api\/pub(?:\/|$)|internal\/(?:session|server-session|logout-all|stats|contact|pub)(?:\/|$))/;
export const STATE_PATH = { test: (path: string) => SIGN_IN_PATH.test(path) || API_PATH.test(path) };

/** true when the request was one of these routes (answered) */
export const handleServerState = async (ctx: StateCtx, id: EdgeIdentity, req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> => {
  if (!STATE_PATH.test(url.pathname)) {
    return false;
  }
  const request = toRequest(req, ctx.config.publicOrigin, id.ip);
  for (const handle of HANDLERS) {
    const response = await handle(request, ctx); // NOSONAR S9382: in order on purpose (the first route that answers wins)
    if (response) {
      await sendResponse(res, response);
      return true;
    }
  }
  return false;
};
