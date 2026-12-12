# Records of processing activities (Art. 30(1) GDPR): Kurviq

Approved on 2026-12-11 by Fabian Wesner (Tecsteps GmbH). Valid from the CLOUD_SCENES=on launch. Reviewed at least once a year
and whenever a processing changes.

**Open for Fabian**
- Decide where reports and takedowns are recorded (entry 11).
- Enter the date the Hetzner AVV was concluded in the processor table (`hetzner-avv.md`; set aside for now, not a
  precondition of the launch).

## Controller

| | |
|---|---|
| Controller | Tecsteps GmbH, Breitscheidstr. 42, 16321 Bernau bei Berlin, Germany |
| Represented by | Fabian Wesner, managing director (the only director) |
| Contact | kurviq.com/contact; postal and email address in kurviq.com/imprint |
| Data protection officer | none appointed |
| Service | Kurviq, kurviq.com (free drawing app based on Excalidraw) |
| Competent authority | Die Landesbeauftragte für den Datenschutz und für das Recht auf Akteneinsicht Brandenburg (LDA Brandenburg) |

## Processors and recipients (used in the entries below)

| Recipient | Role | What | Location / transfer |
|---|---|---|---|
| Hetzner Online GmbH, Gunzenhausen | Processor (Art. 28), AVV: see `hetzner-avv.md` | Server `kurviq-1` (Hetzner Cloud id 175549775, CX33) running the Kurviq app and Postgres, Kurviq's own since 2026-12-11. The shared host `allagentsgo` held Kurviq until then and no longer holds any Kurviq data (removed on 2026-12-11). | Germany, Nürnberg data centre (nbg1). No third-country transfer. |
| Cloudflare, Inc., San Francisco | Processor (Art. 28), Cloudflare Customer DPA (self-serve) | CDN / edge, Worker, Tunnel and Access, R2 storage (bucket `kurviq-files`: images, public snapshots; `kurviq-backups`: encrypted DB dumps), Durable Objects (the relay of Drive scenes during the transition, in memory only; the old `AccountGuard` object kept for the sign-out epoch; the old `SceneRoom` objects deleted 2026-12-12), Email Routing; D1 `kurviq-feedback` (statistics, feedback, contact, short links, "sign out everywhere" until 2026-12-11; since then kept read-only, never deleted) | R2 buckets with EU jurisdiction. Edge processing worldwide; transfer to the USA: EU-U.S. Data Privacy Framework (Art. 45) + SCCs in the DPA. |
| Google Ireland Limited / Google LLC | Separate controller (the user's own Google account) | Sign-in (OAuth), Drive import and backup (`drive.file`), Google Fonts fetched by the server | Google's own terms; transfers under Google's DPF certification. Not a processor of Tecsteps. |
| Provider of an AI agent the user connects | Separate controller (chosen by the user) | Agent requests and the tab's answers | Governed by the agent provider's terms. |
| GitHub, Inc. | Processor (Art. 28) | Code hosting, CI; the automated restore drill (GitHub Actions) decrypts a database backup with the backup's private age key, held as a GitHub secret (risk and mitigations: entry 7) | USA: EU-U.S. Data Privacy Framework (Art. 45) + SCCs. |
| Google Ireland Limited (Google Workspace) | Processor (Art. 28) | Tecsteps' mail on tecsteps.com: receives contact messages (entry 10), sends notices to users in an emergency (`breach-plan.md`) | Transfer to the USA: EU-U.S. Data Privacy Framework (Art. 45) + SCCs. |
| Other users of Kurviq | Recipients by the user's choice | Shared scenes, names, profile pictures, comments | — |

## Entries

### 1. Accounts and sign-in

- **Purpose**: let people sign in with Google, keep a Kurviq account, keep them signed in, end sessions ("Sign out", "Sign out everywhere").
- **Legal basis**: Art. 6(1)(b) GDPR (the terms of use).
- **Data subjects**: signed-in users.
- **Data**: Google account id (`google_sub`), email, `email_verified`, name, profile picture URL, created / deleted time; sign-in sessions on the server since 2026-12-11 (`sessions`: SHA-256 of the random session token the browser holds in the cookie `__Host-kq` or the local install's storage, the Google refresh token sealed with AES-256-GCM (`DRIVE_TOKEN_KEY`), kind, created / last seen / expiry); `kq_oauth_state` (1 h); the account's agent epoch (raised by "sign out everywhere"). Before 2026-12-11: sealed cookie `kq_google` and "sign out everywhere" records in Cloudflare D1 (kept read-only since 2026-12-11).
- **Recipients**: Hetzner (database), Cloudflare (Worker); Google (sign-in).
- **Third country**: Cloudflare edge (DPF + SCCs).
- **Retention / erasure**: until the account is deleted ("Delete my account": rows deleted at once; encrypted backups expire within 15 days); a session ends 30 days after its last use, at most 400 days after the sign-in (expired rows deleted by the hourly retention job); "Sign out" deletes the session, "sign out everywhere" every session of the account.
- **TOMs**: T1, T2, T3, T5, T6, T9.

### 2. Cloud scenes (content, comments, images, access lists, history)

- **Purpose**: store users' scenes so they can open, edit, share and restore them.
- **Legal basis**: Art. 6(1)(b) GDPR.
- **Data subjects**: users; people mentioned or depicted in scene content (content is the user's choice); comment authors.
- **Data**: scene content (elements, text, slides, settings, fonts), comments (text, author id and the name at the time), images (R2, by hash), access lists (scene members: email, user id, role, added by, accepted at; link access), comment read state, change history (op log per change: who, kind user / agent / import, changed fields; element versions; snapshots in R2: every 10 min of activity 30 days, daily 1 year), scene names, sizes.
- **Recipients**: Hetzner (database), Cloudflare (R2 EU, Worker); people the owner shares with.
- **Third country**: none for storage (Germany / R2 EU); Cloudflare edge in transit (DPF + SCCs).
- **Retention / erasure**: until deleted by the user; trash 30 days, then deleted for good; history and snapshots up to 1 year; images deleted when no scene uses them (after a day, at once on account deletion); account deletion deletes own scenes, their members, public snapshots and short links at once, images a day later. Comments and changes a user made in others' scenes stay in those scenes and their history; after the account is deleted the history keeps only its internal id, which no longer resolves to a name or address. Encrypted backups expire within 15 days.
- **Limits**: 2,000 scenes, 1 GB images per account, 50 MB images per scene, 5 MB per image, scene size limit.
- **TOMs**: T1–T9.

### 3. Live collaboration (presence, cursors)

- **Purpose**: show who is in a scene and where they work, in real time.
- **Legal basis**: Art. 6(1)(b) GDPR.
- **Data subjects**: users with the scene open.
- **Data**: cursors, selections, names, profile pictures, connection state.
- **Recipients**: the other people in the same scene; Cloudflare (WebSocket in transit), Hetzner (server memory).
- **Third country**: Cloudflare edge in transit (DPF + SCCs).
- **Retention / erasure**: in the server's memory only, never stored; gone when the person leaves (rooms unload 60 s after the last person).
- **TOMs**: T1, T2, T4.

### 4. Sharing and public links

- **Purpose**: let owners share scenes with people by email and by link; serve link-readable scenes to viewers without an account.
- **Legal basis**: Art. 6(1)(b) GDPR for the user; Art. 6(1)(f) GDPR for email addresses of added people who have no account yet (interest: sharing with them).
- **Data subjects**: owners, people added, viewers with the link.
- **Data**: email addresses, roles, who added whom; link access setting; public snapshots of link-readable scenes (R2, cached by Cloudflare up to 60 s); short links (name → scene, created at; Postgres since 2026-12-11, D1 before). Invites bind only to addresses Google verified. No emails are sent by Kurviq.
- **Recipients**: anyone with the link (for link-shared scenes); Cloudflare; Hetzner.
- **Third country**: Cloudflare edge (DPF + SCCs).
- **Retention / erasure**: with the scene; removing someone ends access at once; the public snapshot is removed at once when link access is turned off, the scene is trashed or deleted (`online/server/src/publicSnapshot.ts`); short links are freed when the scene is deleted for good.
- **TOMs**: T4, T7, T8.

### 5. Google Drive import and Drive backup

- **Purpose**: import scenes from the user's Drive; on request, keep a copy of the user's own scenes in their Drive.
- **Legal basis**: Art. 6(1)(b) GDPR.
- **Data subjects**: users who use import or backup.
- **Data**: import records (Drive file id, scene id, md5, status, error, time); backup setting, folder id, per-scene backup state, errors; Google refresh token sealed with AES-256-GCM (`DRIVE_TOKEN_KEY`, AAD = user id), opened only by the jobs; access tokens only in the jobs' memory.
- **Recipients**: Google (the user's own Drive; separate controller); Hetzner.
- **Third country**: Google (DPF).
- **Retention / erasure**: token deleted when the backup is turned off, when Google reports it revoked, or on account deletion; import records with the scene / account. Files in Drive are never deleted by Kurviq (trash follows trash). Imported originals are never written.
- **TOMs**: T3, T5, T6.

### 6. Agents (MCP)

- **Purpose**: let a user's AI agent read and edit scenes through the user's open tab.
- **Legal basis**: Art. 6(1)(b) GDPR.
- **Data subjects**: users who connect an agent.
- **Data**: agent OAuth tokens (1 h, renewable up to 90 days), agent requests and the tab's answers (in transit only, not stored), the agent's edits (stored as scene changes, kind `agent`), tool-call counts (statistics, entry 8).
- **Recipients**: the agent's provider (chosen by the user, separate controller); Cloudflare.
- **Third country**: depends on the agent provider (the user's choice); Cloudflare (DPF + SCCs).
- **Retention / erasure**: requests not stored; "Sign out all agents" and "sign out everywhere" end all tokens.
- **TOMs**: T2, T4.

### 7. Database backups

- **Purpose**: restore after loss or failure.
- **Legal basis**: Art. 6(1)(b) GDPR (keeping the service working) and Art. 6(1)(f) GDPR (security), Art. 32 GDPR.
- **Data subjects / data**: everything in the database (entries 1, 2, 4, 5).
- **Recipients**: Cloudflare R2 (`kurviq-backups`, EU jurisdiction), written through the Worker; GitHub (processor) for the restore drill.
- **Third country**: none for storage; the restore drill runs on a GitHub runner (USA, DPF + SCCs).
- **Retention / erasure**: hourly `pg_dump`, encrypted with age to a public key before leaving the server; bucket lock 14 days, deleted after 15 days. Private key offline (password manager). The private key is also a GitHub secret (`KURVIQ_BACKUP_AGE_IDENTITY`) for the automated restore drill in GitHub Actions, so a decrypted dump exists briefly on a GitHub runner (USA).
- **Risk (accepted)**: GitHub could in theory read the secret and decrypt the database backups. Accepted by Fabian Wesner on 2026-12-11 for an automated restore that is tested regularly; GitHub is a processor, the transfer to the USA rests on the DPF. Mitigations: the secret is used only in the restore drill workflow; the backups stay in R2 (EU jurisdiction); the drill's output (log) contains no data from the database.
- **TOMs**: T6, T9.

### 8. Usage statistics

- **Purpose**: understand how Kurviq is used (anonymous totals).
- **Legal basis**: Art. 6(1)(f) GDPR. No storage on or reading from the user's device (§ 25 TDDDG not triggered).
- **Data subjects**: visitors.
- **Data**: counters per hour / day (page loads by entry, country, device class; feature counts); daily unique-visitor estimate: HyperLogLog over HMAC(IP + user agent) with a random key per UTC day, deleted at day end. No IP, user agent, id or hash stored.
- **Recipients**: Cloudflare (the Worker hashes IP + user agent at the edge and sends only counters and the HyperLogLog register + rank); Hetzner (Postgres `stats_hourly` / `stats_daily`; the day's key and registers in UNLOGGED tables, never in a backup). Before 2026-12-11: Durable Object `Stats` and D1 (kept read-only since 2026-12-11).
- **Third country**: Cloudflare edge (DPF + SCCs).
- **Retention / erasure**: daily key and registers deleted at day end; the totals are anonymous and kept without a time limit.
- **TOMs**: T1, T5.

### 9. Feedback

- **Purpose**: receive bug reports and change requests (from the app and from agents).
- **Legal basis**: Art. 6(1)(f) GDPR (improving Kurviq).
- **Data subjects**: senders; anyone named in a report.
- **Data**: kind, title, text, scene name, source, time, status, note; keyed hash of the sender's IP (rate limit, blanked after a day).
- **Recipients**: Hetzner (Postgres, since 2026-12-11); Cloudflare (Worker in transit; D1 before, kept read-only since 2026-12-11).
- **Third country**: Cloudflare (DPF + SCCs).
- **Retention / erasure**: deleted 2 years after it was sent; sender hash blanked after ~25 hours (hourly job).
- **TOMs**: T1, T8.

### 10. Contact messages

- **Purpose**: answer messages sent through kurviq.com/contact.
- **Legal basis**: Art. 6(1)(b) GDPR (answering) / 6(1)(f) GDPR.
- **Data subjects**: senders.
- **Data**: name (optional), email, message, time, status; keyed hash of the IP (blanked after a day); emailed flag.
- **Recipients**: Hetzner (Postgres, since 2026-12-11); Cloudflare (Worker, Email Routing; D1 before, kept read-only since 2026-12-11); Tecsteps' mailbox on tecsteps.com (Google Workspace, Google Ireland Limited).
- **Third country**: Cloudflare (DPF + SCCs); Google Workspace, transfer to the USA (DPF + SCCs).
- **Retention / erasure**: deleted 1 year after receipt; sender hash blanked after a day.
- **TOMs**: T1, T8.

### 11. Security, abuse limits and error logs

- **Purpose**: protect the service and its users; find and fix errors.
- **Legal basis**: Art. 6(1)(f) GDPR; Art. 32 GDPR.
- **Data subjects**: users, visitors.
- **Data**: rate-limit buckets per account (adding people, sharing changes, creating scenes; in memory); storage counters; error logs with route and scene id only (no IPs, no content); takedown and suspension decisions (where they are recorded: see "Open for Fabian"). Reports come through the contact form (entry 10); there is no separate report link.
- **Recipients**: Hetzner; Cloudflare (edge security data, also for its own purposes).
- **Third country**: Cloudflare (DPF + SCCs).
- **Retention / erasure**: rate-limit state in memory only; error logs 14 days (rotated).
- **TOMs**: T1, T4, T8.

### 12. Local install and local-only scenes

Local-only scenes are stored only in the user's browser; Tecsteps does not process them. The local install (run by the user on their own machine) signs in through kurviq.com's sign-in routes (entry 1); everything else runs on the user's machine and is not a processing by Tecsteps. Not counted in statistics.

## Technical and organisational measures (Art. 32 GDPR)

- **T1 Minimisation**: no request logs with IPs or content; error logs route + scene id only, 14 days; statistics as anonymous counters; IP hashes for rate limits blanked after a day.
- **T2 Encryption in transit**: TLS to Cloudflare; Cloudflare Tunnel (outbound from the server) to the origin; WebSockets over TLS.
- **T3 Encryption at rest of secrets**: Google refresh tokens (Drive backup and sign-in sessions) sealed with AES-256-GCM (`DRIVE_TOKEN_KEY`, rotation via `DRIVE_TOKEN_KEY_PREVIOUS`); sessions stored only as the SHA-256 of their token; secrets only in `/opt/kurviq/.env` (root, mode 600), Worker secrets and GitHub secrets, never in the repo.
- **T4 Access control**: one access module (`online/server/src/access.ts`), checked on every route and every room message; roles re-read at join and before every commit; tested by a permission matrix (31 actions × 14 actors); removal ends sessions at once; agents act with the tab's role.
- **T5 Authentication**: Google sign-in only; invites bind only to Google-verified addresses; server trusts only the user id signed by the Worker (HMAC with `EDGE_SECRET`); "sign out everywhere".
- **T6 Network exposure**: the server has no open port for Kurviq; reached only through Cloudflare Access (service token `kurviq-worker`) and the tunnel; Postgres on an internal Docker network without route out; app role without schema rights; SSH key only, Hetzner firewall.
- **T7 Uploads**: images hash-checked, type allow-list, 5 MB max, served with `nosniff` and a sandboxing CSP.
- **T8 Abuse limits**: per-account token buckets; storage quotas; scene size limits; 200 people per scene.
- **T9 Availability and recovery**: hourly encrypted backups (age, public key on the server, private key offline), bucket lock 14 days, 15 days retention; restore drill; external health monitor; pinned image digests, weekly rebuilds, Dependabot, SonarCloud.
- **T10 Organisation**: breach plan (`breach-plan.md`); processor agreements (Hetzner AVV, Cloudflare DPA); only Fabian Wesner (managing director) has administrative access to Cloudflare, Hetzner, GitHub and the server; Kurviq runs on its own server `kurviq-1` since 2026-12-11 (firewall: inbound SSH only, key only), before any other user's data arrived; the shared host `allagentsgo` no longer holds Kurviq data.
