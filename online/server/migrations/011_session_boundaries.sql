-- Code review round 2 (sessions): the deletion boundary of an account, kept in the database (it was in the
-- app's memory, lost at a restart and cleared by any new sign-in). Additive only: a new table and a trigger.
--
-- When an account's row goes (src/accountStore.ts deleteAccountRows), its Google id and the moment are noted
-- in the same transaction. A request signed in before that moment (a session the Worker still had cached, a
-- request under way) is refused and never makes the account again (src/store.ts userOf); a sign-in made after
-- it does. Kept one day (src/sessions.ts pruneSessions): far longer than any cached session.
create table account_deletions (
  google_sub text primary key,
  deleted_at timestamptz not null
);

create function note_account_deletion() returns trigger language plpgsql as $$
begin
  insert into account_deletions (google_sub, deleted_at) values (old.google_sub, clock_timestamp())
    on conflict (google_sub) do update set deleted_at = excluded.deleted_at;
  return old;
end;
$$;

create trigger users_deleted after delete on users for each row execute function note_account_deletion();
