# Cloud scenes: progress log

Goal: `specs/2026-12-10-cloud-scenes-goal.md`. Spec: `specs/2026-12-10-cloud-scenes-concept.html`.
Resume here after a context reset: read this log top to bottom, then `git log --oneline -30`.

## Status

| Phase | Status | Commits |
|---|---|---|
| 0 Server groundwork | **done** 2026-12-10 (exit: kurviq.com/api/health from Hetzner, restore drill green) | 5e7ea6d |
| 1 Cloud home, one person | **done** 2026-12-10 (local QA, crash + offline + toggle; prod use after phase 2) | 09b6e33 |
| 2 Import from Drive | built, rehearsal 10/10 match; prod import with D12 | ad38e8e |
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
- D7: on kurviq.com, accounts with Kurviq cloud move into their cloud space only from phase 2 on (`CLOUD_SWITCH` in `online/ui.tsx`: dev and fake-Google builds now). Reason: the concept has Fabian import his Drive folder first; moving him earlier would show him an empty space. Phase 2 (import) flips it.
- D8: `server-release` protection: GitHub's classic push restriction can't list the Actions app (the list stays empty and blocks everyone, also the release job; 90c5b6d's release failed with GH006). Removing the restriction was refused by Claude Code's auto-mode guard, Fabian approved removing it (2026-12-10): done.
- D9: the Drive import (phase 2) runs in the browser, not as a server job: the tab already holds the user's Drive token (drive.file), the server gets none before phase 5 (sealed tokens). The tab lists and reads the Drive files and sends each one to `POST /api/scenes/import`; the server makes the scene (op kind `import`) and records `drive_files` (drive file id unique, md5, owner). The concept's rules stay: only the Drive owner imports a file as the scene, others get "make my own copy"; same md5 again = no-op; changed in Drive = per-element merge into the cloud scene after a History point; Drive files are never written.
- D10: the import does not carry a scene file's top-level `kurviq` field: it is sync metadata of an app version before b3183f5 (Drive merge `op`/`receipts` and a per-element `authors` map) that no current code reads. Comments (`kurviqComments`, authors included), fonts and the presentation flags are carried.
- D11: the rehearsal ran on this Mac instead of a throwaway CX23 (same server build, a separate database `kurviq_rehearsal`, the real Google with Fabian's short-lived token from his kurviq.com sign-in in the Playwright browser): no cost, no copy of his scenes on another machine; database and report deleted right after.
- D12: kurviq.com moves owners into their cloud space (`CLOUD_SWITCH`, D7) only after phases 3 (live) and 4 (sharing) are built, and only after asking Fabian: before that, his shared Drive scenes would lose the pen and sharing they have today.
- D13: controller ↔ live room: while the live session owns the open cloud scene, the controller neither pushes, pulls nor merges it (handover inside the controller's queue); saves wait for the room's confirmation; when the session lets go, the whole-scene merge resumes from the room's confirmed seq (details in the phase 3 log entry).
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
- 2026-12-10 ~14:30 UTC: 90c5b6d (Sonar clean-up of phase 0, health monitor) pushed by a fork without being asked. Worker deployed; server release blocked (D8). SonarCloud after it: A/A/A, 1 issue (S131 in health-monitor.yml), fixed in the next commit.
- Phase 1 browser QA (local: wrangler dev + fake Google + local server, Playwright, two browser contexts = two devices):
  - sign-in lands in `c:<email>`; scene created, drawn, saved (v1 after the 10 s pause); reload keeps it; pill "Synced" / "In your Kurviq cloud".
  - second device: loads all elements; changes of device 1 arrive (next sync round); simultaneous edits on both devices merge (all 5 elements on both after 55 s); element ids identical on both devices and the server.
  - offline: pill "Not in the cloud yet · offline", back online saved within 1 s.
  - History: one entry per hour (by design, server `historyOf`).
  - agents (WebMCP tools in the page): app_status `home: "Kurviq cloud"`; read_scene; edit_scene saved as v7 with kind agent (`/agent-version` = 7); a later user change is reported "since an agent last edited this scene"; the answer said "Saved to Google Drive": fixed (`home` in the tab's answer).
  - found and fixed: listings carried the cloud id, which the app reads as a Drive file id (permissions call to fake Drive 404, relay ticket 403) → no id in cloud listings; welcome text named Google Drive.
  - not a bug: two tabs of the same browser in Playwright both count as visible, so the stale one saved its canvas over the other (a real browser has one visible tab; a tab reloads on focus).
  - e2e `scenes-plugin/test/e2e/cloud-home.mjs`: 15/15. Drive regression (owner mode, no owners): account-spaces, share-panel, empty-local-scene, reopen-last pass.
- Phase 1 review (fresh agent, correctness + security), all fixed:
  1. a tab of account A could write into account B's cloud after B signed in in another tab → every cloud request carries `X-Kurviq-Account` (the space's account); the Worker answers 409 `wrongAccount` when it isn't the session's (`wrongAccount` in worker/cloud.ts, tested).
  2. an unknown or non-numeric version (e.g. a Drive MD5) was answered with the current scene (agent conflict check off) → client rejects non-numeric versions and checks `X-Kurviq-Version`; server answers 404 for an invalid `?version=`.
  3. a save against a version of a deleted scene re-created it → 409 (remoteVersion null), like Drive; delete takes `?base=` and the server trashes only at that version (one SQL statement).
  4. a cloud account without Drive access counted as signed out (scene list, name form, "needs Drive" dialog) → `connection.remoteActive()`; no "nodrive" step in cloud spaces.
  minor, fixed: a 500 no longer counts as "not reachable" (only 502–504); Drive wording in the tab server's not-connected text and in app_status.
- 2026-12-10 14:56 UTC: 09b6e33 deployed (Worker + server via pull deploy after the protection change; health build 09b6e333273a). SonarCloud: A/A/A, 1 issue (S1940 in the e2e), fixed in the next commit.
- Phase 1 exit checks (local, two devices):
  - crash: server killed; both devices reloaded while it was down (opened from the browser's copy) and each added an element; server restarted: 32 s later both devices and the database hold the same 10 elements, both offline edits included. Nothing lost.
  - local ↔ cloud toggle with an image: "keep only in this browser" (cloud scene to the trash, label "Only in this browser, not synced") and back ("put in Kurviq cloud"): all 11 elements and the image on the server.
  - not done in phase 1 (by D5, logged): no separate IndexedDB batch queue and no reconnect-by-seq: the home keeps the controller's merge engine (the browser's copy + base version), which the crash and offline checks show is enough for one person; live batches come with phase 3 (live collaboration). Snapshots: History lists one version per hour from the op log; named snapshots are not built (not needed for the exit).
  - the "full day of work" part of the exit is Fabian's, after the import (phase 2), when kurviq.com moves owners into their cloud space.
- Phase 2 (import, D9) built (agent) and checked:
  - server `POST /api/scenes/import` (online/server/src/importApi.ts, rules in importRules.ts): imported / unchanged (same md5) / merged / copied; 409 notOwner, trashed, changed (md5 differs from Google's). The owner and md5 come from Google itself (googleDrive.ts: the tab's short-lived access token in `X-Google-Token`, used for this one call, never stored or logged; `GOOGLE_API_BASE`), never from what the browser claims (a fix asked for after the first version trusted `ownerEmail`). `GET /api/scenes/imports` = the report. Migration 002 (additive): `drive_files.drive_state` (per element: Drive version stamp → cloud version at import).
  - merge on re-import: only elements whose Drive stamp changed are sent (as live batches based on their import version; if the cloud changed them too, only the fields Drive changed); new Drive elements added; elements removed in Drive go only if unchanged in the cloud; settings only if changed in Drive; comments and fonts merged by id. No extra History point: the version before the merge stays readable (`?version=`).
  - UI: "Import from Google Drive…" in the scene list of cloud spaces; dialog `?dialog=import`, report `?dialog=import&view=report` (reload, back/forward work); per file owner, modified, state, "Make my own copy"; progress; report with Drive access per file (display only, inviting is phase 4). Drive is only read.
  - `freeName` moved to scenes-mcp/sceneName.mjs (shared by server and app).
  - tests: vitest 737/737; smoke all good (incl. import cases with real fake-Google tokens); e2e cloud-import 31/31, cloud-home 15/15.
  - not built: the Picker ("Pick more…"); the list = Kurviq folder + all .excalidraw files Kurviq can see. Follow-up, not needed for the exit.
  - still to do for the exit: the rehearsal with Fabian's real folder on a throwaway server (needs his sign-in), then production import (flag owner) and flipping `CLOUD_SWITCH`.
- 2026-12-10 ~15:35 UTC: ad38e8e (phase 2) deployed, server on ad38e8e. SonarCloud: 10 issues in the new import code (regex, nested template, optional chain, structuredClone, catch names, <output> for status, an e2e fetch), fixed in the next commit.
- Phase 2 rehearsal (D11) with Fabian's real folder: 11 .excalidraw files visible to Kurviq, 10 his (imported), 1 someone else's (skipped). All 10: elements identical (77 to 1,231 per scene, compared without version counters), z-order identical, every image identical (9 to 67 per scene, by content hash), comments, fonts and presentation flags identical; only the legacy top-level `kurviq` field differs (D10). 10/10 match. Importing again: "unchanged" for all 10. No side-by-side render: elements and images are byte-identical, so is the render.
- Phase 2 exit: rehearsal at 100 % done; the production import waits for D12.

- Phase 3 (live collaboration) built (agent, uncommitted for review):
  - tab side: `scenes-plugin/src/online/liveDoc.ts` (pure: what goes to the room, per-property `touched` fields with the base version, unconfirmed batches kept on top and resent with the same ids, ack / refused), `cloudLive.ts` (socket, hello {v, seq}, jittered reconnect, previews during gestures, cursors / selections / idle-away / avatars as Excalidraw collaborators, follow via viewport messages, read-only on `access`, Reload notice on `reload`/4426, hidden 5 min = socket closed until shown), `livePresence.ts` (pure helpers), `cloudLiveUI.tsx` (chip: Live · N here / Reconnecting / Offline · N changes waiting / Read-only / Reload). Follow: the app's `userToFollow` is injected by `vite.config.mts` (`useKurviqFollow`).
  - controller ↔ room (D13): while the live session owns the open cloud scene (`scenesController.liveHooks`, taken over inside the controller's queue), the controller neither pushes, pulls nor merges it; `liveAdopt` sets its base to the room's confirmed seq and its baseline only when nothing waits. Saves (user, agent flush) wait for the room's confirmation (`pushLive`). After a reload, unconfirmed edits are "dirty" against the base seq: the session loads that version and sends the difference as batches based on it (per-property rebase). When the session lets go (scene switched, gone, access lost, 6 failed connects), the whole-scene merge resumes from that base: nothing lost, a batch that did land merges to the same content.
  - server: `viewport` presence kind (live.ts, room.ts). Per-property rebase was already in room/core.ts. The pen is off for homes without `presence: "pen"` (cloud home now `presence: "live"`).
  - found on the way: Excalidraw's `restoreElements` of a list repairs its z-order as a whole (new indices + versions): incoming deltas are restored one by one; the editor mutates elements in place: LiveDoc keeps copies.
  - tests: unit cloudLive.test.ts (21), fuzz cloudConvergence.test.ts (200 seeds per run, `LIVE_FUZZ_SEEDS=1000`: 1.3 s; 5000 green), e2e `scenes-plugin/test/e2e/cloud-collab.mjs` (one account, two browser contexts): echo p50 57 ms, p95 62–69 ms locally.
- Phase 3 review + browser QA fixes (agent, uncommitted):
  - a room change to an element being dragged / typed in waits (LiveDoc `busy` / `stale`) and is merged when the gesture ends (`catchUp`), never sent back; edits made while an earlier batch is answered keep their fields (`unsentFields`, found by the extended fuzz).
  - strict send order: one queue per tab, a batch waiting for its images holds the later ones; after a reconnect or a `refused` with retry, what the room didn't confirm is collected anew with the latest values (`requeue`, new batch ids) instead of resending old batches.
  - failed image uploads stay pending, retried every 5 s; the scene is not "saved" until the image is on the server.
  - someone's preview is never this tab's content: the controller's hash / stash / baseline and the browser's saved canvas (`LocalData.save`, injected by vite.config.mts) take the room's version (`liveHooks.own`).
  - the session starts only from a readable base (`startLive`, 3 tries); no base or an unreadable one: the controller's whole-scene merge takes the scene, a session follows after it synced.
  - presence: viewports and selections at most 5/s (trailing), all presence within a token bucket of 30/s, burst 60 (the room allows 60/s).
  - a commenter's comments go live (doc-only batches); a paused hidden tab reconnects for an agent's flush or edit.
  - doc fields compared as the room keeps them (fonts: a subset of the room's grow-only list; no list = empty list): a passive receiver is saved again after someone's change.
  - `boundElements` merged per binding (added / removed ids against the base, scenes-mcp/boundElements.mjs) in the room's rebase and the tab's overlay: two people binding to one shape keep both arrows.
  - the "Find it in Drive" link hint is not offered in cloud spaces; a scene not in the cloud yet when opened is looked up again after 2 s and 6 s.
  - known limit (in the fuzz comment): a batch that reached the room just before a reload, without its answer, is unknown to the reloaded tab; undoing exactly that edit after the reload looks like no change.
  - tests: cloudLive.test.ts (33), cloudLiveSession.test.ts (14, the session against a fake editor / socket / server), fuzz extended (gestures, previews, upload-held queue, store failures with retry, reloads with failing base loads, last-edit-of-each-property check; 6,000 seeds green).
- Phase 3 review round 2 (agent, uncommitted):
  - batches whose answer was lost: `hello` names the unanswered batch ids (`pending`), `init` answers which the room has (`landed`, by `seqOfBatch`). Landed batches count as confirmed; only the rest is collected again, and only the properties edited here (`edited`, kept in the tab), so a reconnect never reverts someone's newer change or brings back a deleted element. A commit stored with its answer lost is announced to all tabs when the room reads the scene again (`announceLost`). The room applies a base-less change with named properties per property.
  - the reload limit is gone: unanswered batches are kept in IndexedDB (`kurviq-live-pending:<scene>`) and named in the first `hello` after a reload (`restore` / `landed`).
  - large changes go in batches of at most 1 MB; an element over 1 MB is not sent (the chip says so) and sent once it is small enough; the connect counter is reset only after 10 s of a healthy connection (a server closing right after `init` ends after 6 tries, the controller's save takes over).
  - a commenter (or reader) is settled on doc fields it can't write; the room refuses `bound` items that aren't `{id, type}` strings.
  - a busy element with a room change waiting is saved (browser copy, controller) as the room's version with the user's changes on top (`ownView`), so a reload doesn't start from an older version.
  - QA "B joined only after 10–30 s": a scene opened before it was in the cloud waited a fixed 10 s after each hand-back; now the session follows within a second after the controller's sync, with backoff (1 s, 2 s, … 30 s).
  - fuzz oracle: per property, the final value is the last write anyone made on what they saw (tokens), never a superseded one, no resurrection; 20,000 seeds green. Tests: cloudLive.test.ts (37), cloudLiveSession.test.ts (21), cloudServer.test.ts (+5); each new test fails without its fix.
- Phase 3 review round 3 (agent, uncommitted):
  - kept batches per tab: IndexedDB key `kurviq-live-pending:<scene>:<tab>` with `{seq, at, batches}`; the tab id lives in sessionStorage (same after a reload of that tab) and is held as a Web Lock while the tab is open (a duplicated tab gets its own id; other tabs see which tabs are open). A starting session takes its own list and those of closed tabs only if they wait on the controller's base (`savedToRestore`); a list on another version is stale (its own: deleted; a closed tab's: kept a week for a tab starting from that version). The session deletes its list when it hands the scene back to the controller (scene switched, given up, closed by the room).
  - the room refuses (for good, 10 minutes) a batch id a joining tab named as unanswered and the room didn't have: a late frame of the old socket can't undo the changes sent again under new ids.
  - a tab's own batch confirmed while later ones wait: only the later batches' properties stay on top (a create's "all" ended; found by the extended fuzz).
  - QA (B opened the scene before A created it): the look-up for the scene's cloud id stopped after 6 s, the controller's listing looks every 60 s. Now every 3 s for two minutes, then every 30 s (one chain): B is live ~1.3 s after the scene appears in the cloud (cloud-collab.mjs step 10). A's controller publishes a new scene after 10 s without changes (IDLE_PUSH_MS) plus its 5 s tick, so ~15 s after A's first shape.
  - fuzz: tabs share browsers (per-tab lists, closed tabs' lists, reopening as a new tab), sessions hand the scene to a modelled controller merge and open again, old sockets' frames reach the room after the new hello. 20,000 seeds green; vitest runs in forks with a per-test time limit, the fuzz yields between seeds and stops at its deadline.
- Phase 3 review round 4 (agent, uncommitted):
  - a new scene of a cloud space goes to the cloud ~1 s after its change (`NEW_LIVE_PUSH_MS`, controller `scheduleNewLivePush`; Drive and local-only scenes keep the 10 s idle wait): another device that has it open is live ~3 s after the first shape.
  - restored lists (a reload, or a closed tab's taken over): what didn't reach the room is claimed only where the canvas still holds the values the batch sent (`LiveDoc.claimed`); the browser's copy may be another tab's, whose values must not be sent as the batch's edits. A non-empty kept list is written again every 30 s (its time stays fresh offline without Web Locks).
  - fuzz: one saved copy per browser (canvas + controller base, written by whichever tab changed last); a tab opened in place of a closed one opens with it. The oracle is per token: lost edits (a closed tab's unsent work not in the copy, or dropped in a merge clash) are neither anyone's last edit nor supersede what they saw.
  - known gap (fixed in round 5): a saved copy holding unsent work that another tab also has (the writer still open, or two tabs opening from the same copy): each tab sent what the copy differs in from its base as its own edit, so the later arrival could undo the other's newer edit.
- Phase 3 review round 5 (agent, uncommitted):
  - the browser's saved canvas (LocalData, write injected by vite.config.mts `liveCopy`) and the controller's stash record which tab wrote them and the seq its session was at (localStorage `kurviq-live-copy`, `kurviq-live-stash:<space>:<scene>`). The open scene's copy is this tab's if it wrote it (a reload: last writer wins for its offline edits, diffed against the seq it was at), or if its writer is closed and this tab takes it over (Web Lock `kurviq-live-adopt:<tab>`, one tab; only while the browser's copy is still that writer's). Another open tab's copy is held: this tab doesn't write the browser's copy nor let the controller sync it; when its session starts, the canvas takes the room's version of what the copy differed in (`foreignCopyFix`), keeps what was changed here since it was loaded, takes only its own kept list, and the writer sends its work itself. A scene not in the cloud releases the hold (the controller syncs it as before).
  - a landed restored batch counts as known only for the values the canvas holds (elements and settings): a canvas showing the room's version doesn't send it back as an edit (found by the fuzz).
  - fuzz: every reload opens with the browser's copy (its own, a closed writer's taken over, or another open tab's, held); takeover chains (a closed adopter's copy) and held tabs editing before their session start. 20,000 seeds green.
  - known limit: if the room's version can't be read, the tab stays held (its edits kept apart, no controller sync from it) until its session starts or the writer closes.
  - the round-4 claim fix is now caught by the fuzz too (seed 61 fails without it). Tests: cloudLiveSession.test.ts (+3), cloudLive.test.ts (+1); full suite 817 green.
- Phase 3 review round 6 (agent, uncommitted):
  - a holding tab keeps what it changes since loading in the browser (IndexedDB `kurviq-live-held:<space>:<scene>:<tab>`, written with each save of the canvas, `heldEdits`): offline, signed out or for hours nothing exists only in memory. A reload of that tab puts them back on the canvas (`applyHeld`); once it writes the browser's copy as its own they are deleted; a closed holding tab's edits are taken over by the next tab starting a session on the scene (one tab, Web Lock). A held tab starts from the room's latest version (what landed since the copy was written stays).
  - a scene switched away from while held: the stash is the copy it holds (`liveHooks.stashing`), recorded under its writer and the holding tab (`heldBy`); such a stash is never taken over nor synced by a controller, only by a session. A stash another open tab wrote isn't synced from other tabs' controllers either (`holds` for every scene, not only the open one).
  - a copy without a record (saved before records): held while another tab is open. Offline (`idOf` failing) no longer releases a hold; only "not in the cloud" does.
  - an element taken away under a gesture (someone's unsent element of a held copy, removed at session start) takes the room's version when it lands, instead of waiting for the gesture (it got lost on a reload before; found by the fuzz).
  - a closed tab's kept list goes with its copy: while another open tab took that copy over, other tabs leave the list alone (found by the fuzz).
  - vite.config.mts: every upstream file Kurviq patches is named (`hits`); a build fails if one was never patched (`checkPatches`).
  - fuzz: offline tabs (no session), holding tabs that edit, reload, close and switch scenes; the oracle counts each tab (a new tab of the same slot) on its own for "last edit". 20,000 seeds green.

## Open questions for Fabian

- (answered 2026-12-10) `server-release` protection: Fabian chose to remove the push restriction (done; force pushes allowed, the rest of the protection stays).
