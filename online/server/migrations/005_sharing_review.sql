-- Phase 4 security review (2026-12-10):
-- * an invitation binds only to an account whose sign-in address Google
--   verified (email_verified in the ID token, passed on by the Worker), so
--   nobody claims someone else's invite with an unverified address;
-- * someone added shows with name and picture only once they accepted it by
--   their own sign-in (accepted_at), so adding an address tells nothing about
--   whether it has an account.
update users set email_verified = false where email_verified is distinct from false;
alter table users alter column email_verified set default false;
alter table scene_members add column accepted_at timestamptz;
update scene_members set accepted_at = created_at where user_id is not null;
