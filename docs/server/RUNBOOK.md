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
```

- **R2** (EU): `kurviq-files` (images `f/<sha256>`, snapshots `snap/` 30 days,
  `daily/` 1 year) and `kurviq-backups` (expire after 15 days, bucket lock 14
  days). The server holds **no R2 credentials**: it asks the Worker's
  `/internal/blob/…`, signed with EDGE_SECRET (`online/worker/blobs.ts`);
  backups are write-only from the server.
- **Database roles**: `kurviq` owns the schema (migrations, backups);
  `kurviq_app` (app, jobs) reads and writes rows only.

Today the server is **allagentsgo** (188.34.203.29, shared with `kb` and
`agent-relay`: never touch their containers, Caddy, ufw or the Docker daemon
config; no `docker system prune`). Phase 6 moves Kurviq to its own CX23
`kurviq-1` with the same compose file (see "Move to a new server").

## Secrets

| where | what |
|---|---|
| `/opt/kurviq/.env` (mode 600, by hand) | `POSTGRES_PASSWORD`, `KURVIQ_APP_DB_PASSWORD`, `EDGE_SECRET`, `BLOB_ORIGIN=https://kurviq.com`, `BACKUP_AGE_RECIPIENT` (public key), `TUNNEL_TOKEN`, `KURVIQ_BACKUPS=on` |
| Worker secrets (`wrangler secret put`) | `EDGE_SECRET`, `CF_ACCESS_CLIENT_ID`, `CF_ACCESS_CLIENT_SECRET`, `CLOUD_OWNERS` (emails, comma separated) |
| `/opt/kurviq/.env`, optional (not secret) | `GOOGLE_API_BASE`: where the Drive import asks Google who owns a file (default `https://www.googleapis.com`, right for production; local tests: `http://localhost:8790/fake-google`). The import sends the user's Google access token per request (`X-Google-Token`); it is never stored or logged |
| `/opt/kurviq/.env`, the Drive backup | `DRIVE_TOKEN_KEY` (base64 of 32 random bytes: `openssl rand -base64 32`; app and jobs seal / open the Google refresh tokens of users who turned the backup on), `GOOGLE_CLIENT_SECRET` (the Worker's OAuth client secret, jobs only: they refresh the access tokens). `GOOGLE_CLIENT_ID` defaults to the public id in `online/google.json`. Without `DRIVE_TOKEN_KEY` the backup can't be turned on; without the client secret the jobs don't run it |
| GitHub secret | `KURVIQ_BACKUP_AGE_IDENTITY` (restore drill) |
| password manager | the age identity (`AGE-SECRET-KEY-…`): **without it no backup can be read** |
| repo `.env` (local, never committed) | copies of all of the above as `KURVIQ_*` |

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
   then `docker compose up -d` (app and jobs restart; tabs reconnect).
3. Check: `curl -s https://kurviq.com/api/health` shows `"build"` = the first
   12 characters of the commit.

**Rollback**: `ssh root@<server> 'echo <older commit> > /opt/kurviq/pin && /opt/kurviq/kurviq-deploy.sh'`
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
  public age key and uploads `db/YYYY/MM/DD/HHMM.dump.age` to
  `kurviq-backups`. Each upload is noted in `backups_done`; `/api/health`
  answers 503 when the last is older than 2 hours.
- One now: `docker compose --env-file .env run --rm backup node server.mjs --backup --once`.
- **Restore drill**: `.github/workflows/restore-drill.yml`, every Monday and
  by hand (`gh workflow run restore-drill.yml`): newest backup → decrypt →
  `pg_restore` into an empty Postgres → checks. Locally:

  ```bash
  set -a; . ./.env; set +a
  AGE_IDENTITY=$KURVIQ_BACKUP_AGE_IDENTITY PGHOST=127.0.0.1 PGPORT=55432 PGUSER=kurviq PGPASSWORD= PGDATABASE=<empty db> \
    node online/server/test/restore-drill.mjs
  ```

## Restore into production

Only with a verified backup from the last hour, and after telling the owner.

1. `cd /opt/kurviq && docker compose stop app jobs backup`
2. Fetch and decrypt the chosen backup (restore drill script with `KEEP=1`,
   on your machine), copy `restore.dump` to the server.
3. `docker compose exec -T db dropdb -U kurviq kurviq && docker compose exec -T db createdb -U kurviq kurviq`
4. `docker compose exec -T db pg_restore -U kurviq -d kurviq --no-owner < restore.dump`
5. `docker compose --env-file .env run --rm migrate && docker compose --env-file .env up -d`
   (migrate also re-grants `kurviq_app`).

## Move to a new server

1. Create the CX23 (`nbg1`, Ubuntu, SSH key only), firewall: SSH only.
2. Install Docker; create `/opt/kurviq/.env` (same values), copy
   `online/server/deploy/kurviq-deploy.{sh,service,timer}`, enable the timer.
3. Restore the newest backup (above), with the old server's `app` stopped.
4. Start the new `tunnel` (same `TUNNEL_TOKEN`), stop the old one: Cloudflare
   sends traffic to whichever connector is up.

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

## Monitoring

- `https://kurviq.com/api/health`: 200 `{"ok":true}` or 503 `{"ok":false}`
  (the Worker passes only that on). The reasons (database, disk over 80 %,
  backup older than 2 h, event loop lag) and the build, rooms and sockets:
  on the server, `docker compose exec app wget -qO- localhost:8080/api/health`. An external monitor checks it every 5 minutes and mails the owner.
- `docker stats --no-stream` for memory per container (limits in
  `online/server/deploy/compose.yaml`).

## Setup from scratch (done once, kept for reference)

- Tunnel `kurviq` (remotely managed), ingress `origin.kurviq.com` →
  `http://app:8080`; DNS CNAME `origin` → `<tunnel>.cfargotunnel.com`
  (proxied); Access app `kurviq-origin` with one policy: service token
  `kurviq-worker` (Service Auth). The service token expires after a year:
  renew it before (Access → Service Tokens), then update the Worker secrets.
- R2 buckets created with `wrangler r2 bucket create <name> --jurisdiction eu`,
  lifecycle and lock rules with `wrangler r2 bucket lifecycle|lock add`.
- `systemctl enable --now kurviq-deploy.timer`.
