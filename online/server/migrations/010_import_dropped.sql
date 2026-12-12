-- The Drive import (code review G3): how many entries of a Drive file were left out because they
-- are not valid elements (an old file with odd entries is imported without them, not refused).
-- Additive only: a new column with a default.
alter table imports add column dropped integer not null default 0;
