-- Sharing and comments (phase 4): the per-scene switch for people added by
-- email, and the public snapshot's version. Additive only (expand, then contract).

-- false: the people added by email have no access (the owner switched them off; their rows stay)
alter table scenes add column members_enabled boolean not null default true;
-- the seq the scene's public snapshot (R2 pub/<id>.json) was written at; null: none
alter table scenes add column public_seq bigint;

-- invites are looked up by address when someone signs in, and accounts by address when someone is invited
create index if not exists scene_members_pending on scene_members (lower(email)) where user_id is null;
