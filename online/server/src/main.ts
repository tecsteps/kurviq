// Kurviq's server (docs/server/RUNBOOK.md): the scene API and the live rooms
// behind the Cloudflare Worker, or (KURVIQ_ROLE=jobs) the background jobs.
// It listens only on the Docker network; Cloudflare's tunnel brings the
// requests, the Worker signs who asks (./edge.ts).

import { createServer } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { WebSocketServer } from "ws";

import { accountCleanupJob, handleAccount } from "./account";
import { handleApi, sceneFor } from "./api";
import { handleImport } from "./importApi";
import { backupOnce, runBackups } from "./backup";
import { loadConfig } from "./config";
import { connect, ensureAppRole, migrate } from "./db";
import { verifyEdge } from "./edge";
import { health } from "./health";
import { HttpError, json, logSafe, redactCredentials } from "./http";
import { attachSocket, MAX_MESSAGE_BYTES } from "./live";
import { blobsOf } from "./r2";
import { Rooms, roomStoreOf, SIGNED_OUT_CLOSE } from "./room/rooms";
import { startFilesGc } from "./filesGc";
import { registerJob, runJobs } from "./jobs";
import { userOf } from "./store";
import { PublicSnapshots } from "./publicSnapshot";
import { handleSharing } from "./sharing";
import { driveBackupCheckCli, driveBackupJobs, driveBackupRoute } from "./driveBackupMain";

import { agentSessionIds, agentUpgrade, closeAgentTabs, hubOf, recheckServerTabs, serverTabsOf, stopServerTab } from "./agents/routes";
import { handleAgentsApi } from "./agents/agentsApi";
import { revokeAllOf } from "./agents/grants";
import { checkServerTabRequest, isServerTab } from "./serverTabSessions";
import { handleServerState } from "./serverState";
import { grantRevokerOf, revokeSealedGrant } from "./signIn";
import { ACCOUNT_CLEANUP_JOB } from "./accountStore";
import { endedSessions, sweepEndedSessions } from "./sessions";
import { initStats } from "./stats";
import { importD1Cli } from "./d1Import";
import { startRetention } from "./retention";

import type { IncomingMessage as Req, ServerResponse as Res } from "node:http";
import type { AccountCtx } from "./account";
import type { Conn } from "./room/room";
import type { SharingCtx } from "./sharing";
import type { StateCtx } from "./serverState";

const HERE = path.dirname(fileURLToPath(import.meta.url));

/** how often the sockets of sessions that ended are looked for */
const SESSION_SWEEP_MS = 3_600_000;

const config = loadConfig();
const sql = connect(config.databaseUrl, config.role === "jobs" ? 4 : 10);

if (process.argv.includes("--migrate")) {
  const applied = await migrate(sql, process.env.KURVIQ_MIGRATIONS ?? path.join(HERE, "migrations"));
  console.log(`[migrate] ${applied.length ? applied.join(", ") : "nothing new"}`);
  if (process.env.KURVIQ_APP_DB_PASSWORD) {
    await ensureAppRole(sql, process.env.KURVIQ_APP_DB_PASSWORD);
    console.log("[migrate] role kurviq_app ready");
  }
  await sql.end();
  process.exit(0);
}

const blobs = blobsOf(config);

if (process.argv.includes("--drive-backup-check")) {
  const code = await driveBackupCheckCli(sql, blobs, config, process.argv);
  await sql.end();
  process.exit(code);
}

// phase 6: the one-time copy of the Worker's D1 data (docs/server/RUNBOOK.md)
if (process.argv.includes("--import-d1")) {
  const code = await importD1Cli(sql, process.argv);
  await sql.end();
  process.exit(code);
}

if (process.argv.includes("--backup")) {
  const recipient = process.env.BACKUP_AGE_RECIPIENT;
  if (!recipient || !config.blobOrigin) {
    throw new Error("[backup] BACKUP_AGE_RECIPIENT and BLOB_ORIGIN are needed");
  }
  const settings = { origin: config.blobOrigin, secret: config.edgeSecret, recipient };
  if (process.argv.includes("--once")) {
    await backupOnce(sql, settings);
    await sql.end();
    process.exit(0);
  }
  const stop = runBackups(sql, settings);
  const shutdown = async () => {
    stop();
    await sql.end({ timeout: 5 });
    process.exit(0);
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
} else if (config.role === "jobs") {
  const stopStats = initStats(sql, config.statsEnabled);
  await startFilesGc(sql);
  await startRetention(sql);
  await driveBackupJobs(sql, config);
  // what an account's deletion queued (its grant at Google, its public snapshots): done here, tried again until done
  registerJob(ACCOUNT_CLEANUP_JOB, accountCleanupJob((grant) => revokeSealedGrant({ sql, config }, grant)));
  const stop = runJobs({ sql, blobs });
  const shutdown = async () => {
    // the running job may finish (10 s at most: a hung one must not keep the container up)
    await Promise.race([stop(), new Promise((resolve) => setTimeout(resolve, 10_000))]);
    await stopStats();
    await sql.end({ timeout: 5 });
    process.exit(0);
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
} else {
  // a commit schedules the scene's public snapshot (./publicSnapshot.ts)
  let snapshots: PublicSnapshots | null = null;
  const rooms = new Rooms((sceneId) => ({ ...roomStoreOf(sql, sceneId), committed: () => snapshots?.committed(sceneId) }));
  snapshots = new PublicSnapshots({ sql, rooms, blobs });
  const ctx: SharingCtx = { sql, rooms, blobs, googleApiBase: config.googleApiBase, snapshots };
  const backupRoute = driveBackupRoute(ctx, config);
  const startedAt = Date.now();
  // phase 6: sign-in, agents, feedback, short links, statistics (./serverState.ts)
  // sockets close when their sign-in ends: the whole account's (sign out everywhere), or one session's (signed out on that device)
  const closeSession = (sid: string) => {
    rooms.closeSession(sid, SIGNED_OUT_CLOSE, "Signed out");
    closeAgentTabs({ sid });
    // maybe an account's last live sign-in: its server tab stops then
    recheckServerTabs().catch((error) => console.error(`[server] server tabs: ${logSafe((error as Error).message)}`));
  };
  const stateCtx: StateCtx = {
    sql,
    config,
    signedOutEverywhere: (userId) => {
      rooms.closeUser(userId, SIGNED_OUT_CLOSE, "Signed out");
      closeAgentTabs({ account: userId });
      // every agent of the account is signed out too, its server tab stops
      stopServerTab(userId, "signed out everywhere");
      revokeAllOf(sql, userId).catch((error) => console.error(`[server] revoking agents: ${logSafe((error as Error).message)}`));
    },
    sessionEnded: closeSession,
  };
  // a restart: no server tab of the process before is valid any more (their sessions were in memory): the tabs service drops them
  void serverTabsOf(stateCtx).reset();
  const agentsCtx = { ...ctx, config, recheck: (userId: string) => serverTabsOf(stateCtx).recheck(userId), closePairing: (pairing: string) => hubOf(stateCtx).closePairing(pairing) };
  /** the session a socket would be opened with ended (a Worker isolate still had it cached); false without a sid */
  const sessionGone = async (sid: string | undefined) => !!sid && (await endedSessions(sql, [sid])).length > 0;
  // and every hour those whose session ran out or went another way (an expired grant, the account deleted)
  const sessionSweep = setInterval(() => {
    sweepEndedSessions(sql, [...rooms.sessionIds(), ...agentSessionIds()], closeSession).catch((error) => console.error(`[server] session sweep: ${logSafe((error as Error).message)}`));
  }, SESSION_SWEEP_MS);
  sessionSweep.unref();
  // deleting an account also ends its sessions: Kurviq's grant at Google they hold is revoked by the deletion
  const accountCtx: AccountCtx = { ...ctx, revokeGrant: (userId) => grantRevokerOf(stateCtx, userId), accountDeleted: (userId) => stopServerTab(userId, "account deleted") };
  const stopStats = initStats(sql, config.statsEnabled);

  const identityOf = async (req: import("node:http").IncomingMessage) =>
    verifyEdge(config.edgeSecret, {
      method: req.method ?? "GET",
      path: req.url ?? "/",
      header: (name) => {
        const value = req.headers[name];
        return Array.isArray(value) ? value[0] : value;
      },
    });

  /** an identified request to its route; false: no route took it */
  const route = async (id: NonNullable<Awaited<ReturnType<typeof identityOf>>>, req: Req, res: Res, url: URL) => {
    if (isServerTab(id.user)) {
      // a server tab: only the routes of its table, its session alive now, only the scene API
      checkServerTabRequest(id, { method: req.method ?? "GET", url });
      return handleApi(ctx, id, req, res, url);
    }
    if (await handleServerState(stateCtx, id, req, res, url)) {
      return true;
    }
    return (
      (await backupRoute(id, req, res, url)) ||
      (await handleAccount(accountCtx, id, req, res, url)) ||
      (await handleAgentsApi(agentsCtx, id, req, res, url)) ||
      (await handleImport(ctx, id, req, res, url)) ||
      (await handleSharing(ctx, id, req, res, url)) ||
      (await handleApi(ctx, id, req, res, url))
    );
  };

  /** a request's error as its answer (unexpected ones logged) */
  const answerError = (req: Req, res: Res, url: URL, error: unknown) => {
    if (error instanceof HttpError) {
      json(res, error.status, { error: error.message, ...error.extra });
      return;
    }
    console.error(`[server] ${logSafe(req.method, 10)} ${logSafe(redactCredentials(url.pathname), 300)}: ${logSafe(redactCredentials(String((error as Error).stack ?? error)))}`);
    if (res.headersSent) {
      res.end();
    } else {
      json(res, 500, { error: "Something went wrong on Kurviq's server" });
    }
  };

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://kurviq"); // NOSONAR S5332: a parsing base for the request path only, no request is made
    try {
      if (url.pathname === "/api/health") {
        const report = await health({ sql, rooms, startedAt, build: config.build });
        json(res, report.ok ? 200 : 503, report);
        return;
      }
      const id = await identityOf(req);
      if (!id) {
        throw new HttpError(401, "Requests come through kurviq.com only");
      }
      if (!(await route(id, req, res, url))) {
        throw new HttpError(404, "Not found");
      }
    } catch (error) {
      answerError(req, res, url, error);
    }
  });

  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_MESSAGE_BYTES });
  const LIVE = /^\/api\/scenes\/([0-9a-f-]{36})\/live$/;

  server.on("upgrade", async (req, socket, head) => {
    const refuse = (status: number, text: string) => {
      socket.write(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\n\r\n`);
      socket.destroy();
    };
    try {
      if (await agentUpgrade(stateCtx, req, socket, head, () => identityOf(req))) {
        return;
      }
      const url = new URL(req.url ?? "/", "http://kurviq"); // NOSONAR S5332: a parsing base for the request path only, no request is made
      const match = LIVE.exec(url.pathname);
      const id = match ? await identityOf(req) : null;
      if (!match || !id) {
        refuse(401, "Unauthorized");
        return;
      }
      if (isServerTab(id.user)) {
        refuse(403, "Forbidden"); // a server tab joins no room (./serverTabRoutes.ts)
        return;
      }
      const user = id.user ? await userOf(sql, id.user) : null;
      if (await sessionGone(id.user?.sid)) {
        refuse(401, "Unauthorized"); // its session ended (a Worker isolate still had it cached): no socket that outlives it
        return;
      }
      const { role } = await sceneFor(ctx, match[1], user, user ? "live.join" : "scene.read");
      if (!user) {
        refuse(403, "Sign in to join live"); // guests get the public snapshot, not a socket
        return;
      }
      const sceneId = match[1];
      // the room is looked up at the tab's hello (the one open then), which reads its access again
      // the socket is the account's from here on (closed with its other sockets at "sign out everywhere"); its sign-in is checked again as it joins and before each change commits
      const sid = id.user?.sid;
      // the session is read again as the tab joins (after the socket is tracked): a logout on that device while this upgrade waited is seen there
      const live = { signedInAt: id.user?.signedInAt ?? 0, sid, track: (conn: Conn) => rooms.track(conn, sid) };
      wss.handleUpgrade(req, socket, head, (ws) => attachSocket(() => rooms.get(sceneId), ws, user, role, undefined, live));
    } catch (error) {
      refuse(error instanceof HttpError ? error.status : 500, error instanceof HttpError ? "Refused" : "Error");
    }
  });

  server.listen(config.port, () => console.log(`[server] listening on ${config.port} (build ${config.build})`));

  let stopping = false;
  const shutdown = () => {
    if (stopping) return;
    stopping = true;
    console.log("[server] stopping: closing sockets (1012), finishing requests");
    server.close();
    clearInterval(sessionSweep);
    serverTabsOf(stateCtx).stopAll();
    rooms.closeAll();
    snapshots?.stop();
    setTimeout(async () => {
      await stopStats();
      await sql.end({ timeout: 5 });
      process.exit(0);
    }, 1_500).unref();
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}
