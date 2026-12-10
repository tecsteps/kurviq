// The restore drill (.github/workflows/restore-drill.yml, docs/server/RUNBOOK.md):
// the newest backup in R2 (kurviq-backups, EU), through Cloudflare's API,
// decrypted with age and restored into the Postgres at PG* / localhost:5432;
// then checks that the schema is there and the backup is recent.
//
// Env: CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID, AGE_IDENTITY (AGE-SECRET-KEY-…),
// optional PGHOST/PGPORT/PGUSER/PGPASSWORD/PGDATABASE (default kurviq@localhost),
// MAX_AGE_HOURS (default 26), KEEP=1 keeps the decrypted dump (./restore.dump).
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const { CLOUDFLARE_API_TOKEN: token, CLOUDFLARE_ACCOUNT_ID: account, AGE_IDENTITY: identity } = process.env;
if (!token || !account || !identity?.startsWith("AGE-SECRET-KEY-")) {
  console.error("CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID and AGE_IDENTITY are needed");
  process.exit(1);
}
const BUCKET = "kurviq-backups";
const base = `https://api.cloudflare.com/client/v4/accounts/${account}/r2/buckets/${BUCKET}`;
const headers = { Authorization: `Bearer ${token}`, "cf-r2-jurisdiction": "eu" };

const list = async (prefix) => {
  const keys = [];
  let cursor = "";
  for (;;) {
    const page = cursor ? `&cursor=${encodeURIComponent(cursor)}` : "";
    const res = await fetch(`${base}/objects?prefix=${encodeURIComponent(prefix)}&per_page=1000${page}`, { headers });
    const body = await res.json();
    if (!body.success) throw new Error(`list ${prefix}: ${JSON.stringify(body.errors)}`);
    keys.push(...body.result.map((object) => object.key));
    cursor = body.result_info?.cursor;
    if (!body.result_info?.is_truncated || !cursor) return keys;
  }
};

const month = (date) => `db/${date.toISOString().slice(0, 4)}/${date.toISOString().slice(5, 7)}/`;
const now = new Date();
const lastMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 15));
const keys = [...(await list(month(lastMonth))), ...(await list(month(now)))].filter((key) => /^db\/\d{4}\/\d{2}\/\d{2}\/\d{4}\.dump\.age$/.test(key)).sort((a, b) => a.localeCompare(b));
const newest = keys.at(-1);
if (!newest) throw new Error("no backup found");
const [, y, m, d, hm] = /^db\/(\d{4})\/(\d{2})\/(\d{2})\/(\d{4})/.exec(newest);
const takenAt = new Date(`${y}-${m}-${d}T${hm.slice(0, 2)}:${hm.slice(2)}:00Z`);
const ageHours = (now - takenAt) / 3_600_000;
console.log(`[drill] ${keys.length} backups, newest ${newest} (${ageHours.toFixed(1)} h old)`);

const res = await fetch(`${base}/objects/${newest}`, { headers });
if (!res.ok) throw new Error(`download: ${res.status}`);
const dir = mkdtempSync(path.join(tmpdir(), "kurviq-drill-"));
try {
  const encrypted = path.join(dir, "backup.age");
  const identityFile = path.join(dir, "identity");
  const dump = process.env.KEEP === "1" ? path.resolve("restore.dump") : path.join(dir, "backup.dump");
  writeFileSync(encrypted, Buffer.from(await res.arrayBuffer()));
  writeFileSync(identityFile, `${identity}\n`, { mode: 0o600 });
  execFileSync("age", ["-d", "-i", identityFile, "-o", dump, encrypted]); // NOSONAR S4036: the drill runs in CI or by hand with the runner's own PATH (apt-installed tools)
  const env = { ...process.env, PGHOST: process.env.PGHOST ?? "localhost", PGPORT: process.env.PGPORT ?? "5432", PGUSER: process.env.PGUSER ?? "kurviq", PGPASSWORD: process.env.PGPASSWORD ?? "kurviq", PGDATABASE: process.env.PGDATABASE ?? "kurviq" };
  execFileSync("pg_restore", ["--no-owner", "--no-privileges", "--exit-on-error", "-d", env.PGDATABASE, dump], { env, stdio: "inherit" }); // NOSONAR S4036: the runner's own PATH (apt-installed tools)
  const query = (q) => execFileSync("psql", ["-At", "-v", "ON_ERROR_STOP=1", "-c", q], { env, encoding: "utf8" }).trim(); // NOSONAR S4036: the runner's own PATH (apt-installed tools)
  const migrations = query("select string_agg(name, ', ' order by name) from schema_migrations");
  const counts = query("select (select count(*) from users) || ' users, ' || (select count(*) from scenes) || ' scenes, ' || (select count(*) from elements) || ' elements, ' || (select count(*) from ops) || ' ops'");
  console.log(`[drill] restored: migrations ${migrations}; ${counts}`);
  if (!migrations.includes("001_init.sql")) throw new Error("schema missing");
  const maxAge = Number(process.env.MAX_AGE_HOURS ?? 26);
  if (ageHours > maxAge) throw new Error(`the newest backup is ${ageHours.toFixed(1)} h old (more than ${maxAge} h)`);
  console.log("[drill] ok");
} finally {
  rmSync(dir, { recursive: true, force: true });
}
