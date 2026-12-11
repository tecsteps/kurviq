// Kurviq's server (docs/server/RUNBOOK.md): the scene API and the live rooms
// behind the Cloudflare Worker, or (KURVIQ_ROLE=jobs) the background jobs.
// It listens only on the Docker network; Cloudflare's tunnel brings the
// requests, the Worker signs who asks (./edge.ts).

import { createServer } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { WebSocketServer } from "ws";

import { handleAccount } from "./account";
import { handleApi, sceneFor } from "./api";
import { handleImport } from "./importApi";
import { backupOnce, runBackups } from "./backup";
import { loadConfig } from "./config";
import { connect, ensureAppRole, migrate } from "./db";
import { verifyEdge } from "./edge";
import { health } from "./health";
import { HttpError, json, logSafe } from "./http";
import { attachSocket, MAX_MESSAGE_BYTES } from "./live";
import { blobsOf } from "./r2";
import { Rooms, roomStoreOf } from "./room/rooms";
import { startFilesGc } from "./filesGc";
import { runJobs } from "./jobs";
import { userOf } from "./store";
import { PublicSnapshots } from "./publicSnapshot";
import { handleSharing } from "./sharing";
import { driveBackupCheckCli, driveBackupJobs, driveBackupRoute } from "./driveBackupMain";

import { agentUpgrade } from "./agents/routes";
import { handleServerState } from "./serverState";
import { grantRevokerOf } from "./signIn";
import { initStats } from "./stats";
import { importD1Cli } from "./d1Import";
import { startRetention } from "./retention";

import type { AccountCtx } from "./account";
import type { SharingCtx } from "./sharing";
import type { StateCtx } from "./serverState";

const HERE = path.dirname(fileURLToPath(import.meta.url));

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
  const stateCtx: StateCtx = { sql, config };
  // deleting an account also ends its sessions: Kurviq's grant at Google they hold is revoked by the deletion
  const accountCtx: AccountCtx = { ...ctx, revokeGrant: (userId) => grantRevokerOf(stateCtx, userId) };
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
      if (await handleServerState(stateCtx, id, req, res, url)) {
        return;
      }
      if (!(await backupRoute(id, req, res, url)) && !(await handleAccount(accountCtx, id, req, res, url)) && !(await handleImport(ctx, id, req, res, url)) && !(await handleSharing(ctx, id, req, res, url)) && !(await handleApi(ctx, id, req, res, url))) {
        throw new HttpError(404, "Not found");
      }
    } catch (error) {
      if (error instanceof HttpError) {
        json(res, error.status, { error: error.message, ...error.extra });
      } else {
        console.error(`[server] ${logSafe(req.method, 10)} ${logSafe(url.pathname, 300)}: ${logSafe((error as Error).stack ?? error)}`);
        if (!res.headersSent) {
          json(res, 500, { error: "Something went wrong on Kurviq's server" });
        } else {
          res.end();
        }
      }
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
      const user = id.user ? await userOf(sql, id.user) : null;
      const { role } = await sceneFor(ctx, match[1], user, user ? "live.join" : "scene.read");
      if (!user) {
        refuse(403, "Sign in to join live"); // guests get the public snapshot, not a socket
        return;
      }
      const sceneId = match[1];
      // the room is looked up at the tab's hello (the one open then), which reads its access again
      wss.handleUpgrade(req, socket, head, (ws) => attachSocket(() => rooms.get(sceneId), ws, user, role));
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
