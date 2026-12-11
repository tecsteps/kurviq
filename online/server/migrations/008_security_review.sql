-- Security review of phases 6 and 7. Additive only: nullable columns.
--
-- Jobs are claimed with a lease (src/jobs.ts), not held in an open transaction
-- while their handler runs: a handler waiting on a row lock (e.g. a user row an
-- account deletion holds) and that deletion waiting on the job's row lock
-- deadlocked across two connections, which Postgres can't see. The claim is
-- committed at once; the job's end is noted only while it is still this claim.

-- the run that holds the job (null: nobody), and until when (a crashed run's job is due again after it)
alter table jobs add column claim uuid;
alter table jobs add column claimed_until timestamptz;

-- the account's last "sign out everywhere" on the server (./src/sessions.ts endAllSessions): a sign-in sealed by
-- the Worker before the switch and signed in before it is not taken over (./src/signIn.ts takeOver)
alter table users add column signed_out_at timestamptz;

-- a session taken over from a sign-in sealed by the Worker: the hash of that sealed value, so presenting it again
-- (the Worker asking for every request of a browser that never got the new cookie) reuses the row instead of
-- making one every few minutes (./src/sessions.ts takeOverRow)
alter table sessions add column legacy_hash bytea;
create index sessions_legacy on sessions (legacy_hash) where legacy_hash is not null;
