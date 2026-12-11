# Hetzner: concluding the data processing agreement (AVV)

Approved on 2026-12-11 by Fabian Wesner. Do this **before any user's data other than your own reaches the server** (at the
latest before the CLOUD_SCENES=on launch). Hetzner Online GmbH is Kurviq's processor (Art. 28 GDPR) for the server and its
database.

**Open for Fabian**
- Conclude the AVV in Hetzner's account portal (steps below; the UI labels are from memory, check each one) and download the PDF.
- Decide whether to tick "special categories not excluded" (step 5).
- File the PDF in your folder for contracts (see "Where to file it") and enter the date in `records-of-processing.md`.
- Save a PDF of Cloudflare's Customer DPA in force on the launch date next to it.

The server: **`kurviq-1`**, Hetzner Cloud id 175549775, type CX33, location Nürnberg (`nbg1`), Kurviq's own since 2026-12-11.
The shared host `allagentsgo` (also nbg1) held Kurviq until then; Kurviq's data and files were removed from it on 2026-12-11, so
the AVV needs to cover only `kurviq-1` (or all products of the account).

## Steps (Hetzner account)

The AVV is concluded online, in Hetzner's account portal, not by mail. UI labels below are from memory: check each one.

1. Sign in at **https://accounts.hetzner.com** with the Hetzner account that owns the Cloud project (Tecsteps GmbH)
   (check: the same login as console.hetzner.com).
2. Make sure the account's **customer data** show the company: Tecsteps GmbH, Breitscheidstr. 42, 16321 Bernau bei Berlin, and a
   representative (Fabian Wesner, managing director). The AVV is made with this customer.
3. Open **"Datenschutz" / "Data protection"** in the account menu, then **"Auftragsverarbeitung" / "Order processing"**
   (on some accounts it is under "Verträge" / "Contracts").
4. Choose **"Neuen Vertrag anlegen" / "Create agreement"** (or similar). Hetzner's standard AVV text with its own
   technical and organisational measures (Anlage / annex) is used; you only fill in the details below.
5. Fill in (wording suggestions; Hetzner's form may have fixed choices, pick the closest):
   - **Products / servers covered**: Hetzner Cloud, project of Kurviq; server `kurviq-1` (id 175549775, CX33), location
     Nürnberg (`nbg1`); or all products of the account.
   - **Type of data / categories of data**: account data (Google account id, email address, name, profile picture), content data
     (drawings, text, comments, images uploaded by users), sharing data (email addresses of invited people, roles), usage and
     history data (who changed what and when), technical data (sealed OAuth tokens, error logs with route and scene id).
   - **Categories of data subjects**: users of kurviq.com (customers / end users), people invited to scenes by email,
     people mentioned in content or comments.
   - **Purpose / nature of processing**: hosting (storage and computing) of the web application Kurviq and its database.
   - **Duration**: for the term of the hosting contract.
   - **Special categories (Art. 9)**: none intended. Users could put anything in a drawing: whether to tick "not excluded"
     is open (see the top).
6. Check the summary, accept, and **download the PDF** of the concluded agreement (with Hetzner's TOMs annex).
   (Check whether it is signed electronically or needs a signature and upload.)
7. Note Hetzner's sub-processors list linked in the agreement; you get notified of changes by email (keep the account email
   monitored).

## Where to file it

- **Not in this repository** (it is public). Store the PDF in Tecsteps' document storage, folder `Verträge / Datenschutz / AVV`,
  as `<date>_AVV_Hetzner_Online_GmbH.pdf` (the folder is yours to choose, see the top).
- Add the date to `records-of-processing.md` (processor table, Hetzner row): "AVV concluded on <date>".
- Same procedure again if Kurviq moves to a new Hetzner account or product not covered.

## Cloudflare

- Cloudflare's **Customer DPA applies automatically** as part of its self-serve subscription terms; nothing to sign:
  https://www.cloudflare.com/cloudflare-customer-dpa/ . It includes the EU Standard Contractual Clauses; Cloudflare is also
  certified under the EU-U.S. Data Privacy Framework. Save a PDF of the version in force on the launch date next to the Hetzner
  AVV, for the record (a countersigned copy may be requested in the dashboard, if wanted).
- The R2 buckets `kurviq-files` and `kurviq-backups` were created with **EU jurisdiction** (data stored in the EU). Check in the
  Cloudflare dashboard → R2 → bucket → Settings that "Jurisdiction: EU" is shown, and keep it so for any new bucket.
