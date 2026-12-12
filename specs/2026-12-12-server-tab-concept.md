# Server tab: agents work on cloud scenes without an open Kurviq tab

Status: live on kurviq-1 since 2026-12-12 with SERVER_TAB=owner (the owner's two accounts); production check passed (list, read, view, create, edit with emoji + CJK, idempotent retry, focused view, open_scene refused, delete; tabs 255 MiB with one tab). SERVER_TAB=on for everyone since 2026-12-12 16:02 UTC (the owner's decision, without the planned week; SERVER_TAB_MAX 2; 6 since the load test of 2026-12-12, tabs 3 GB / 2 CPUs). Way back: SERVER_TAB=owner or off in .env + up -d app (.env.bak-servertab-on). Concept v2: v1 was reviewed once by Fable 5.2 (30 findings) and Astra 6.3 (21 findings);
v2 takes in their findings (numbers in brackets: F = Fable, A = Astra). Then implementation and tests.

## Goal

A remote agent (MCP at kurviq.com/mcp) can read, edit and look at the user's **own cloud scenes** when the user has
no Kurviq tab open. The real app does the work, so the agent sees the same pictures as in a tab: Kurviq runs it in a
headless Chromium on kurviq-1, the **server tab**. The user decides per agent ("may work without an open tab", off by
default).

Not in scope (first release): Drive scenes, scenes shared with the user (only scenes the account owns: [A11]), the
local install, showing anything to the user, agents approved while signed out.

## Today (what the design builds on)

- Agent tools run in a tab of the user's browser. The server's pairing hub (one process, in memory) relays commands
  over `/live/<key>`; `<key>` is a random key in the browser's localStorage, the server only knows its hash (the
  **pairing**). Agent tokens are sealed and stateless: `{p, c, e, u?, ae?}`; refresh tokens live 90 days and every
  refresh issues a new one. There is **no server-side record of agents**; "Sign out all agents" only makes a new key
  in the browser, old tokens stay valid and reach no tab.
- Tabs are ranked visible > focusedAt > connectedAt; a headless page is visible and focused.
- Sessions (`__Host-kq`) are Google-backed; requests are signed by the Worker; the tunnel only serves
  `origin.kurviq.com`, so a browser on kurviq-1 loads https://kurviq.com like any browser.
- Edits by name save over REST (kind from the request body); open scenes join their room as the account.

## Design

### 1. Agent grants (prerequisite; revocation that holds) [F1–F3, A2, A7, A8, F25]

Migration 013:

```
agent_grants(
  id          uuid primary key default gen_random_uuid(),   -- the grant id, sealed into every token as g
  user_id     uuid not null references users(id) on delete cascade,
  pairing     text not null,           -- the pairing hash
  client      text not null,           -- the client tag
  client_name text not null,           -- from the registration (max 80), "Agent (allowed before <date>)" for legacy
  redirect_host text,                  -- shown next to the name (the name is self-declared) [F20]
  legacy      boolean not null default false,
  without_tab boolean not null default false,
  refresh_seq integer not null default 0,
  created_at  timestamptz not null default now(),
  last_used   timestamptz,             -- written at most every 10 min
  revoked_at  timestamptz)
revoked_pairings(pairing text primary key, revoked_at timestamptz not null)   -- tombstones, for any account
```

- **Every approval makes a new grant** (new id), created when the code is redeemed (an approval never redeemed leaves
  nothing). Re-approving never revives an old grant [F1, A2].
- New tokens (code, access, refresh, upload) carry `g`. A token with `g` is valid only if its grant exists, is not
  revoked, belongs to `u`, and its pairing has no tombstone. One indexed query per MCP/upload request, no cache [A4].
- **Refresh rotation**: refresh tokens carry `r`; a refresh with `r = refresh_seq` (or `refresh_seq - 1` within 60 s,
  parallel refreshes) issues `refresh_seq + 1`; older ones are refused (`400 invalid_grant`) [A7].
- **Legacy tokens** (no `g`, approved before this release, bound with `u`): keep working with a user tab exactly as
  today, unless their pairing has a tombstone. On their next refresh they are exchanged into a grant marked `legacy`
  (if the pairing has no tombstone). A legacy grant can never get `without_tab`: the user must allow the agent again
  [F2]. Old Worker-era tokens (`s`/`i`) and unbound tokens: unchanged, never a server tab. Upload tokens without `g`
  reach user tabs only.
- **"Sign out all agents" and "Turn agent access off"** send the browser's key itself: `POST /api/agents/revoke-key
  {key}` (no account needed; the server hashes it, writes the tombstone and revokes every grant of the pairing, for
  every account). Works signed out and across accounts; the app makes a new key only after the server confirmed;
  offline: the old key is kept as "to revoke" in localStorage, retried at each start, and the dialog says it isn't
  done yet [F3, A8].
- **Sign out everywhere** and account deletion revoke all grants of the account (besides the agent epoch).
- **Agents dialog** (its own URL, `?dialog=agents`, signed in): the account's grants (name, redirect host, approved,
  last used, legacy marker), per grant "may work without an open tab" (only for non-legacy grants, cloud consent and
  `SERVER_TAB` allowing the account; shows the account email) and "Sign out". The switch lives **only here**, not on
  the consent page (no phishing one-click, nothing presettable by a URL) [F20, A6].
  API: `GET /api/agents`, `PATCH /api/agents/<id> {withoutTab: boolean}` (strict schema), `DELETE /api/agents/<id>`
  (all scoped to the signed-in user, 404 otherwise), `POST /api/agents/revoke-key`. Routed by the Worker through
  `handleCloud`'s Origin check but outside the cloud-enabled gate; the server checks Origin / `Sec-Fetch-Site` again
  [F21, A6].
- Grants are personal data: in the account export, the privacy page (EN/DE), and retention (rows revoked, or unused,
  for 90 days are deleted) [F22, A21].

### 2. The server tab's credential: its own cookie, in memory [F5, F10, F11, A3, A4, A19]

- The server tab gets its own cookie **`__Host-kqs`**, never `__Host-kq`. Every existing session path (Worker
  `cookieSession`, server `sessionOfRequest`, `pageSessionOf`, `tabSessionOf`, `/auth/*`, `/oauth/*`, `/mcp`,
  `/live/<key>`, Worker-only routes) sees "signed out" by construction; an old Worker drops the unknown cookie before
  the server (`kurviqCookies`). Fail-closed in every deploy order.
- The server-tab sessions live in the hub's memory: `Map<sha256(token), {user, email, startedAt}>`; no `sessions`
  migration, no Google code paths touched, nothing to clean up after a restart. A session lives as long as its tab.
- **One exact route table** (`online/server/src/serverTabRoutes.ts`, imported by the Worker like `edge.ts`), method +
  path regex + query/body rules; everything else is 403 "not for the server tab" [F9, A10]:
  - `GET /api/scenes/me` (answers `serverTab: true`);
  - `GET /api/scenes` (owned, not trash), `POST /api/scenes` (create);
  - `GET /api/scenes/<uuid>`, `PUT /api/scenes/<uuid>` (whole save; base version required), `PATCH /api/scenes/<uuid>`
    (rename only, base version required; no restore), `DELETE /api/scenes/<uuid>` (to the trash, base version
    required; no `forever`);
  - `GET /api/scenes/<uuid>/(history|changes|agent-version)`, the history item route;
  - `GET|PUT /api/scenes/<uuid>/files/<fileId>`; `GET /api/fonts/google…` (the Worker's font endpoint [A18]);
  - the `/live/server` upgrade.
- The Worker: in `handleCloud`, with no `__Host-kq` session but a `__Host-kqs` cookie, it checks the table, asks the
  server `POST /internal/server-session {token}` (not cached [A4]) and signs `EdgeUser {…, kind: "server", sid}`.
  The server checks the signed kind against the same table, checks the map entry on **every** request and again
  before a queued commit (the existing `endedSince` hook learns server sids), enforces **ownership** of the scene,
  never accepts invites when resolving the user [A11], and forces **kind "agent"** on every write [F9, A10].
- The server tab's pairing socket: `wss://kurviq.com/live/server` with the cookie; the upgrade finds the map entry
  and attaches it with role `server`. A second socket of the same session replaces the first. No tickets [F11, A9].

### 3. The hub [F4, F12–F14, F19, F29, A1, A14, A16, A20]

- `AgentAccess` carries the grant (`grant`, `withoutTab`, `legacy`), read from the database per request. A tab with
  role `server` serves an access only if `access.withoutTab` — in `openTabs`, so state, command, flush, scene API and
  uploads agree [F4, A1].
- **One server tab per account** (any pairing of the account whose grant has `withoutTab`) [F12].
- Ranking: user tabs first; a user tab counts as serving only if it pinged within 45 s (a sleeping laptop doesn't
  block) [F14].
- **One MCP request is pinned to one tab**: the first hub call of a request picks the tab, every later call of the same
  request goes to it; if it is gone, the tool answers "the tab changed, try again" [A14]. A user tab appearing takes
  over from the next request on.
- **Idempotent edits across tabs** [A14]: a REST agent save carries the batch id `agent:<requestId>` (the tools'
  request id), so a retry after a lost answer, a crash or a handover lands once (`landed_batches`, 60 days).
- **Start**: when an access with `withoutTab` has no serving tab, the account has agreed to the cloud terms, still has
  a live sign-in (a `web`/`install` session seen in the last 30 days [F8]) and `SERVER_TAB` allows it: one start per
  account at a time (shared promise), slot reserved while starting. Also started on `initialize` / `tools/list` and on
  uploads [F13, A16]. The tool waits up to 10 s, else answers "Kurviq's server is opening your scenes, try again in a
  few seconds" (no 5xx; stays under Cloudflare's limits) [F13, A20].
- **Limits**: `SERVER_TAB_MAX` = 2 at first [A20], 1 per account; a busy tab or one holding uploads younger than
  10 min is never evicted; otherwise the least recently used idle one (≥ 1 min) makes room; else "busy, try again in a
  minute". A failed start is not retried for 1 min per account.
- **Ends**: idle 10 min; the grant revoked / switch off (if no other `withoutTab` grant of the account uses it); the
  account's last live sign-in ends; sign out everywhere; account deletion; `SERVER_TAB` off; socket gone for 30 s;
  OUTDATED from the tab (new app deployed: restart and retry the command once) [F19]. Stopping = remove the map entry
  (immediately refused everywhere), tell the browser service, settle pending commands.
- App restart: the hub is empty; at start the app tells the browser service to reset (`DELETE /tabs`); the jobs role
  never does [F29].
- Uploads, payloads and checkpoints live in the tab that got them: a command that names one the tab doesn't have
  answers "upload it again" explicitly [F14, A16]. Upload sizes are aligned with what the cloud stores (5 MiB images,
  invalid images refused at upload) [A16].
- `appState` reports `serverTab: true` and counts no server tab as a user tab; `scene-saved` is not sent to it [F29].

### 4. The app in server-tab mode [F17, F18, A12, A13, A15, A17]

- `?server-tab=1` switches a restricted mode on synchronously at load (it only removes things): no Drive start, no
  sync (`syncNow` is a no-op centrally), no router, no banners/dialogs, no WebMCP, no live room joins, no presence.
  The browser service pre-seeds localStorage (`kurviq-own-space = c:<email>`, cloud accounts) before the first
  document, so the space bootstrap at module load is already right [F17, A12].
- Identity: from `GET /api/scenes/me` (must say `serverTab: true`, else the mode stops and never connects). The
  connection state gets the user explicitly; no Google token exists in this mode (callers of `getToken()` audited).
- Every scene list/read/write in this mode goes straight to the cloud API by scene **id**, resolved from a fresh
  listing at the start of each operation; no local cache, no IndexedDB persistence of scenes [A13, A15].
- **Tool and argument policy**, checked before any work (tools.mjs with `serverTab` in the app state, and the hub
  refusing the command types as a second line) [A17]: allowed: list_scenes, read_scene, get_scene, edit_scene,
  view_scene **by name**, save_scene for a **new** scene (no replace, no open), rename_scene, delete_scene (trash),
  clone_scene (no open), measure_text, validate_deck, add_font, create_view checkpoints, app_status, read_me,
  send_feedback. Refused with a clear text: open_scene, any `open: true`, `replace: true`, view_scene without a
  name, short_link, set_local_only, get/resolve_conflict, upstream exports. External image URLs are refused before
  media resolution (upload them) [A5].
- The service worker is blocked by the browser service (no registration, no precache download) [F18].

### 5. The browser service (on kurviq-1) [F6, F7, F15, F16, F23, F26–F28, A5, A19, A20]

- Two new compose services behind the profile `tabs`, built from one new Dockerfile stage (Debian bookworm-slim,
  Node 22, Debian's `chromium`, `puppeteer-core`, fonts `fonts-noto-core`, `fonts-noto-cjk`, `fonts-noto-color-emoji`,
  `fonts-liberation` [F16]):
  - **`tabs`**: Chromium + the control API. Only on the network `tabs` (**`internal: true`**: no gateway, no internet,
    no host, no metadata service). Launched with `--proxy-server=http://tabs-proxy:3128`, `--proxy-bypass-list=<-loopback>`,
    `--disable-background-networking --disable-component-update --disable-sync --disable-domain-reliability
    --force-webrtc-ip-handling-policy=disable_non_proxied_udp --disable-background-timer-throttling
    --disable-renderer-backgrounding --disable-backgrounding-occluded-windows --disable-breakpad --no-first-run
    --js-flags=--max-old-space-size=512`. Sandbox kept (seccomp profile for Chromium, `cap_drop: ALL`,
    `no-new-privileges`), `init: true`, `shm_size: 512m`, `/tmp` tmpfs, `ulimit core=0`, read-only root fs,
    memory 2 GB, `cpus: 1.5`, low `cpu_shares` [F15, F23]. Nothing logged about scenes, URLs or cookies.
  - **`tabs-proxy`**: a small CONNECT proxy (Node, same image), on `tabs` and the default network: only `CONNECT
    kurviq.com:443`, and only if the resolved address is public [F6, A5]. That is the browser's only way out.
- Control API on `tabs:8091`, used only by `app` (which joins the `tabs` network): bearer `TABS_SECRET` (constant-time
  compare), `POST /tabs {id, cookie, seed}` (the URL is fixed from `PUBLIC_ORIGIN` in its own env [F26]),
  `DELETE /tabs/<id>`, `DELETE /tabs`, `GET /health`. One Chromium process from service start; one incognito
  context per server tab; service worker blocked; the user agent stays Chromium's headless one plus
  " KurviqServerTab" (left out of the statistics by the existing bot rule) [F27].
- Chromium updates: the deploy script rebuilds the tabs image with a weekly build argument (fresh `apt-get`) [F15].
- **Deploy** [F7, A19]: first by hand on kurviq-1: the new `kurviq-deploy.sh` (builds both targets, prunes both
  repositories), `TABS_SECRET` in .env; then the release that adds the services; `COMPOSE_PROFILES=tabs` in .env turns
  them on (a host without it keeps deploying); `app` never depends on `tabs`. The release path list in the workflow
  and the dockerignore get the new files. RUNBOOK: what runs where, secrets, deploys, monitoring, rollback (a rollback
  keeps grant enforcement: the migration is additive and old code never serves without a tab).
- Cloudflare: one source IP with a headless UA; a WAF skip rule for kurviq-1's IP if Bot Fight Mode would challenge
  it (checked before rollout) [F28].

### 6. MCP and texts

- `app_status` and answers say when the server tab works: "The user has no Kurviq tab open; you work on Kurviq's
  server on their own cloud scenes. Nobody watches; they see your changes when they open the scene."
- The "not open" answer names the way: "…or the user allows this agent to work without an open tab: Kurviq → Agents".
- `send_feedback` needs no tab but a valid grant (or a bound legacy token) [A8].
- Skill text, SKILL.md parts shared with it, llms.txt, consent page (no checkbox, but the account shown and the
  approval bound to it [F20, A6]), McpDialog/agents dialog, privacy (EN/DE: grants stored, temporary browser data in
  the server's memory, unattended work, how to sign out an agent), terms (unattended agents act for the user).

### 7. Rollout and flags

- `SERVER_TAB` (server env): `off` (default) | `owner` | `on`. Order: migration + server, Worker, app, tabs services
  (profile), then `SERVER_TAB=owner`; `on` after a week without problems and a load test. Each step works without the
  next.
- Statistics: hourly `server_tabs` with dims `started`, `busy`, `failed`, `crashed`; CLAUDE.md table updated [F22, A21].

## Tests

- Unit (vitest, Postgres where noted):
  - grants (PG): new grant per approval; re-approve after revoke → old tokens refused; tombstone kills legacy and new
    tokens of the pairing for every account; revoke-key without account; legacy exchange on refresh, never
    `without_tab`; refresh rotation and parallel-refresh window; upload tokens with/without `g`; export, retention;
    sign out everywhere / deletion revoke all [F1–F4, A2, A7].
  - agents API: scoping, strict schema, Origin, cross-origin refused, another account's id 404, switch refused for
    legacy / no consent / flag off [F21, A6].
  - credential: `__Host-kqs` is invisible to every existing session path (Worker and server); the route table (each
    allowed and a list of refused routes, both sides); forced agent kind; ownership; no invite acceptance; ended map
    entry refused at once and before a queued commit; old Worker drops the cookie [F5, F9, A3, A4, A10, A11].
  - hub: per-grant serving (two clients, one switch), one tab per account, ranking and the 45 s ping rule, request
    pinning, single-flight start, waits and texts, limits/eviction rules, ends (each trigger), OUTDATED restart,
    reset at start only for the app role [F4, F12–F14, F19, A1, A14, A20].
  - idempotency: the same request id saved twice lands once.
  - app: server mode synchronous, no sync/room/router/Drive, identity from `/api/scenes/me`, stops without
    `serverTab: true`, by-id operations with a fresh listing, tool/argument policy (every tool, refused combinations,
    mixed batches) [A12, A13, A15, A17].
  - browser service: control API auth, start/stop/reset with a fake launcher; the proxy (allowed host, IP literal,
    private address, other port, non-CONNECT refused).
- e2e (new `scenes-plugin/test/e2e/server-tab.mjs`, local stack with the real `tabs` service and proxy processes and
  Chrome): agent with the switch and no user tab: list, read, edit (a second browser sees "Agent (for X)" live), view
  (compared with a user tab's render with a tolerance; a scene with emoji and CJK), upload an image and use it (saved
  image checked from a fresh context), create, rename, delete; parallel first calls start one tab; a user tab opens →
  the next request goes there; switch off → refused with and without a user tab; "Sign out all agents" signed out →
  token refused; sign out everywhere / last sign-out → tab gone; idle stop; `__Host-kqs` in a normal browser opens no
  account/sharing/Drive/auth route; egress from the page (127.0.0.1, `app:8080`, an IP literal, a WebSocket, a worker
  fetch, a redirect off kurviq.com) fails.
- One run of the real container image in Docker (sandbox, fonts, proxy, internal network) as a documented step.
- Regression: agent-mcp, cloud-agent, cloud-collab, cloud-share, cloud-home, server-sessions, permissions, smoke.
- Load: 2 server tabs rendering large scenes beside interactive users: memory peaks, CPU, room commit p95, cold start.
- Production (owner): Cloudflare lets the headless browser through; list/read/edit/view without a tab; `docker stats`.
