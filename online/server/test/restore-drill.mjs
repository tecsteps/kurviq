// The restore drill (.github/workflows/restore-drill.yml, docs/server/RUNBOOK.md):
// the newest backup in R2 (kurviq-backups, EU), through Cloudflare's API,
// decrypted with age and restored into the Postgres at PG* / localhost:5432;
// then checks that the schema is there and the backup is recent.
//
// A backup is a manifest (db/YYYY/MM/DD/HHMM/manifest.json, written last) and
// its parts (…/000.age, 001.age, …: one age file cut in pieces), or, as
// written before, one object db/YYYY/MM/DD/HHMM.dump.age. Parts are streamed
// to disk one after the other and checked against the manifest (size,
// SHA-256): memory stays small whatever the size of the backup.
//
// Env: CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID, AGE_IDENTITY (AGE-SECRET-KEY-…),
// optional PGHOST/PGPORT/PGUSER/PGPASSWORD/PGDATABASE (default kurviq@localhost),
// MAX_AGE_HOURS (default 26; with BACKUP only when given), KEEP=1 keeps the decrypted dump (./restore.dump),
// BACKUP=db/YYYY/MM/DD/HHMM restores that backup instead of the newest (no freshness check unless MAX_AGE_HOURS is set),
// R2_API_BASE replaces Cloudflare's bucket URL (tests: a local stand-in).
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createWriteStream, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { once } from "node:events";
import { tmpdir } from "node:os";
import path from "node:path";

const { CLOUDFLARE_API_TOKEN: token, CLOUDFLARE_ACCOUNT_ID: account, AGE_IDENTITY: identity } = process.env;
if (!token || !account || !identity?.startsWith("AGE-SECRET-KEY-")) {
  console.error("CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID and AGE_IDENTITY are needed");
  process.exit(1);
}
const BUCKET = "kurviq-backups";
const base = process.env.R2_API_BASE ?? `https://api.cloudflare.com/client/v4/accounts/${account}/r2/buckets/${BUCKET}`;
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

const object = async (key) => {
  const res = await fetch(`${base}/objects/${key}`, { headers });
  if (!res.ok) throw new Error(`download ${key}: ${res.status}`);
  return res;
};

/** the finished backups among the keys, oldest first: {prefix, manifest} (parts) or {prefix, single} (one object, as before) */
const backupsOf = (keys) =>
  keys
    .map((key) => {
      const manifest = /^(db\/\d{4}\/\d{2}\/\d{2}\/\d{4})\/manifest\.json$/.exec(key);
      const single = /^(db\/\d{4}\/\d{2}\/\d{2}\/\d{4})\.dump\.age$/.exec(key);
      if (manifest) return { prefix: manifest[1], manifest: key };
      return single ? { prefix: single[1], single: key } : null;
    })
    .filter(Boolean)
    .sort((a, b) => a.prefix.localeCompare(b.prefix));

/** a part's key: its number with at least 3 digits (as ../src/backup.ts partKey writes it: 000 … 999, 1000 …) */
const partKey = (prefix, index) => `${prefix}/${String(index).padStart(3, "0")}.age`;

/** one object appended to the open file (and to `hashes`), streamed */
const append = async (key, out, hashes) => {
  let bytes = 0;
  for await (const chunk of (await object(key)).body) {
    for (const hash of hashes) hash.update(chunk);
    bytes += chunk.length;
    if (!out.write(chunk)) await once(out, "drain");
  }
  return bytes;
};

/** the backup's age file written to `file`: its parts in the manifest's order, each checked */
const download = async (backup, file) => {
  const out = createWriteStream(file, { mode: 0o600 });
  try {
    if (backup.single) {
      await append(backup.single, out, []);
      return;
    }
    const manifest = await (await object(backup.manifest)).json();
    if (manifest.format !== "kurviq-backup-1" || !manifest.parts?.length) throw new Error(`${backup.manifest}: not a backup manifest`);
    const whole = createHash("sha256");
    for (const [index, part] of manifest.parts.entries()) {
      if (part.key !== partKey(backup.prefix, index)) throw new Error(`${backup.manifest}: part ${index} is ${part.key}`);
      const own = createHash("sha256");
      const bytes = await append(part.key, out, [own, whole]); // NOSONAR S9382: the parts go to the file in order
      if (bytes !== part.bytes || own.digest("hex") !== part.sha256) throw new Error(`${part.key}: not the part the manifest names`);
    }
    if (whole.digest("hex") !== manifest.sha256) throw new Error(`${backup.manifest}: the parts don't add up`);
  } finally {
    out.end();
    await once(out, "close");
  }
};

const month = (date) => `db/${date.toISOString().slice(0, 4)}/${date.toISOString().slice(5, 7)}/`;
const now = new Date();
const lastMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 15));
const chosen = process.env.BACKUP?.replace(/(\/manifest\.json|\.dump\.age)$/, "");
const backups = backupsOf(chosen ? await list(chosen) : [...(await list(month(lastMonth))), ...(await list(month(now)))]).filter((b) => !chosen || b.prefix === chosen);
const backup = backups.at(-1);
if (!backup) throw new Error(chosen ? `no finished backup ${chosen}` : "no backup found");
const [, y, m, d, hm] = /^db\/(\d{4})\/(\d{2})\/(\d{2})\/(\d{4})/.exec(backup.prefix);
const takenAt = new Date(`${y}-${m}-${d}T${hm.slice(0, 2)}:${hm.slice(2)}:00Z`);
const ageHours = (now - takenAt) / 3_600_000;
console.log(`[drill] ${backups.length} backups, ${chosen ? "chosen" : "newest"} ${backup.manifest ?? backup.single} (${ageHours.toFixed(1)} h old)`);

const dir = mkdtempSync(path.join(tmpdir(), "kurviq-drill-"));
try {
  const encrypted = path.join(dir, "backup.age");
  const identityFile = path.join(dir, "identity");
  const dump = process.env.KEEP === "1" ? path.resolve("restore.dump") : path.join(dir, "backup.dump");
  await download(backup, encrypted);
  writeFileSync(identityFile, `${identity}\n`, { mode: 0o600 });
  execFileSync("age", ["-d", "-i", identityFile, "-o", dump, encrypted]); // NOSONAR S4036: the drill runs in CI or by hand with the runner's own PATH (apt-installed tools)
  const env = { ...process.env, PGHOST: process.env.PGHOST ?? "localhost", PGPORT: process.env.PGPORT ?? "5432", PGUSER: process.env.PGUSER ?? "kurviq", PGPASSWORD: process.env.PGPASSWORD ?? "kurviq", PGDATABASE: process.env.PGDATABASE ?? "kurviq" };
  execFileSync("pg_restore", ["--no-owner", "--no-privileges", "--exit-on-error", "-d", env.PGDATABASE, dump], { env, stdio: "inherit" }); // NOSONAR S4036: the runner's own PATH (apt-installed tools)
  const query = (q) => execFileSync("psql", ["-At", "-v", "ON_ERROR_STOP=1", "-c", q], { env, encoding: "utf8" }).trim(); // NOSONAR S4036: the runner's own PATH (apt-installed tools)
  const migrations = query("select string_agg(name, ', ' order by name) from schema_migrations");
  const counts = query("select (select count(*) from users) || ' users, ' || (select count(*) from scenes) || ' scenes, ' || (select count(*) from elements) || ' elements, ' || (select count(*) from ops) || ' ops'");
  console.log(`[drill] restored: migrations ${migrations}; ${counts}`);
  if (!migrations.includes("001_init.sql")) throw new Error("schema missing");
  // the newest backup must be recent; a backup chosen by hand (BACKUP) is as old as it is, unless MAX_AGE_HOURS asks
  const maxAge = process.env.MAX_AGE_HOURS ?? (chosen ? null : "26");
  if (maxAge !== null && ageHours > Number(maxAge)) throw new Error(`the ${chosen ? "chosen" : "newest"} backup is ${ageHours.toFixed(1)} h old (more than ${maxAge} h)`);
  console.log("[drill] ok");
} finally {
  rmSync(dir, { recursive: true, force: true });
}
