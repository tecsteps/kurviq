-- Code review round 2 (S2): the evidence that a batch landed outlives the detailed history.
-- Retention (src/retention.ts) deletes ops older than 30 days; a tab that was asleep longer
-- and reconnects with an unanswered batch must still learn that it landed (else it would
-- send an old change again on top of newer ones). Before deleting an op, retention copies
-- its batch identity here; these tiny rows are kept LANDED_DAYS (180) by `at`.
-- Additive only: a new table.
create table landed_batches (
  scene_id uuid not null references scenes (id) on delete cascade,
  batch_id text not null,
  seq bigint not null,
  at timestamptz not null,
  primary key (scene_id, batch_id)
);

create index landed_batches_at on landed_batches (at);
