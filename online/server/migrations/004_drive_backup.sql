-- The Drive backup (phase 5, ./src/driveBackup.ts): each user may have their own cloud scenes
-- written as .excalidraw files into a folder "Kurviq backup" in their Google Drive.
-- Additive only (a NOT NULL relaxed, new nullable / defaulted columns, a trigger).

-- turning the backup off deletes the sealed token (the row stays: the folder and the files are kept)
alter table drive_accounts alter column sealed_refresh_token drop not null;
-- why the last attempt failed ('revoked', 'noAccess', 'quota', 'unreachable', 'busy', 'other'; null: fine),
-- how often in a row, and when the jobs try again (null: now)
alter table drive_accounts add column error_kind text;
alter table drive_accounts add column error_at timestamptz;
alter table drive_accounts add column failures integer not null default 0;
alter table drive_accounts add column retry_after timestamptz;
-- when the backup was turned on (last time)
alter table drive_accounts add column backup_since timestamptz;

-- what the backup file in Drive holds now: the scene's name and whether it is in Drive's bin
-- (pushed_seq / pushed_md5: the scene's version and the file's MD5 written last)
alter table drive_files add column pushed_name text;
alter table drive_files add column pushed_trashed boolean not null default false;
alter table drive_files add column pushed_at timestamptz;

-- A scene deleted for good while its owner's backup is on: its backup file goes to Drive's bin
-- (the row in drive_files goes with the scene, so the job carries the file's id).
create function drive_backup_gone() returns trigger language plpgsql as $$
begin
  insert into jobs (kind, key, payload)
  select 'drive-backup-gone', 'drive-backup-gone:' || f.drive_file_id, jsonb_build_object('user', f.user_id::text, 'file', f.drive_file_id)
    from drive_files f join drive_accounts d on d.user_id = f.user_id and d.backup = 'own'
   where f.scene_id = old.id and f.role = 'backup' and not f.pushed_trashed
  on conflict (key) do nothing;
  return old;
end $$;
create trigger scenes_drive_backup_gone before delete on scenes for each row execute function drive_backup_gone();

-- A scene whose file Drive keeps refusing (e.g. too big): its own failures and wait, so the
-- account's other scenes go on and their success doesn't reset this scene's wait. After the
-- last wait it is parked at its version (parked_seq): tried again when the scene changes,
-- or when the user turns the backup on again ("Try again now"). Gone with the scene.
create table drive_backup_scenes (
  scene_id uuid primary key references scenes(id) on delete cascade,
  user_id uuid not null references users(id) on delete cascade,
  failures integer not null default 0,
  error_kind text,
  last_error text,
  error_at timestamptz,
  retry_after timestamptz,
  parked_seq integer
);
create index drive_backup_scenes_user on drive_backup_scenes (user_id);
