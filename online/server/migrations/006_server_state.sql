-- Phase 6 (specs/2026-12-10-cloud-scenes-concept.html, "Postgres schema"): what lived in the
-- Cloudflare Worker's Durable Objects and its D1 database (kurviq-feedback) moves here.
-- Additive only. The Worker keeps its old routes behind SERVER_STATE for 30 days (the way back).

-- sign-in sessions (./src/sessions.ts): the browser holds a random 256-bit token (cookie __Host-kq,
-- or the local install's localStorage), we keep only its SHA-256. Sliding 30 days, at most 400.
-- The Google refresh token of the sign-in is sealed (AES-256-GCM, DRIVE_TOKEN_KEY, bound to this row).
-- "Sign out everywhere" deletes every row of the account (and raises users.agent_epoch).
create table sessions (
  id_hash bytea primary key,
  user_id uuid not null references users (id) on delete cascade,
  kind text not null check (kind in ('web', 'install')),
  -- the local install's page this session was handed to (it is refused from any other origin)
  origin text,
  sealed_refresh_token text not null,
  drive boolean not null default false,
  created_at timestamptz not null default now(),
  last_seen timestamptz not null default now(),
  expires_at timestamptz not null
);
create index sessions_user on sessions (user_id);
create index sessions_expires on sessions (expires_at);

-- agent sign-in codes redeemed (./src/agents/oauth.ts): each code is good once, its id kept until it expires
create table oauth_codes_used (
  code_id text primary key,
  expires_at timestamptz not null
);

-- short links kurviq.com/pub/<name> (as in D1: name, Drive file id, when; nothing about who)
create table pub_links (
  name text primary key,
  file_id text not null unique,
  created_at timestamptz not null default now()
);

-- bug reports and change requests (as in D1; sender: keyed hash, blanked after a day; deleted after 2 years)
create table feedback (
  id bigserial primary key,
  created_at timestamptz not null default now(),
  kind text not null,
  title text not null,
  text text not null,
  scene text,
  source text not null,
  sender text not null,
  status text not null default 'new',
  note text
);
create index feedback_created on feedback (created_at);
create index feedback_sender on feedback (sender, created_at);

-- the contact form (as in D1; sender blanked after a day; deleted after 1 year)
create table contact_messages (
  id bigserial primary key,
  created_at timestamptz not null default now(),
  name text,
  email text not null,
  message text not null,
  sender text not null,
  emailed integer not null default 0,
  status text not null default 'new'
);
create index contact_created on contact_messages (created_at);
create index contact_sender on contact_messages (sender, created_at);

-- usage statistics (CLAUDE.md "Usage statistics"): counters only, the same shape as in D1
create table stats_hourly (
  hour text not null,
  metric text not null,
  dim text not null,
  value bigint not null,
  primary key (hour, metric, dim)
);
create table stats_daily (
  day text not null,
  metric text not null,
  dim text not null,
  value bigint not null,
  primary key (day, metric, dim)
);

-- The day's random HMAC key and the HyperLogLog registers: UNLOGGED (no WAL, emptied after a crash)
-- and left out of every backup (src/backup.ts: --no-unlogged-table-data). Deleted when their
-- period ends; only the estimate goes on (stats_daily / stats_hourly).
create unlogged table stats_keys (
  day text primary key,
  key bytea not null
);
create unlogged table stats_hll (
  period text not null,
  idx integer not null,
  rank smallint not null,
  primary key (period, idx)
);
