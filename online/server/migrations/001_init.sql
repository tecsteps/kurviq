-- Kurviq cloud scenes: the first schema (specs/2026-12-10-cloud-scenes-concept.html, "Postgres schema").
-- Migrations only add (expand, then contract): a column or table is dropped one release after nothing uses it.

create table users (
  id uuid primary key default gen_random_uuid(),
  google_sub text not null unique,
  email text not null,
  email_verified boolean not null default true,
  name text,
  avatar text,
  created_at timestamptz not null default now(),
  deleted_at timestamptz,
  agent_epoch integer not null default 0
);
create index users_email on users (lower(email));

create table scenes (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references users (id),
  name text not null,
  name_key text not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  trashed_at timestamptz,
  link_access text not null default 'none' check (link_access in ('none', 'read', 'comment', 'write')),
  seq bigint not null default 0,
  bytes bigint not null default 0,
  thumb_key text
);
-- a scene's name is unique per owner among the scenes not in the trash
create unique index scenes_owner_name on scenes (owner_id, name_key) where trashed_at is null;

create table scene_members (
  scene_id uuid not null references scenes (id) on delete cascade,
  user_id uuid references users (id) on delete cascade,
  email text not null,
  role text not null check (role in ('read', 'comment', 'write')),
  invited_by uuid references users (id) on delete set null,
  created_at timestamptz not null default now()
);
create unique index scene_members_user on scene_members (scene_id, user_id) where user_id is not null;
create unique index scene_members_email on scene_members (scene_id, lower(email));
create index scene_members_by_user on scene_members (user_id);

-- the current elements of each scene
create table elements (
  scene_id uuid not null references scenes (id) on delete cascade,
  id text not null,
  seq bigint not null,
  version integer not null,
  deleted boolean not null default false,
  data jsonb not null,
  by uuid,
  primary key (scene_id, id)
);

-- every committed version of an element (the state at any seq = the newest row per id with seq <= it):
-- merge bases, History and "what changed since"; pruned after 30 days except the newest row per element
create table element_versions (
  scene_id uuid not null references scenes (id) on delete cascade,
  id text not null,
  seq bigint not null,
  data jsonb not null,
  primary key (scene_id, id, seq)
);

-- everything of a scene that is not an element or an image: appState settings, comments, fonts,
-- presentation (one row per change, the newest is current)
create table scene_docs (
  scene_id uuid not null references scenes (id) on delete cascade,
  seq bigint not null,
  doc jsonb not null,
  primary key (scene_id, seq)
);

-- the images a scene uses (bytes in R2 under f/<sha256>, shared between scenes with the same bytes)
create table scene_files (
  scene_id uuid not null references scenes (id) on delete cascade,
  file_id text not null,
  sha256 text not null,
  mime text not null,
  bytes integer not null,
  created_at timestamptz not null default now(),
  by uuid,
  primary key (scene_id, file_id)
);
create index scene_files_sha on scene_files (sha256);

-- one row per accepted batch: who changed what (fields per element), for agents and the activity log
create table ops (
  scene_id uuid not null references scenes (id) on delete cascade,
  seq bigint not null,
  batch_id text not null,
  by uuid,
  kind text not null check (kind in ('user', 'agent', 'import', 'restore')), -- NOSONAR S1192: allowed values of a CHECK constraint; plain DDL has no constants
  changed jsonb not null,
  at timestamptz not null default now(),
  primary key (scene_id, seq)
);
create unique index ops_batch on ops (scene_id, batch_id);

create table comment_reads (
  user_id uuid not null references users (id) on delete cascade,
  scene_id uuid not null references scenes (id) on delete cascade,
  thread_id text not null,
  seen_u bigint not null,
  primary key (user_id, scene_id, thread_id)
);

create table drive_accounts (
  user_id uuid primary key references users (id) on delete cascade,
  sealed_refresh_token text not null,
  folder_id text,
  backup text not null default 'off' check (backup in ('off', 'own')),
  last_error text,
  updated_at timestamptz not null default now()
);

create table drive_files (
  user_id uuid not null references users (id) on delete cascade,
  scene_id uuid not null references scenes (id) on delete cascade,
  drive_file_id text not null,
  role text not null check (role in ('import', 'backup')),
  pushed_seq bigint,
  pushed_md5 text,
  primary key (user_id, scene_id, role)
);
-- one scene per imported Drive file
create unique index drive_files_import on drive_files (drive_file_id) where role = 'import';

create table imports (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references users (id) on delete cascade,
  drive_file_id text not null,
  name text not null,
  scene_id uuid references scenes (id) on delete set null,
  status text not null check (status in ('waiting', 'running', 'done', 'skipped', 'failed')),
  detail text,
  at timestamptz not null default now()
);
create index imports_user on imports (user_id, at desc);

create table jobs (
  id bigserial primary key,
  kind text not null,
  key text not null unique,
  run_after timestamptz not null default now(),
  attempts integer not null default 0,
  last_error text,
  payload jsonb not null default '{}'::jsonb
);
create index jobs_due on jobs (run_after);

-- written by the backup container after each encrypted dump reached R2 (/api/health checks its age)
create table backups_done (
  at timestamptz primary key default now(),
  key text not null,
  bytes bigint not null
);

-- every image in R2 (f/<sha256>) once: the job files-gc deletes it a day after no scene uses it any more
create table file_blobs (
  sha256 text primary key,
  bytes bigint not null,
  unused_since timestamptz
);

-- a scene row deleted: its images may be unused now (marked, collected a day later)
create function mark_unused_files() returns trigger language plpgsql as $$
begin
  update file_blobs b set unused_since = now()
   where b.sha256 = old.sha256 and b.unused_since is null
     and (select count(*) from scene_files f where f.sha256 = old.sha256) = 0;
  return null;
end $$;
create trigger scene_files_unused after delete on scene_files for each row execute function mark_unused_files();
