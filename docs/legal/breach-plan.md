# Kurviq: personal data breach plan (one page)

Approved on 2026-12-11 by Fabian Wesner. Owner: Fabian Wesner (Tecsteps GmbH). No deputy for now (decided 2026-12-11).

**Open for Fabian**
- Decide where the internal breach log is kept (section 6): outside this public repository.
- Check the authority's address and its online breach-notification form (section 4).

**Clock**: 72 hours from the moment we are *aware* (reasonably certain) that personal data was breached. Write the time down first.

## 1. Who checks what

| Signal | Where | Who |
|---|---|---|
| Health monitor mail (GitHub `health-monitor.yml`), `/api/health` 503 | mail | Fabian |
| SonarCloud / Dependabot security alerts | GitHub, mail | Fabian, per push and weekly |
| Unusual logins, tokens, access changes | Cloudflare audit log, Hetzner Console, GitHub security log | Fabian, monthly and on any alarm |
| Server error logs (route + scene id, 14 days) | `docker compose logs` in `/opt/kurviq` on `kurviq-1` | Fabian, on any alarm |
| Reports from users / researchers | contact form, feedback, email | Fabian, daily |
| Notices from Hetzner, Cloudflare, Google | mail | Fabian |

## 2. Triage (within hours)

| Severity | Examples | Authority (Art. 33) | Users (Art. 34) |
|---|---|---|---|
| **Low**: unlikely risk | encrypted backup leaked without the private key; error log with scene ids exposed; outage with no data loss | No, log only | No |
| **Medium**: risk | access lists / emails exposed; one scene readable by a wrong person; data loss beyond the last backup | **Yes, within 72 h** | Only if risk is high |
| **High**: high risk | database or `.env` copied; `DRIVE_TOKEN_KEY` with the sealed tokens (Drive backup and sign-in sessions) leaked; many scenes readable by others; account takeover | **Yes, within 72 h** | **Yes, without undue delay** |

When unsure, treat it as the next level up and notify.

## 3. Contain (first hour, as far as relevant)

1. **Stop the inflow**: stop the tunnel (`docker compose stop tunnel` in `/opt/kurviq` on `kurviq-1`) or the app; or turn `CLOUD_SCENES` off in the Worker.
2. **Revoke the Access service token** `kurviq-worker` (Cloudflare Zero Trust → Access → Service Tokens), create a new one, update the Worker secrets `CF_ACCESS_CLIENT_ID` / `CF_ACCESS_CLIENT_SECRET`.
3. **Rotate secrets** (runbook `docs/server/RUNBOOK.md`): `EDGE_SECRET` (Worker and server), `POSTGRES_PASSWORD`, `KURVIQ_APP_DB_PASSWORD`, `TUNNEL_TOKEN`, `DRIVE_TOKEN_KEY` (move the old one to `_PREVIOUS` only if it is not compromised; if it is, delete the stored tokens so users turn the backup on again), `GOOGLE_CLIENT_SECRET`, the Cloudflare API token in `.env`.
4. **Google tokens leaked**: delete `drive_accounts.sealed_refresh_token` for all and every row of `sessions` (it holds the sign-ins' sealed refresh tokens; everyone signs in again); if the OAuth client secret leaked, rotate it in the Google Cloud console (this ends all refresh tokens).
5. **Sessions**: raise every user's `agent_epoch` (ends agent tokens); "sign out everywhere" for affected accounts (deletes their `sessions` rows), or delete all `sessions` rows to sign everyone out.
6. **Host compromised**: Hetzner Console → server `kurviq-1` (id 175549775, CX33, nbg1) → snapshot the server for evidence, then power off or cut network (firewall); rebuild on a new server from the R2 backup (runbook "Move to a new server").
7. **Keep evidence**: save logs, audit logs, the snapshot; don't delete before the facts are clear.

## 4. Notify the authority (Art. 33), within 72 hours

- **Authority**: Die Landesbeauftragte für den Datenschutz und für das Recht auf Akteneinsicht Brandenburg (LDA Brandenburg), Stahnsdorfer Damm 77, 14532 Kleinmachnow; www.lda.brandenburg.de (address and form: see "Open for Fabian").
- **Content**: what happened and when; categories and approximate number of people and records; likely consequences; measures taken and planned; contact: Fabian Wesner (address as in kurviq.com/imprint).
- Not everything known yet: notify in steps (Art. 33(4)); late: give the reasons.
- Processors (Hetzner, Cloudflare) must tell us without undue delay; we notify, not they.

## 5. Inform users (Art. 34), when the risk is high

- Plain language: what happened, what data, what we did, what they should do (e.g. remove Kurviq at myaccount.google.com/permissions, check shared scenes), contact.
- **Channel**: email to the account addresses, sent from a tecsteps.com address (Tecsteps' Google Workspace), plus a banner in the app and a note on kurviq.com.
- Not needed if the data was unreadable (e.g. encrypted backup without key) or the risk is gone; a public notice instead if individual messages are disproportionate.

## 6. Internal log (Art. 33(5)), every breach, also the low ones

File: outside this public repository, in the company's document storage (where: see "Open for Fabian"). One entry per breach:

`date/time aware · what happened · data and people affected · severity and why · containment · notified authority (date, reference) or why not · users informed (date, how) or why not · lessons / follow-up`

Afterwards: update `records-of-processing.md` and the TOMs if anything changed.
