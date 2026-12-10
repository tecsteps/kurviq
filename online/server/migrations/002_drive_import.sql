-- The Drive import (phase 2): what Kurviq knows of an imported Drive file's content, so a later
-- import of the changed file merges only what changed in Drive (./src/importRules.ts).
-- Additive only: a new nullable column.

-- {elements: {<id>: [version in Drive, versionNonce in Drive, version in the cloud scene]}, appState: {…}}
alter table drive_files add column drive_state jsonb;
