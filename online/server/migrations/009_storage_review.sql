-- Code review of Kurviq cloud scenes (storage, backup, retention). Additive only: indexes.

-- an account's scenes, trash included (usage and quota checks, the trash list, scene creation):
-- scenes_owner_name covers only the scenes outside the trash
create index scenes_owner on scenes (owner_id);

-- the history retention (src/retention.ts pruneHistory) finds the scenes with changes older than 30 days
create index ops_at on ops (at);
