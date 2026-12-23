-- Only the chosen backup may be recovered on this installation. Expiry removes the binding.
CREATE TABLE IF NOT EXISTS app_stack_recovery_sources (
  stack_id TEXT PRIMARY KEY REFERENCES app_stacks(id) ON DELETE CASCADE,
  backup_id TEXT NOT NULL REFERENCES app_stack_backups(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_app_stack_recovery_backup ON app_stack_recovery_sources (backup_id);
