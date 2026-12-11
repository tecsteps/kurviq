// The one-time copy of D1 (kurviq-feedback) to Postgres, step 1 (phase 6,
// docs/server/RUNBOOK.md): reads every row of the tables that move (feedback,
// contact_messages, pub_links, stats_hourly, stats_daily) from the remote D1
// with wrangler (only SELECTs: D1 stays as it is) into one JSON file, which
// the server copies with `node server.mjs --import-d1 <file>` (step 2,
// online/server/src/d1Import.ts). The file holds contact messages (names,
// email addresses): keep it out of the repo and delete it once copied.
//
//   cd online && node d1-export.mjs        (writes ~/kurviq-d1-export.json)
//
// KURVIQ_D1_LOCAL=1 reads wrangler dev's local D1 instead (a rehearsal).
import { spawnSync } from "node:child_process";
import { lstatSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { readEnvFiles } from "../scripts/env.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PAGE = 500;

/** the tables and the column they are read in order of (stable pages) */
export const TABLES = [
  ["feedback", "id"],
  ["contact_messages", "id"],
  ["pub_links", "name"],
  ["stats_hourly", "hour, metric, dim"],
  ["stats_daily", "day, metric, dim"],
];

/** the rows of wrangler's `d1 execute --json` answer (an array of statement results) */
export const rowsOfWranglerJson = (stdout) => {
  const parsed = JSON.parse(stdout);
  const results = Array.isArray(parsed) ? parsed : [parsed];
  if (results.some((result) => result?.success === false)) {
    throw new Error(`D1 refused: ${stdout.slice(0, 300)}`);
  }
  return results.flatMap((result) => (Array.isArray(result?.results) ? result.results : []));
};

const query = (sql) => {
  const env = { ...process.env };
  for (const [name, value] of Object.entries(readEnvFiles())) {
    if (name.startsWith("CLOUDFLARE_") && value) {
      env[name] = value;
    }
  }
  const where = process.env.KURVIQ_D1_LOCAL === "1" ? "--local" : "--remote";
  const run = spawnSync("npx", ["wrangler", "d1", "execute", "kurviq-feedback", where, "--json", "--command", sql], { cwd: HERE, env, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 }); // NOSONAR S4036: an operator's one-time script runs the operator's own npx from PATH
  if (run.status !== 0) {
    throw new Error(`wrangler failed (${run.status}): ${(run.stderr || run.stdout || "").slice(0, 500)}`);
  }
  return rowsOfWranglerJson(run.stdout);
};

/** every row of a table, a page at a time */
export const readTable = (table, order, ask = query) => {
  const rows = [];
  for (let offset = 0; ; offset += PAGE) {
    const page = ask(`SELECT * FROM ${table} ORDER BY ${order} LIMIT ${PAGE} OFFSET ${offset}`);
    rows.push(...page);
    if (page.length < PAGE) {
      return rows;
    }
  }
};

/** the export's file name, always in the home folder (never a path from the command line) */
export const EXPORT_NAME = "kurviq-d1-export.json";

/**
 * The file the export is written to: `~/kurviq-d1-export.json` (it holds
 * names and email addresses, so it never lands in the repo), else an Error
 * if that name is a link (the export never writes through a link).
 */
export const exportTarget = (home = homedir()) => {
  const file = path.join(home, EXPORT_NAME);
  if (lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink()) {
    return new Error(`refused: ${file} is a link`);
  }
  return file;
};

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const target = exportTarget();
  if (target instanceof Error) {
    console.error(`[d1-export] ${target.message}`);
    process.exit(2);
  }
  const data = {};
  for (const [table, order] of TABLES) {
    data[table] = readTable(table, order);
    console.log(`[d1-export] ${table}: ${data[table].length} rows`);
  }
  writeFileSync(target, JSON.stringify(data), { mode: 0o600 });
  console.log(`[d1-export] written to ${target}`);
}
