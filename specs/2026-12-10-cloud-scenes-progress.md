# Cloud scenes: progress log

Goal: `specs/2026-12-10-cloud-scenes-goal.md`. Spec: `specs/2026-12-10-cloud-scenes-concept.html`.
Resume here after a context reset: read this log top to bottom, then `git log --oneline -30`.

## Status

| Phase | Status | Commits |
|---|---|---|
| 0 Server groundwork | **done** 2026-12-10 (exit: kurviq.com/api/health from Hetzner, restore drill green) | 5e7ea6d |
| 1 Cloud home, one person | in progress | |
| 2 Import from Drive | – | |
| 3 Live collaboration | – | |
| 4 Sharing and comments | – | |
| 5 Drive backup | – | |
| 6 Own server, then the rest moves | – | |
| 7 Launch (prepared, flag stays `owner`) | – | |
| 8 Cleanup: drained live sync only | – | |

## Facts found (2026-12-10)

- Cloudflare token (`.env`): R2, DNS, Workers; since 2026-12-10 ~14:00 also Tunnel/Access/DNS **edit** (Fabian added them). **No rulesets access**, **no API-token creation** (so no R2 S3 keys: decision D2). 
- Created 2026-12-10: R2 `kurviq-files` + `kurviq-backups` (EU; lifecycle snap/ 30 d, daily/ 1 y, backups 15 d + lock 14 d), tunnel `kurviq` (ecee3967-…), CNAME `origin.kurviq.com`, Access app `kurviq-origin` + service token `kurviq-worker` (expires 2027-12-10: renew), Worker secrets EDGE_SECRET / CF_ACCESS_CLIENT_ID / CF_ACCESS_CLIENT_SECRET / CLOUD_OWNERS, GitHub secret KURVIQ_BACKUP_AGE_IDENTITY, `/opt/kurviq/.env` on allagentsgo.
- Local Postgres for tests: Docker Desktop is not running; Homebrew `postgresql@17` in a scratch data dir on port 55432 works (`initdb`, `pg_ctl -o "-p 55432"`).
- R2 buckets today: none for Kurviq. DNS: kurviq.com and www are Worker custom domains (AAAA 100::), MX/TXT for email routing.
- Hetzner `allagentsgo` 188.34.203.29: hardened 2026-12-10 (SSH keys only, firewall `allagentsgo-fw` id 12315642: 22/80/443/ICMP).

## Decisions

- D1 (2026-12-10): no Cloudflare rate-limiting rule (token lacks rulesets scope; the app's token buckets are exact in one process).
- D2: the server has **no R2 credentials**; it reaches R2 through the Worker (`/internal/blob/…`, HMAC with EDGE_SECRET over method, path, body hash). Backups are write-only from the server (stronger than the concept's R2 token). The restore drill reads via Cloudflare's REST API with the existing token.
- D3: **image built on the server** from the public repo (branch `server-release`, moved by CI after the server job passes and only when `online/server/` or `scenes-mcp/` changed) instead of GHCR: no registry token on the host, GitHub still has no SSH. Rollback: `kurviq-deploy.sh <commit>`.
- D4: Phase 1 images are served by the server (`/api/scenes/<id>/files/<fileId>`, role-checked), not by Worker scene tokens; revisit if traffic needs it.
- D6: the external monitor is a scheduled GitHub Actions workflow (`health-monitor.yml`, every 5 min, failures mailed by GitHub): no new account or third party.
- D5: the cloud home keeps the controller's merge engine: versions are seq strings, `load(name, version)` = the scene at that seq (element_versions), so offline edits merge like Drive's. Comments stay in the doc (kurviqComments, merged by id).

## Log

- 2026-12-10 phase 0: server (`online/server`: rooms, REST, WebSocket, jobs, backups, health, migrations, roles), Worker proxy (`cloud.ts`) and blob route (`blobs.ts`), compose + pull deploy + runbook (`docs/server/RUNBOOK.md`), restore drill workflow. Local: smoke test green against Postgres 17, 682 unit tests green. Reviews (correctness: 13 findings, security: 5 medium + 7 low) all fixed except: L2/12c backups > 95 MB (multipart later; the dump is KBs now), userOf cache vs late invites (phase 4), op-log pruning rules (when pruning is built). Fixed on the way: the jobs loop deadlocked on recurring jobs (handler rescheduled its own locked row). cloud-proxy e2e (Worker → server, incl. WebSocket) and relay e2e green.
- Not shipped yet: the client's sign-in wiring to cloud spaces (`scenes-plugin/src/online/ui.tsx`), kept local until phase 1's browser QA (the production flag `owner` would move Fabian's tab).
- Restore-drill secrets are in the environment `restore-drill` (main only).
- 2026-12-10 14:20 UTC: first pull deploy on allagentsgo (5e7ea6d): migrate, app, jobs, backup, tunnel up; /api/health 200 via the Worker; origin.kurviq.com direct = 403 (Access); first backup db/2026/12/10/1420.dump.age (29 KB) through the Worker; restore drill run 48566771431 green. Kurviq containers ~110 MB RAM; kb/agent-relay untouched. Branch protection on server-release (GitHub Actions only) set.
- SonarCloud after 5e7ea6d: 63 issues, security E (S6698: the CI service's Postgres password). Fixing in the next commit.
- Sonar fixes: CI Postgres without password (trust, job-local), Dockerfile WORKDIR, API split into one handler per route, room core/role check/WebSocket handler split, log lines through `logSafe` (no forged lines), codePoint instead of charCode, async without await removed; NOSONAR only for in-order awaits (migrations, jobs, GC, one image at a time), URL parse bases, CHECK value lists and the drill's PATH. Gates: typecheck, Worker build, 700 unit tests, smoke, cloud-proxy e2e green.
- Health monitor (D6) live: `.github/workflows/health-monitor.yml`.
- Phase 1 so far: agents on cloud scenes (tabServer/cowork/live through `online/cloudScenes.ts`, server `/agent-version`, saves carry kind agent), images sent once, Drive wording follows the space (`remoteWords.ts`).
