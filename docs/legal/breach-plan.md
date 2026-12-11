# Kurviq: personal data breach plan (one page)

DRAFT for Fabian's approval. Owner: Fabian Wesner (Tecsteps GmbH). [Fabian: name a deputy who can act if you are unreachable.]

**Clock**: 72 hours from the moment we are *aware* (reasonably certain) that personal data was breached. Write the time down first.

## 1. Who checks what

| Signal | Where | Who |
|---|---|---|
| Health monitor mail (GitHub `health-monitor.yml`), `/api/health` 503 | mail | Fabian |
| SonarCloud / Dependabot security alerts | GitHub, mail | Fabian, per push and weekly |
| Unusual logins, tokens, access changes | Cloudflare audit log, Hetzner Console, GitHub security log | Fabian, monthly and on any alarm |
| Server error logs (route + scene id, 14 days) | `docker compose logs` in `/opt/kurviq` | Fabian, on any alarm |
| Reports from users / researchers | contact form, feedback, email | Fabian, daily |
| Notices from Hetzner, Cloudflare, Google | mail | Fabian |

## 2. Triage (within hours)

| Severity | Examples | Authority (Art. 33) | Users (Art. 34) |
|---|---|---|---|
| **Low**: unlikely risk | encrypted backup leaked without the private key; error log with scene ids exposed; outage with no data loss | No, log only | No |
| **Medium**: risk | access lists / emails exposed; one scene readable by a wrong person; data loss beyond the last backup | **Yes, within 72 h** | Only if risk is high |
| **High**: high risk | database or `.env` copied; `DRIVE_TOKEN_KEY` with the sealed tokens leaked; many scenes readable by others; account takeover | **Yes, within 72 h** | **Yes, without undue delay** |

When unsure, treat it as the next level up and notify.

## 3. Contain (first hour, as far as relevant)

1. **Stop the inflow**: stop the tunnel (`docker compose stop tunnel` in `/opt/kurviq`) or the app; or turn `CLOUD_SCENES` off in the Worker.
2. **Revoke the Access service token** `kurviq-worker` (Cloudflare Zero Trust → Access → Service Tokens), create a new one, update the Worker secrets `CF_ACCESS_CLIENT_ID` / `CF_ACCESS_CLIENT_SECRET`.
3. **Rotate secrets** (runbook `docs/server/RUNBOOK.md`): `EDGE_SECRET` (Worker and server), `POSTGRES_PASSWORD`, `KURVIQ_APP_DB_PASSWORD`, `TUNNEL_TOKEN`, `DRIVE_TOKEN_KEY` (move the old one to `_PREVIOUS` only if it is not compromised; if it is, delete the stored tokens so users turn the backup on again), `GOOGLE_CLIENT_SECRET`, the Cloudflare API token in `.env`.
4. **Google tokens leaked**: delete `drive_accounts.sealed_refresh_token` for all; if the OAuth client secret leaked, rotate it in the Google Cloud console (this ends all refresh tokens).
5. **Sessions**: raise every user's `agent_epoch` (ends agent tokens); "sign out everywhere" for affected accounts.
6. **Host compromised**: Hetzner Console → snapshot the server for evidence, then power off or cut network (firewall); rebuild on a new server from the R2 backup (runbook "Move to a new server").
7. **Keep evidence**: save logs, audit logs, the snapshot; don't delete before the facts are clear.

## 4. Notify the authority (Art. 33), within 72 hours

- **Authority**: Die Landesbeauftragte für den Datenschutz und für das Recht auf Akteneinsicht Brandenburg (LDA Brandenburg), Stahnsdorfer Damm 77, 14532 Kleinmachnow; www.lda.brandenburg.de [check: address, and the online breach-notification form on the website].
- **Content**: what happened and when; categories and approximate number of people and records; likely consequences; measures taken and planned; contact: Fabian Wesner, fabian.wesner@tecsteps.com.
- Not everything known yet: notify in steps (Art. 33(4)); late: give the reasons.
- Processors (Hetzner, Cloudflare) must tell us without undue delay; we notify, not they.

## 5. Inform users (Art. 34), when the risk is high

- Plain language: what happened, what data, what we did, what they should do (e.g. remove Kurviq at myaccount.google.com/permissions, check shared scenes), contact.
- **Channel**: email to the account addresses [Fabian: there is no mail sender for users yet: decide which one to use in an emergency] plus a banner in the app and a note on kurviq.com.
- Not needed if the data was unreadable (e.g. encrypted backup without key) or the risk is gone; a public notice instead if individual messages are disproportionate.

## 6. Internal log (Art. 33(5)), every breach, also the low ones

File: `docs/legal/breach-log.md` [Fabian: or outside the public repo, e.g. the company's document storage; the repo is public]. One entry per breach:

`date/time aware · what happened · data and people affected · severity and why · containment · notified authority (date, reference) or why not · users informed (date, how) or why not · lessons / follow-up`

Afterwards: update `records-of-processing.md` and the TOMs if anything changed.
