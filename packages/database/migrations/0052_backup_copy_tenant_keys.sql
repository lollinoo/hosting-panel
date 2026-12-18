-- Per-copy tenant encryption key metadata and cross-host restore source tracking (FEAT-75).
-- Additive and idempotent: compatible with both PGlite and PostgreSQL 18.

ALTER TABLE site_backup_copies
  ADD COLUMN IF NOT EXISTS backup_key_version INTEGER,
  ADD COLUMN IF NOT EXISTS backup_key_organization_id TEXT;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'chk_site_backup_copies_key_version'
  ) THEN
    ALTER TABLE site_backup_copies
      ADD CONSTRAINT chk_site_backup_copies_key_version
      CHECK (backup_key_version IS NULL OR backup_key_version >= 1);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'chk_site_backup_copies_key_pair'
  ) THEN
    ALTER TABLE site_backup_copies
      ADD CONSTRAINT chk_site_backup_copies_key_pair
      CHECK ((backup_key_version IS NULL) = (backup_key_organization_id IS NULL));
  END IF;
END $$;

ALTER TABLE app_stack_backup_copies
  ADD COLUMN IF NOT EXISTS backup_key_version INTEGER,
  ADD COLUMN IF NOT EXISTS backup_key_organization_id TEXT;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'chk_app_stack_backup_copies_key_version'
  ) THEN
    ALTER TABLE app_stack_backup_copies
      ADD CONSTRAINT chk_app_stack_backup_copies_key_version
      CHECK (backup_key_version IS NULL OR backup_key_version >= 1);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'chk_app_stack_backup_copies_key_pair'
  ) THEN
    ALTER TABLE app_stack_backup_copies
      ADD CONSTRAINT chk_app_stack_backup_copies_key_pair
      CHECK ((backup_key_version IS NULL) = (backup_key_organization_id IS NULL));
  END IF;
END $$;

-- No FK on restore_source_host_id so crash-recovery of a cross-host restore still knows the source host ID
-- even if the host row is later deleted.
ALTER TABLE site_backups
  ADD COLUMN IF NOT EXISTS restore_source_host_id TEXT;
