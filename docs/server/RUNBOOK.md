# Kurviq server runbook

Kurviq cloud scenes (`specs/2026-12-10-cloud-scenes-concept.html`) run on a
Hetzner server behind Cloudflare. This is how it is set up, deployed, backed
up, restored and checked. Secrets are never in the repo, the image or CI logs.

## What runs where

```
browser ──https──▶ Cloudflare (kurviq.com, Worker online/worker)
                     │  static app, sign-in, /api/scenes/… → signs who asks (EDGE_SECRET)
                     ▼
            origin.kurviq.com  (Cloudflare Access: only the Worker's service token)
                     │  Cloudflare Tunnel "kurviq" (no open port on the server)
                     ▼
  Hetzner, /opt/kurviq (Docker Compose project "kurviq")
    tunnel   cloudflared, connects out to Cloudflare
    app      node server.mjs            API + live rooms (KURVIQ_ROLE=app)
    jobs     node server.mjs            background jobs  (KURVIQ_ROLE=jobs)
    backup   node server.mjs --backup   hourly pg_dump | age → R2 (through the Worker)
    migrate  node server.mjs --migrate  one-shot, before app and jobs start
    db       postgres:17-alpine, data in /opt/kurviq/pgdata
    tabs        Chromium + control API :8091  server tabs (profile "tabs", see "Server tabs")
    tabs-proxy  CONNECT proxy :3128          the tabs' only way out (kurviq.com:443)
```

- **R2** (EU): `kurviq-files` (images `f/<sha256>`, snapshots `snap/` 30 days,
  `daily/` 1 year) and `kurviq-backups` (expire after 15 days, bucket lock 14
  days). The server holds **no R2 credentials**: it asks the Worker's
  `/internal/blob/…`, signed with EDGE_SECRET (`online/worker/blobs.ts`);
  backups are write-only from the server.
- **Database roles**: `kurviq` owns the schema (migrations, backups);
  `kurviq_app` (app, jobs) reads and writes rows only.

The server is **`kurviq-1`** (Hetzner Cloud id 175549775, CX33, `nbg1`,
Ubuntu 24.04, IPv4 94.130.181.173, IPv6 2a01:4f8:1c16:f879::/64), Kurviq's
own since 2026-12-11. Hetzner firewall `kurviq-1-fw` (id 12321097): inbound
only 22/tcp; sshd keys only (`/etc/ssh/sshd_config.d/00-kurviq.conf`), root
password locked, Hetzner SSH key `id_ed25519` (113146496). Reach it as
`ssh kurviq-1` (an SSH host alias: `Host kurviq-1` / `HostName 94.130.181.173` /
`User root` in `~/.ssh/config`; the stats commands in `CLAUDE.md` use it).
Before, Kurviq ran on the shared prototype host `allagentsgo`
(188.34.203.29); since the move nothing of Kurviq's is left there (progress
log, 2026-12-11).

## Secrets

| where | what |
|---|---|
| `/opt/kurviq/.env` (mode 600, by hand) | `POSTGRES_PASSWORD`, `KURVIQ_APP_DB_PASSWORD`, `EDGE_SECRET`, `BLOB_ORIGIN=https://kurviq.com`, `BACKUP_AGE_RECIPIENT` (public key), `TUNNEL_TOKEN`, `KURVIQ_BACKUPS=on` |
| Worker secrets (`wrangler secret put`) | `EDGE_SECRET`, `CF_ACCESS_CLIENT_ID`, `CF_ACCESS_CLIENT_SECRET`, `CLOUD_OWNERS` (emails, comma separated) |
| `/opt/kurviq/.env`, optional (not secret) | `GOOGLE_API_BASE`: where the Drive import asks Google who owns a file (default `https://www.googleapis.com`, right for production; local tests: `http://localhost:8790/fake-google`). The import sends the user's Google access token per request (`X-Google-Token`); it is never stored or logged |
| `/opt/kurviq/.env`, the Drive backup | `DRIVE_TOKEN_KEY` (base64 of 32 random bytes: `openssl rand -base64 32`; app and jobs seal / open the Google refresh tokens of users who turned the backup on), `GOOGLE_CLIENT_SECRET` (the Worker's OAuth client secret, jobs only: they refresh the access tokens). `GOOGLE_CLIENT_ID` defaults to the public id in `online/google.json`. Without `DRIVE_TOKEN_KEY` the backup can't be turned on; without the client secret the jobs don't run it |
| `/opt/kurviq/.env`, server tabs | `TABS_SECRET` (`openssl rand -hex 32`; app and tabs share it: the bearer of the tabs' control API), `COMPOSE_PROFILES=tabs` (turns the services on), `SERVER_TAB` (`off` / `owner` / `on`), `SERVER_TAB_OWNERS` (emails for `owner`, comma separated), `SERVER_TAB_MAX=6` (default 2; `TABS_MAX` follows it). See "Server tabs" |
| GitHub secret | `KURVIQ_BACKUP_AGE_IDENTITY` (restore drill) |
| password manager | the age identity (`AGE-SECRET-KEY-…`): **without it no backup can be read** |
| repo `.env` (local, never committed) | copies of all of the above as `KURVIQ_*` |

Every `docker compose` command by hand needs the exports from "Compose
commands by hand" below first.

Rotating `EDGE_SECRET`: set the new value in the Worker and in
`/opt/kurviq/.env` within a minute of each other, then
`docker compose --env-file .env up -d` (requests in between fail with 401 and
are retried by the tabs). A user turning the Drive backup on in that minute
gets "sign in again" (the token's handover is encrypted with a key derived
from `EDGE_SECRET`) and simply turns it on again.

Rotating `DRIVE_TOKEN_KEY`: move the old value to `DRIVE_TOKEN_KEY_PREVIOUS`,
put a new one into `DRIVE_TOKEN_KEY`, `docker compose --env-file .env up -d`.
Tokens sealed before still open; they are sealed with the new key the next
time the user turns the backup on. Drop `DRIVE_TOKEN_KEY_PREVIOUS` once no
account needs it (or accept that those users turn the backup on again).
Losing the key only stops the backups (Settings asks to turn it on again);
no scene is lost.

## Deploys (pull, no SSH from GitHub)

1. A push to `main` runs `.github/workflows/deploy-kurviq.yml`. Its job
   `server` builds the server, migrates a fresh Postgres and runs
   `online/server/test/smoke.mjs`. If `online/server/` or `scenes-mcp/`
   changed, it moves the branch **`server-release`** to the commit.
2. On the server, `kurviq-deploy.timer` runs `/opt/kurviq/kurviq-deploy.sh`
   every 2 minutes: if `server-release` moved, it builds the image from the
   public repo (`docker build -f online/server/Dockerfile`), runs `migrate`,
   then `docker compose up -d` (app and jobs restart; tabs reconnect). With
   `COMPOSE_PROFILES=tabs` it also builds the tabs image
   (`online/tabs/Dockerfile`), and rebuilds it weekly ("Server tabs").
   Changes in `online/tabs/` move `server-release` too.
3. Check: `ssh kurviq-1 'cd /opt/kurviq && docker compose exec -T app wget -qO- localhost:8080/api/health'`
   shows `"build"` = the first 12 characters of the commit
   (`https://kurviq.com/api/health` only says `{"ok":true}`); the deploy log
   is `journalctl -u kurviq-deploy`.

**Rollback**: `ssh kurviq-1 'echo <older commit> > /opt/kurviq/pin && /opt/kurviq/kurviq-deploy.sh'`
(the last 3 images are kept, so no build). The timer keeps the pinned commit
until `rm /opt/kurviq/pin`; then it goes back to `server-release`.
Migrations only add (expand, then contract), so the older version runs on the
newer schema.

The deploy script itself (`/opt/kurviq/kurviq-deploy.sh`) and the systemd
units are installed by hand from `online/server/deploy/` and never replaced
by a release (a push must not be able to change what runs as root).

Logs: `cd /opt/kurviq && docker compose logs --tail 200 app` (or `jobs`,
`backup`, `tunnel`, `db`). Deploy log: `journalctl -u kurviq-deploy -n 50`.

## Backups and the restore drill

- Hourly: `backup` dumps (`pg_dump --format=custom`), encrypts with the
  public age key and streams the encrypted dump to `kurviq-backups` in parts
  of at most 32 MiB (`db/YYYY/MM/DD/HHMM/000.age`, `001.age`, … `999.age`,
  `1000.age`, …: at least 3 digits, at most 6; writer, Worker and drill
  take the same names; the container never holds more than about one part),
  then writes
  `db/YYYY/MM/DD/HHMM/manifest.json` **last** (the parts in order with size
  and SHA-256, and the whole file's SHA-256). A backup without its manifest
  is unfinished and never restored (its parts expire with the bucket's
  lifecycle). The parts concatenated are one age file. Backups made before
  2026-12-12 are one object `db/YYYY/MM/DD/HHMM.dump.age` and stay
  restorable (the drill reads both). Each manifest is noted in
  `backups_done`; `/api/health` answers 503 when the last is older than
  2 hours. The Worker takes a backup key only from 15 minutes ahead to 3
  hours behind its clock (a big backup's last parts come late); deploy the
  Worker before a server that writes a new key format.
- **The largest backup that can finish**: not what the key names allow
  (1,000,000 parts). The manifest must be written within those 3 hours,
  so a backup completes only if dump, encryption and upload get through
  it in about 3 hours (at 20 to 50 MB/s through the Worker: roughly 200 to
  500 GB); and the manifest (about 130 bytes per part: key, size and
  SHA-256 as JSON) must fit one Worker request of 95 MiB (some 750,000
  parts, about 23 TiB: never the limit before the 3 hours are). A backup that takes longer never gets its
  manifest (the Worker refuses its late keys) and `/api/health` turns 503
  after 2 hours without one: then widen the Worker's window
  (`BACKUP_BEHIND_MS` in `online/worker/blobs.ts`) first.
- One backup by hand, as files: download the manifest and its parts in order
  and `cat 000.age 001.age … > backup.age` (or let the drill do it, below).
- One now: `docker compose --env-file .env run --rm backup node server.mjs --backup --once`.
- **Restore drill**: `.github/workflows/restore-drill.yml`, every Monday and
  by hand (`gh workflow run restore-drill.yml`): newest finished backup
  (manifest, or one object as before) → its parts streamed to disk and
  checked against the manifest → decrypt → `pg_restore` into an empty
  Postgres → checks, among them that the newest backup is at most
  `MAX_AGE_HOURS` (26) old. `BACKUP=db/YYYY/MM/DD/HHMM` takes that backup
  instead of the newest; a backup chosen that way is not checked for its
  age (unless `MAX_AGE_HOURS` is given too). The unit test `scenes-plugin/test/cloudStorage.test.ts`
  runs a backup in parts through the Worker's blob route and this drill
  against local stand-ins (needs `KURVIQ_TEST_PG`, `age`, Postgres 17
  tools). Locally:

  ```bash
  set -a; . ./.env; set +a
  AGE_IDENTITY=$KURVIQ_BACKUP_AGE_IDENTITY PGHOST=127.0.0.1 PGPORT=55432 PGUSER=kurviq PGPASSWORD= PGDATABASE=<empty db> \
    node online/server/test/restore-drill.mjs
  ```

## Retention and files-gc (jobs)

- `retention` (hourly, `src/retention.ts`): feedback, contact messages,
  sessions, used agent codes, the trash after 30 days, and each scene's
  **History older than 30 days** (`ops`, `element_versions`, `scene_docs`;
  up to 200 scenes per run, one transaction each). Always kept: every change
  of the last 30 days, the scene's newest change, each element's newest
  version and the newest doc before the oldest change kept (so every version
  still listed in History opens complete), and the element versions an
  imported Drive file was merged as (`drive_files.drive_state`, the merge
  bases of its next import). The ids of the changes that go stay in
  `landed_batches` (scene, batch id, seq, time) for 60 days (the app asks for 59): a tab that
  reconnects after a long sleep with an unanswered change still learns it
  landed and doesn't send it again; retention deletes them after that.
  `GET /api/scenes/<id>/changes?since=` answers `pruned: true` when the
  history no longer reaches back to `since`. The job's log line says what
  went per table.
- `files-gc` (hourly, `src/filesGc.ts`): images no scene has used for a day,
  each removed from R2 with its `file_blobs` row locked; an upload of the
  same bytes (`claimFile`) waits for it and stores them again.

## Compose commands by hand

The image tag lives in `/opt/kurviq/release`, not in `.env`: without
`KURVIQ_RELEASE` compose looks for `kurviq-server:current`, which does not
exist. Before any `docker compose` command by hand on the server:

```bash
cd /opt/kurviq && export KURVIQ_RELEASE="$(cat release)" KURVIQ_BUILD="$(cut -c1-12 release)"
```

## Restore into production

Only with a verified backup from the last hour, and after telling the owner.

1. On the server (with the exports above):
   `docker compose --env-file .env stop app jobs backup`
2. On your machine: fetch and decrypt the chosen backup with the restore
   drill script, `KEEP=1` and `BACKUP=db/YYYY/MM/DD/HHMM` (without it: the newest). The script always restores too, so give it an
   empty scratch database (Postgres 17 tools first in `PATH`, e.g.
   `PATH=/opt/homebrew/opt/postgresql@17/bin:$PATH`; it writes `./restore.dump`).
   Copy it over: `scp restore.dump kurviq-1:/opt/kurviq/restore.dump`,
   then delete the local copy.
3. `docker compose --env-file .env exec -T db dropdb -U kurviq kurviq && docker compose --env-file .env exec -T db createdb -U kurviq kurviq`
4. `docker compose --env-file .env exec -T db pg_restore -U kurviq -d kurviq --no-owner --exit-on-error < restore.dump && rm restore.dump`
5. `docker compose --env-file .env run --rm migrate && docker compose --env-file .env up -d`
   (migrate also re-grants `kurviq_app`).

## Move to a new server

The new server must not start its `tunnel` before its database holds the
restored data: Cloudflare sends traffic to every connector that is up. So the
first build is done by hand (not by the deploy script, whose `up -d` starts
everything) and the timer stays off until the cutover.

1. Create the server (`nbg1`, Ubuntu LTS, the SSH key, no root password),
   Hetzner firewall: SSH only. sshd keys only:
   `/etc/ssh/sshd_config.d/00-kurviq.conf` with `PasswordAuthentication no`,
   `KbdInteractiveAuthentication no`, `PermitRootLogin prohibit-password`;
   `systemctl reload ssh`; `passwd -l root`. Easiest as cloud-init
   `user_data` at creation (`write_files` for the drop-in, `runcmd` for the
   rest). **Reusing a server** (rebuild): Hetzner keeps the server's original
   `user_data` and SSH keys and applies them again on a rebuild, so a plain
   rebuild brings back the old project's users, packages and keys. Rebuild
   with Kurviq's own `user_data` (it replaces the stored one; let its
   `runcmd` write `/root/.ssh/authorized_keys` with only Kurviq's key), then
   check `/home`, `authorized_keys` and `sshd -T` before going on. The
   project's primary IP limit (10) can block a new server: see the log.
   Add the SSH alias (see "What runs where").
2. Docker from Docker's apt repository (`docker-ce docker-ce-cli
   containerd.io docker-buildx-plugin docker-compose-plugin`, see
   docs.docker.com/engine/install/ubuntu) and `git`.
3. `install -d -m 700 /opt/kurviq`; `/opt/kurviq/.env` (mode 600, the same
   values as the old server, typed over SSH from the repo `.env`);
   `install -m 700 kurviq-deploy.sh /opt/kurviq/`, the two units into
   `/etc/systemd/system/`, `systemctl daemon-reload`. **Don't enable the
   timer yet.**
4. First build without starting the stack, at the commit the old server runs
   (`cat /opt/kurviq/release` there):

   ```bash
   cd /opt/kurviq && C=<commit>
   git clone --quiet --filter=blob:none --no-checkout https://github.com/tecsteps/kurviq.git src
   git -C src -c advice.detachedHead=false checkout --quiet "$C"
   docker build --quiet -f src/online/server/Dockerfile -t "kurviq-server:$C" src
   cp src/online/server/deploy/compose.yaml compose.yaml
   echo "$C" > release && echo "$C" > releases
   export KURVIQ_RELEASE="$C" KURVIQ_BUILD="$(echo "$C" | cut -c1-12)"
   docker compose --env-file .env up -d db && docker compose --env-file .env run --rm migrate
   ```
5. Rehearse: restore the newest backup into it ("Restore into production",
   steps 2–4, then only `run --rm migrate`) and compare counts with the old
   server.
6. Cutover: take a backup on the old server
   (`docker compose --env-file .env run --rm backup node server.mjs --backup --once`)
   and check it decrypts; stop the old timer, then `app jobs tunnel backup`;
   take the final dump there with the backup's own options (no IP-derived
   stats data: `DUMP_EXCLUDES` in `src/backup.ts`) and stream it to the new
   server through your machine:

   ```bash
   ssh root@<old> 'cd /opt/kurviq && docker compose exec -T db pg_dump -U kurviq --format=custom --compress=6 --no-owner --no-privileges --no-unlogged-table-data --exclude-table-data=stats_hll --exclude-table-data=stats_keys kurviq' \
     | ssh kurviq-1 'cat > /opt/kurviq/final.dump'
   ```

   restore it (steps 3–4 above, with `final.dump`); then
   `docker compose --env-file .env run --rm migrate && docker compose --env-file .env up -d`
   (the new `tunnel` with the same `TUNNEL_TOKEN` takes the traffic).
7. Check: counts per table and an md5 of `scenes` and `elements` (rows as
   text, ordered by key) equal on both; `https://kurviq.com/api/health` 200
   and the server's own health (build, `uptimeS`); the tunnel's connections
   come only from the new IP (Cloudflare API `cfd_tunnel/<id>/connections`);
   `origin.kurviq.com` without the Access token 403, with it but unsigned
   401; then
   `systemctl enable --now kurviq-deploy.timer` and watch
   `journalctl -u kurviq-deploy` once.
8. On the old server: `systemctl disable --now kurviq-deploy.timer`,
   `docker compose down` (data stays in `/opt/kurviq/pgdata`); remove
   `/opt/kurviq`, the units (`daemon-reload`) and the `kurviq-server` and
   `cloudflared` images only after the new server served correctly and one
   of its own backups was restored and checked. Images other projects use
   (e.g. `postgres:17-alpine`) stay; no `docker system prune` or
   `builder prune` on a shared host.

## Local development

```bash
# Postgres 17 (Homebrew or Docker), a scratch database on port 55432
initdb -D /tmp/kq-pg -U kurviq --auth=trust && pg_ctl -D /tmp/kq-pg -o "-p 55432" start && createdb -h 127.0.0.1 -p 55432 -U kurviq kurviq
cd online/server && npm ci && node build.mjs
DATABASE_URL=postgres://kurviq@127.0.0.1:55432/kurviq EDGE_SECRET=test-secret-123 KURVIQ_APP_DB_PASSWORD=app node dist/server.mjs --migrate
GOOGLE_API_BASE=http://localhost:8790/fake-google DATABASE_URL=postgres://kurviq_app:app@127.0.0.1:55432/kurviq EDGE_SECRET=test-secret-123 PORT=18080 node dist/server.mjs
EDGE_SECRET=test-secret-123 node online/server/test/smoke.mjs          # the server alone (the import cases need wrangler dev with the fake Google on :8790)
# the Worker in front (fake Google): online/test/cloud-proxy.mjs (its header says how)
```

Without `BLOB_ORIGIN` images are kept in memory (lost on restart, and not
shared between the app and the jobs process: for the Drive backup with images
point both at the Worker, `BLOB_ORIGIN=http://localhost:8790`).

The Drive backup locally: the jobs process the way compose runs it, with the
fake Google and short timings (2 s quiet, 10 s at most, scan every 2 s), then
`scenes-plugin/test/e2e/cloud-backup.mjs`:

```bash
DRIVE_TOKEN_KEY=$(openssl rand -base64 32)   # for this test only, never in the repo
export DRIVE_TOKEN_KEY GOOGLE_API_BASE=http://localhost:8790/fake-google BLOB_ORIGIN=http://localhost:8790 EDGE_SECRET=test-secret-123
DATABASE_URL=postgres://kurviq_app:app@127.0.0.1:55432/kurviq PORT=18080 node dist/server.mjs &
KURVIQ_ROLE=jobs GOOGLE_CLIENT_ID=$(node -p "require('../google.json').clientId") GOOGLE_CLIENT_SECRET=fake-secret \
  DRIVE_BACKUP_QUIET_S=2 DRIVE_BACKUP_MAX_S=10 DRIVE_BACKUP_SCAN_S=2 DATABASE_URL=postgres://kurviq_app:app@127.0.0.1:55432/kurviq node dist/server.mjs &
node scenes-plugin/test/e2e/cloud-backup.mjs
```

One jobs process per database: every jobs process takes due jobs from the
same table, so a second one left running from another local stack (another
`BLOB_ORIGIN`, fake Google or build) writes some backups without their images
or notes the account as revoked, and cloud-backup.mjs fails a random "the file
has the edit…" step (seen 2026-12-11; with one jobs process it is green in
both `SERVER_STATE` modes). Check with
`SELECT pid, application_name, backend_start FROM pg_stat_activity WHERE datname = '<db>'`
or `ps eww` for `KURVIQ_ROLE=jobs`.

## The switch (SERVER_STATE): freeze, export, import once, switch

Sessions, agents, feedback, contact messages, short links and the statistics
move from the Worker (Durable Objects, D1 `kurviq-feedback`) to Postgres when
`SERVER_STATE` in `online/wrangler.jsonc` goes to `"on"`. The order matters:

1. **Freeze**: deploy the Worker with D1 written by nobody new for the
   minutes of the copy (keep `SERVER_STATE` off; accept that a feedback or
   contact message sent in those minutes may be refused).
2. **Export**: `node online/d1-export.mjs` (SELECTs only; writes
   `~/kurviq-d1-export.json`, file mode 600, never into the repo).
3. **Import once**: copy the file to the server and run
   `docker compose --env-file .env run --rm app node server.mjs --import-d1 <file>`
   (owner role). It prints per table `rows` / `copied`; a row whose id the
   server had already given to another row gets a new id and is listed under
   `renumbered` (with a frozen D1 and an empty table there are none). Running
   it again copies nothing new.
4. **Switch**: `SERVER_STATE: "on"` in `online/wrangler.jsonc`, deploy. Then
   delete the export file.

D1 `kurviq-feedback` is kept read-only for good after the switch (with `"on"`
nothing writes it) and is never deleted (decided 2026-12-11).

**The way back** (`SERVER_STATE: "off"`, possible for 30 days): everything
returns to the Durable Objects and D1, as before the switch. Keep it simple
and know what it means:
- Sessions made on the server are not known to the Worker: people sign in
  once more. Sign-ins sealed before the switch work again.
- **Agent tokens ended on the server come back**: tokens sealed by the Worker
  that the server ended (sign out everywhere, account deleted)
  are not known as ended to the Worker's guards. If that matters, rotate
  `COOKIE_KEY` (every agent and every sealed sign-in then has to sign in
  again) instead of living with it.
- Feedback, contact messages, short links and counts written to Postgres
  meanwhile stay there (copy what you need by hand).

## The Drive backup

Users turn it on in Settings (`?dialog=settings`); the jobs container writes
their scenes into the folder "Kurviq backup" in their Drive
(`src/driveBackup.ts`). The state per account: `drive_accounts` (`backup`,
`error_kind`, `retry_after`), per scene: `drive_files` with role `backup`.

- **Exit check** (every Drive file equals its scene): `docker compose --env-file .env run --rm jobs node server.mjs --drive-backup-check [email]`.
  One JSON line per scene (`ok`, `pending`: changed in the last 15 minutes,
  `late`, `missing`, `different`) and per imported original (its MD5 at import
  and now: run it before and after to see they are unchanged); exit code 1
  when something is late, missing or different.
- Stopped accounts (`error_kind` `revoked` / `noAccess`): the user turns the
  backup on again in Settings (after signing in again). Waiting accounts
  (`quota`, `unreachable`, `busy`) retry by themselves (1 min … 6 h).
- `error_kind = 'server'` is ours: the stored token doesn't open with
  `DRIVE_TOKEN_KEY` (a rotation without `DRIVE_TOKEN_KEY_PREVIOUS`?) or Google
  refuses the OAuth client (`GOOGLE_CLIENT_SECRET`). `/api/health` turns 503
  and the jobs log says `[drive-backup] server: …`. Tokens are kept: fix the
  setting, `docker compose --env-file .env up -d`, and the waits run out by
  themselves (at most 6 h; or the users press "Try again now").
- Scenes whose file Drive refuses (e.g. too big) wait on their own
  (`drive_backup_scenes`) and are parked after 7 tries until they change;
  Settings lists them.
- Turning it off deletes the sealed token and the waiting jobs; the files in
  Drive stay. Kurviq never revokes the grant at Google for it (that would sign
  the user out in every browser).

## Account cleanup

Deleting an account removes its rows at once and queues one job per step
outside the database (kind `account-cleanup`, key
`account-cleanup:grant:<session id>` / `account-cleanup:snapshot:<scene id>`):
revoking each Google grant its sessions held, removing each public snapshot
from R2. Each step is retried on its own (30 s … 6 h); one failing step never
holds up the others. After 3 failed attempts `/api/health` turns 503
("cleanup step(s) of deleted accounts keep failing"). The reason is in
`last_error`:

```sql
select key, attempts, last_error, run_after from jobs where kind = 'account-cleanup' order by run_after;
```

- `setup: sign-in is not configured …` or `setup: … doesn't open with
  DRIVE_TOKEN_KEY(_PREVIOUS)`: ours. Fix the setting (a rotation needs
  `DRIVE_TOKEN_KEY_PREVIOUS` until these jobs are done), restart the jobs
  container; the step runs again by itself (at most 6 h; `update jobs set
  run_after = now() where kind = 'account-cleanup'` for at once).
- `Google didn't take the revocation` / an R2 error: Google or R2; it runs
  again by itself.
- A step that can never succeed (the key that sealed the token is gone for
  good): revoke by hand if possible, then acknowledge it by deleting its row
  (`delete from jobs where key = '…'`).

## Server tabs

Agents without an open Kurviq tab work through a **server tab**: the real app
(`https://kurviq.com/?server-tab=1`) in a headless Chromium on this server,
signed in with its own short-lived cookie `__Host-kqs` (concept:
`specs/2026-12-12-server-tab-concept.md`). The app's hub starts and stops them;
nothing about them is stored on disk.

**What runs** (compose profile `tabs`, one image `kurviq-tabs:<commit>` from
`online/tabs/Dockerfile`: Debian bookworm-slim, Node 22, Debian's `chromium`,
Noto / CJK / colour-emoji / Liberation fonts):

- `tabs` (`node main.mjs`): one Chromium process, one isolated browser context
  per server tab (`TABS_MAX`, default 2), and the control API on `tabs:8091`
  that only `app` calls (`Authorization: Bearer $TABS_SECRET`: `POST /tabs`,
  `DELETE /tabs/<id>`, `DELETE /tabs`, `GET /health`). The page's URL is fixed
  from `PUBLIC_ORIGIN`; the service worker is blocked; the user agent is
  Chromium's headless one plus ` KurviqServerTab` (not counted in the
  statistics). It logs counts and error kinds only, never cookies, URLs,
  emails or scene data. Only on the network `tabs` (`internal: true`: no
  gateway, no internet, no host, no metadata service). Limits: 3 GB, 2 CPUs,
  `cpu_shares` 256 (app and db win under load), `/dev/shm` 512 MB, `/tmp` a
  512 MB tmpfs (inside the memory limit), read-only root fs, no capabilities,
  `no-new-privileges`, no core dumps, `init`. **Chromium's sandbox stays on**:
  the seccomp profile `online/tabs/chromium-seccomp.json` is Docker's default
  (moby/profiles `seccomp/v0.3.0`, its last rule says so) plus `clone`,
  `unshare`, `chroot` for the sandbox's user namespaces; compose reads it from
  `/opt/kurviq/src/online/tabs/` (the checkout of the release).
- `tabs-proxy` (`node main.mjs proxy`, same image): the browser's only way
  out (`--proxy-server=http://tabs-proxy:3128`, loopback included). Only
  `CONNECT kurviq.com:443` (`TABS_PROXY_ALLOW`), never an IP literal, and only
  when every address the name resolves to is public; it connects to the
  address it checked. Plain HTTP proxying is refused. On `tabs` and the
  default network; 128 MB, 0.5 CPU. Logs refusal counts every 10 minutes.

**Turning them on** (in this order; each step works without the next):

1. Once by hand, the new deploy script (it builds and prunes both images and
   keeps working without the profile). A release never replaces it:
   ```bash
   ssh kurviq-1 'cd /opt/kurviq && git -C src fetch --quiet origin main \
     && git -C src show origin/main:online/server/deploy/kurviq-deploy.sh > kurviq-deploy.sh.new \
     && diff kurviq-deploy.sh kurviq-deploy.sh.new'
   # read the diff (this script runs as root), then:
   ssh kurviq-1 'cd /opt/kurviq && install -m 755 kurviq-deploy.sh.new kurviq-deploy.sh && rm kurviq-deploy.sh.new'
   ```
   Without `COMPOSE_PROFILES=tabs` the new script does exactly what the old
   one did (plus pruning `kurviq-tabs` images, of which there are none).
2. `TABS_SECRET=$(openssl rand -hex 32)` into `/opt/kurviq/.env` (and the
   repo's local `.env` as `KURVIQ_TABS_SECRET`).
3. The release with the services (compose.yaml), as usual.
4. `COMPOSE_PROFILES=tabs` into `.env`. The next timer run (≤ 2 min) builds
   `kurviq-tabs` (the first build takes a few minutes: Chromium and fonts) and
   starts `tabs` and `tabs-proxy`; or at once: `/opt/kurviq/kurviq-deploy.sh`.
5. `SERVER_TAB=owner` and `SERVER_TAB_OWNERS=<owner's email>` into `.env`, then `docker compose --env-file .env up -d app`
   (with the exports of "Compose commands by hand"). `on` after a week without
   problems and a load test.

Check after a start (exports of "Compose commands by hand" first):

```bash
docker compose ps tabs tabs-proxy
docker compose exec -T tabs node -e "fetch('http://127.0.0.1:8091/health',{headers:{authorization:'Bearer '+process.env.TABS_SECRET}}).then(r=>r.text()).then(console.log)"
docker compose logs --tail 50 tabs tabs-proxy     # "[tabs] browser up", no "cannot start"
```

Checked on kurviq-1 (2026-12-12): `kernel.apparmor_restrict_unprivileged_userns = 1`
there, but it only hits unconfined processes. Under Docker's `docker-default`
AppArmor profile (what `tabs` gets) a non-root process with the seccomp profile
can create a user namespace, map itself to root and `chroot`, which is what
Chromium's sandbox needs; so no host change is needed.

If Chromium still can't start its sandbox ("No usable sandbox!" in the tabs log):
Ubuntu 24.04 restricts unprivileged user namespaces through AppArmor
(`sysctl kernel.apparmor_restrict_unprivileged_userns`). Check with
`docker compose exec tabs chromium --headless --dump-dom about:blank`. Fix in
this order: an AppArmor profile for the container that allows `userns`
(`security_opt: apparmor=<profile>`), else the sysctl set to 0 on the host.
Never `--no-sandbox` without a decision written here.

**Secrets**: `TABS_SECRET` only (in `.env`; app and tabs). The cookies of
server tabs live in the hub's memory and Chromium's (tmpfs); a restart of
`app` resets all tabs (`DELETE /tabs`), a restart of `tabs` ends them (the hub
sees the sockets close).

**Chromium updates**: the deploy script rebuilds the tabs image with a fresh
`apt-get` once per ISO week (`APT_WEEK`, `/opt/kurviq/tabs-week`), even
without a release, and restarts only `tabs` and `tabs-proxy`. A failed build
keeps the running image (retried every 2 minutes; the deploy log says so).
Chromium advisories: the owner watches Debian's `chromium` security
announcements (DSA); for an urgent fix, `rm /opt/kurviq/tabs-week` and run the
deploy script.

**Monitoring**: `docker stats --no-stream` (`tabs` should stay well below
3 GB with 6 tabs (measured 2026-12-12: 1.75 GB with 6 busy tabs, one on a 3,000-element scene; CPU is the limit: at the cap, 5 tabs starting at once took 21 s each); `app` and `db` must not lose CPU), the health call above
(`tabs` = open server tabs), `docker compose logs tabs tabs-proxy` (tab
start failures, browser restarts, proxy refusals by reason). A refused
`address` or `not-allowed` count that grows means a page tried to leave the
allowlist: look at what agents did at that time.

**Turning them off / rollback**: `SERVER_TAB=off` + `up -d app` stops new
server tabs (agents fall back to "open Kurviq"). `COMPOSE_PROFILES` without
`tabs`, then `docker compose --env-file .env up -d --remove-orphans` removes
the services. A code rollback (`pin`) works as before: the last 3 tabs
images are kept too; grants stay enforced (the migration only adds, older
code never serves agents without a tab).

**Cloudflare**: every server tab comes from this server's IP with a headless
user agent. Before `SERVER_TAB=owner`, check that Bot Fight Mode / the WAF
don't challenge it (security events for 94.130.181.173); if they do, add a WAF
skip rule for this IP (Security → WAF → custom rules → Skip). All tabs share
the per-IP live socket cap (60).

**Locally** (e2e, by hand): `cd online/tabs && npm ci`, then
`node online/tabs/run-local.mjs` starts the control API on
`127.0.0.1:8091` with the local Chrome (`CHROME`, as the e2e scripts) against
`PUBLIC_ORIGIN` (default `http://localhost:8790`, wrangler dev: the cookie is
`kqs` there) and prints `TABS_URL`; give the server the same `TABS_SECRET`
(default: a fixed local-only value it prints). Without the proxy by default
(the proxy refuses localhost by design); `--proxy` adds it, for a public https
origin only. The e2e `scenes-plugin/test/e2e/server-tab.mjs` starts the
tabs service itself (in its process, on `TABS_PORT`; no run-local.mjs at the
same time); give the server `SERVER_TAB=on`, `TABS_URL`, `TABS_SECRET` and,
for its idle step, a short `SERVER_TAB_IDLE_S` (default 600 s; tests only).
The image itself:

```bash
docker build --build-arg APT_WEEK=$(date -u +%G-%V) -f online/tabs/Dockerfile -t kurviq-tabs:local online/tabs
docker network create --internal kq-tabs-test && docker network create kq-tabs-out
docker run -d --rm --name kq-proxy --network kq-tabs-out kurviq-tabs:local node main.mjs proxy
docker network connect kq-tabs-test kq-proxy
docker run --rm --network kq-tabs-test --init --read-only --tmpfs /tmp:size=512m --shm-size 512m --cap-drop ALL \
  --security-opt no-new-privileges:true --security-opt seccomp=online/tabs/chromium-seccomp.json \
  kurviq-tabs:local chromium --headless --proxy-server=http://kq-proxy:3128 --proxy-bypass-list='<-loopback>' --dump-dom https://kurviq.com/about
```

## Monitoring

- `https://kurviq.com/api/health`: 200 `{"ok":true}` or 503 `{"ok":false}`
  (the Worker passes only that on). The reasons (database, disk over 80 %,
  backup older than 2 h, event loop lag, the Drive backup waiting on our
  setup, an account cleanup step that keeps failing) and the build, rooms and sockets:
  on the server, `docker compose exec app wget -qO- localhost:8080/api/health`. An external monitor checks it every 5 minutes and mails the owner.
- `docker stats --no-stream` for memory per container (limits in
  `online/server/deploy/compose.yaml`); the server tabs: "Server tabs",
  Monitoring.

## Setup from scratch (done once, kept for reference)

- Tunnel `kurviq` (remotely managed), ingress `origin.kurviq.com` →
  `http://app:8080`; DNS CNAME `origin` → `<tunnel>.cfargotunnel.com`
  (proxied); Access app `kurviq-origin` with one policy: service token
  `kurviq-worker` (Service Auth). The service token expires after a year:
  renew it before (Access → Service Tokens), then update the Worker secrets.
- R2 buckets created with `wrangler r2 bucket create <name> --jurisdiction eu`,
  lifecycle and lock rules with `wrangler r2 bucket lifecycle|lock add`.
- `systemctl enable --now kurviq-deploy.timer`.
