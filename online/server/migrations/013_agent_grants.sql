-- Server tab (specs/2026-12-12-server-tab-concept.md §1): every agent approval is a grant
-- the server knows, so it can be listed, signed out one by one, and allowed to work without
-- an open Kurviq tab. Tokens carry the grant's id (g); a token whose grant is gone or revoked,
-- or whose pairing has a tombstone, is refused. Additive only: two new tables.

create table agent_grants (
  -- the grant id, sealed into every token as g; a new one per approval (never revived)
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references users (id) on delete cascade,
  -- the pairing (hash of the browser's agent key) and the client tag (hash of the client id)
  pairing text not null,
  client text not null,
  -- from the client's registration (self-declared, max 80), or "Agent (allowed before <date>)" for legacy grants
  client_name text not null,
  -- the host of the redirect address (shown next to the name); null: an app on the user's computer (loopback)
  redirect_host text,
  -- exchanged from a token approved before grants existed: never allowed without a tab
  legacy boolean not null default false,
  -- "may work without an open tab" (the agents dialog)
  without_tab boolean not null default false,
  -- refresh rotation: the r of the newest refresh token, and when it was issued (60 s for parallel refreshes)
  refresh_seq integer not null default 0,
  refreshed_at timestamptz,
  created_at timestamptz not null default now(),
  -- written at most every 10 minutes
  last_used timestamptz,
  revoked_at timestamptz
);

create index agent_grants_user on agent_grants (user_id);
create index agent_grants_pairing on agent_grants (pairing);
-- a legacy token is exchanged once per (account, pairing, client)
create unique index agent_grants_legacy on agent_grants (user_id, pairing, client) where legacy;

-- "Sign out all agents" / "Turn agent access off" in a browser: its pairing, for every account
create table revoked_pairings (
  pairing text primary key,
  revoked_at timestamptz not null
);
