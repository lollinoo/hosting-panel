-- The tar archive of one backup of an application, for the server administrator's download (ADR-0038 K13, issue #61).
-- The five columns mirror the ones a backup of a site carries since 0010 and 0022: the operation that prepares the
-- archive, its state, the problem class when it failed, the end of the hour it stays on the executor, and the destination
-- it was read from (NULL when that destination is gone). Additive: every column is NULL on every existing row, which is
-- "no archive", and the previous release, after an automatic rollback, never names them and writes backups without them.
-- An archive is transient (the executor drops it after an hour and at a restart), so no downgrade gate is needed. Safe to
-- run again.
ALTER TABLE app_stack_backups
  ADD COLUMN IF NOT EXISTS archive_operation_id TEXT,
  ADD COLUMN IF NOT EXISTS archive_status TEXT CHECK (archive_status IN ('preparing', 'ready', 'failed')),
  ADD COLUMN IF NOT EXISTS archive_problem TEXT,
  ADD COLUMN IF NOT EXISTS archive_ready_until TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS archive_target_id TEXT REFERENCES backup_targets(id) ON DELETE SET NULL;
