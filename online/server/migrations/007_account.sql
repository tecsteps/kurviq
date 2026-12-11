-- Phase 7 (launch): an account's agreement to the cloud scenes' privacy terms,
-- given in the app's launch banner before its scenes move into Kurviq cloud
-- (src/account.ts). Additive only: two nullable columns.

-- when the account agreed, and to which version of the terms (null: not yet; the app keeps it in Drive)
alter table users add column cloud_consent_at timestamptz;
alter table users add column cloud_consent_version text;
