# Goal: Kurviq cloud scenes, end to end

You implement, deploy, review and verify the Kurviq cloud scenes concept in this
repo, autonomously, from phase 0 to phase 7 of the concept. You work until the
definition of done below is met or a stop condition is hit. Work in the main
checkout on `main` (no worktrees).

## Sources (read first, in this order)

1. `specs/2026-12-10-cloud-scenes-concept.html`: the concept. It is the spec.
   Where it is silent, decide in its spirit and note the decision in the
   progress log. Where you find it is wrong, fix the concept file in the same
   commit as the code and say why in the log.
2. `CLAUDE.md` (repo root): SonarCloud no-issue policy, verification gates,
   statistics privacy rules, secrets. These rules are binding.
3. `docs/live-sync/CASE-STUDY.md`: why the last live-sync attempt failed.
   Every lesson in it applies to the room and the tabs.
4. `docs/homes/CONCEPT.md`, `docs/relay/CONCEPT.md`, `online/wrangler.jsonc`,
   `online/worker/`, `scenes-plugin/src/homes/`, `scenes-mcp/`.

## Definition of done

- Phases 0–7 of the concept are implemented, merged to `main` and deployed.
- Phase 8 (cleanup) is done only for the item marked "remove now" (the drained live
  sync). Leave the rest for after the 8-week transition and list it in the log
  as a dated follow-up.
- Production runs with `CLOUD_SCENES=owner`: Fabian can use cloud scenes and
  everything listed under "Verification" passes. Flipping to `on` (launch for
  everyone) is prepared (banner, privacy page and terms drafts, docs) but
  **not** done; that needs Fabian's go.
- Kurviq runs on its own Hetzner server (phase 6), reached only through the
  Cloudflare Tunnel; `allagentsgo` keeps nothing of Kurviq's except what
  the runbook says (nothing, after the move).
- `docs/server/RUNBOOK.md` exists and a restore from the R2 backup was done
  from it at least once, by following it literally.
- Every push: typecheck, `cd online && node build-worker.mjs`, unit tests,
  the relevant e2e scripts, deploy green, SonarCloud clean (A/A/A, zero
  issues). README, `llms.txt`, MCP docs and the CLAUDE.md stats/feedback
  commands match reality.

## Rules

- **Upstream stays untouched**: never edit `excalidraw/` or `excalidraw-mcp/`.
  Never overwrite `.env`; add new keys to it only by appending.
- **Secrets** never go into the repo, images or logs. Locally `.env`, in CI
  GitHub secrets, on the server `/opt/kurviq/.env` (mode 600), placed by you
  over SSH. Generate keys yourself and put each new secret into `.env` too,
  so Fabian has them. The backup **private** key goes only into `.env` and
  the GitHub secret for the restore drill. Tell Fabian in the final report to
  put it into his password manager.
- **RESTful UI**: every view, tab, selection and dialog has its own URL
  (scene, history version, share dialog, comment thread, import, settings).
- **Long commands** (builds, test suites, deploys, load tests) run in the
  background. Never block on them.
- **Commits**: small, one concern each, with a message that says what users
  get and why. Commit and push to `main` yourself; the deploy runs through
  GitHub Actions only (`.github/workflows/deploy-kurviq.yml`, extended for the
  server image).
- **Hetzner**: use `HETZNER_API_KEY` from `.env`.
  - `allagentsgo` (188.34.203.29) is a prototype host. Use it for
    dogfooding until phase 6 under the concept's house rules: only touch
    `/opt/kurviq*` and `kurviq*` resources, and never the `kb` or
    `agent-relay` projects.
  - You may create **one** permanent CX23 `kurviq-1` in nbg1, with a Hetzner
    firewall that opens nothing but SSH (key only).
  - You may create throwaway servers named `kurviq-tmp-*` for load tests and
    rehearsals, and you must delete them the same day.
- **Cloudflare**: use `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID` and
  `CLOUDFLARE_ZONE_ID` from `.env`. They cover the tunnel, Access, R2 buckets
  (EU jurisdiction), lifecycle rules, bucket lock and Worker routes. If the
  token lacks a scope, stop and ask Fabian for exactly the missing
  permission(s); don't work around it.
- **Production data**: never delete or rewrite production data without a
  verified backup taken in the last hour. D1 `kurviq-feedback` stays
  read-only for 30 days after the copy to Postgres; never delete it in this
  run. Fabian's Google Drive is only read (import). Kurviq never writes to
  imported files.
- **Statistics** keep the CLAUDE.md privacy rules exactly: IP and user agent
  never leave Cloudflare; the HLL key and registers are never in a backup.

## How to work, per phase

1. **Plan.** Write the phase's plan into the progress log:
   - files to touch
   - new modules and their tests
   - risks
   - what verification will prove the exit criterion
2. **Build.** Keep pure logic (room core, access, reconcile/rebase, protocol)
   in plain TypeScript modules without I/O, with unit tests first. Move
   Worker code to `online/server/` by porting, not rewriting, and keep its
   existing tests green against the Node versions.
3. **Test locally.**
   - Postgres in Docker (`online/server/compose.test.yaml`), the Node
     server, and `wrangler dev` as the edge with `FAKE_GOOGLE=1`.
   - Run the unit tests and the phase's e2e scripts
     (`scenes-plugin/test/e2e/cloud-*.mjs`).
   - The convergence fuzz runs 1,000 seeds, with crashes at random points.
4. **Review with agents** (before every push that completes a step). Start in
   parallel, each given only the diff, the concept section and the files it
   needs, not your conclusions:
   - a **correctness reviewer**: races, data loss, merge and rebase, crash
     points, reconnects, protocol versions;
   - a **security reviewer**: access checks per route and message,
     CSRF/CSWSH, session handling, image serving, secrets, the origin
     lock-down, the shared host;
   - for phases 1, 3 and 6, additionally a **simplicity reviewer**: what is
     more than the concept asks for, and what can go.

   Verify each finding yourself before acting (reproduce it, or write the
   failing test). Fix the confirmed ones, and record dismissed ones with the
   reason in the log. Repeat until a review round finds nothing important.
5. **Ship.**
   - Push and watch the deploy (`gh run watch`).
   - About a minute later, read SonarCloud's open issues and ratings (the
     commands are in CLAUDE.md) and fix anything new in the next commit.
   - Check `https://kurviq.com/api/health` and the server's container status.
6. **QA in the browser** (see Verification). Write the results into the log,
   with screenshots saved under `specs/qa/2026-12-cloud/`.
7. **Log and continue.** Mark the phase done in the progress log with its
   commit hashes, then go on to the next phase without waiting.

Progress log: `specs/2026-12-10-cloud-scenes-progress.md`. Keep it current
after every step: phase, status, decisions, review findings and their
outcome, QA results, open follow-ups. If your context is reset, this log and
the git history are how you continue, so write it for that.

## Verification (QA via browser)

Drive the real app with the Playwright MCP tools (separate browser contexts
for separate people). Use the Kurviq MCP tools for agent checks. Run each
item **locally** (fake Google: several test accounts at once) and, where it
says prod, also **on kurviq.com** with flag `owner`. For prod, ask Fabian
once to sign in to Google in the Playwright browser. A second prod account is
only needed if he provides one; otherwise multi-person prod checks use
link access with a signed-out second context.

- **Cloud home (prod).** Create, rename, trash and restore a cloud scene.
  Toggle local → cloud → local with images, comments, fonts and slides intact.
  Reload, back/forward and deep links work for scene, history version, share
  dialog and comment thread.
- **Offline (local).** Go offline (CDP), edit, reload while offline, come
  back: nothing lost, and the queue empties.
- **Crash (local and on a throwaway server).** Kill the server process
  mid-drawing in two tabs. After restart both tabs and the database are
  identical, and nothing that showed as applied is missing.
- **Live collaboration (local; prod with two contexts).**
  - Two or three people draw at once.
  - Named cursors appear within 1 s.
  - Selections show in the other person's colour.
  - Follow works.
  - Both edit the same element, one offline. The result matches the concept's
    rules (last to arrive wins; an offline move doesn't undo a new colour).
  - Undo touches only your own changes.
- **Permissions (local).** Run the full permission matrix, in the browser for
  each role:
  - read-only: view mode, no edit possible;
  - comment: comment tool only;
  - write: full editor;
  - removed: the scene closes at once;
  - role change: the mode switches live without a reload;
  - guest via link: snapshot, no socket.
- **Comments (prod).** Pin on an element and on the canvas. Reply, resolve and
  reopen. Unread dots are the same on a second device. The deep link opens
  the thread. Pins don't show in exports or presentations.
- **Agents (prod).**
  - `read_scene` / `edit_scene` on a cloud scene while you draw by hand in
    the browser.
  - `read_scene(since)` reports exactly your changes.
  - A stale `basedOn` returns `conflicts` instead of overwriting.
  - The agent's cursor and glow are visible to others.
- **Import (prod).**
  - Import Fabian's real Drive folder. Per scene, compare element count,
    normalized content hash, image hashes, comments and presentation, plus
    a side-by-side render. 100 % match is required.
  - Re-import is a no-op.
  - Old `/s/<driveFileId>/…` links and short links redirect correctly.
- **Drive backup (prod).** Turn it on. Within 15 min of an edit, the file in
  **Kurviq backup** equals the scene's snapshot. Rename and trash are
  mirrored. Imported originals are unchanged (compare md5 before and after).
- **Security (local and prod).**
  - The tunnel hostname without the Access token is refused.
  - A WebSocket with a foreign `Origin` is refused.
  - An SVG image opened directly doesn't run script.
  - Sign out everywhere ends web and local-install sessions and agent tokens.
- **Operations.**
  - Load test on a throwaway CX23 (30 sockets on one scene, 200 two-person
    rooms) shows p95 echo under 150 ms.
  - The restore drill in GitHub Actions passes.
  - `/api/health` goes to 503 on a simulated full disk or a stale backup,
    and the monitor mails.
  - A deploy during a drawing session shows "reconnecting" only briefly and
    loses nothing.
  - An old PWA bundle gets "Reload" and keeps its edits.
- **Regression.** All existing e2e scripts that the concept doesn't retire
  still pass, and so do local scenes, signed-out use, slides, PDF export and
  WebMCP.

## Stop and ask Fabian (only these)

- A Cloudflare, Google Cloud console or GitHub setting you can't change
  with the available credentials. Say exactly what to click or which
  permission to grant. This includes: removing `drive.install` and the Drive
  UI integration, and the OAuth consent screen text.
- Anything that would cost more than €10 a month in total, or a server
  bigger than a CX23.
- The legal texts: privacy page, terms, Hetzner AVV, records of processing.
  Draft them, but Fabian approves them.
- Flipping `CLOUD_SCENES` to `on`, and anything that deletes production
  data.
- A concept decision that turns out to be unworkable and has no obvious
  replacement in its spirit.

Otherwise don't ask; decide, log the decision, and keep going.

## Final report

When done, give Fabian:
- what is live, with links;
- the QA results: passed, failed, skipped and why;
- review findings fixed and dismissed;
- the monthly costs as configured;
- secrets he must store in his password manager;
- the manual steps left for him;
- the dated follow-ups (phase 8 cleanup after the transition; D1 is kept
  read-only for good and never deleted, decided 2026-12-11).
