CREATE TABLE IF NOT EXISTS backup_archive_challenges (
  target_id TEXT PRIMARY KEY REFERENCES backup_targets(id) ON DELETE CASCADE,
  actor_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  session_hash TEXT NOT NULL,
  recipient TEXT NOT NULL,
  answer_digest TEXT NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL
);
CREATE TABLE IF NOT EXISTS backup_archive_recipients (
  target_id TEXT NOT NULL REFERENCES backup_targets(id) ON DELETE CASCADE,
  version INTEGER NOT NULL CHECK (version > 0),
  recipient TEXT NOT NULL,
  PRIMARY KEY (target_id, version)
);
CREATE TABLE IF NOT EXISTS backup_archive_templates (
  template_id TEXT PRIMARY KEY REFERENCES app_templates(id) ON DELETE CASCADE
);
ALTER TABLE site_backup_copies ADD COLUMN IF NOT EXISTS archive_key_version INTEGER;
ALTER TABLE app_stack_backup_copies ADD COLUMN IF NOT EXISTS archive_key_version INTEGER;
ALTER TABLE site_backup_copies ADD COLUMN IF NOT EXISTS archive_import JSONB;
ALTER TABLE app_stack_backup_copies ADD COLUMN IF NOT EXISTS archive_import JSONB;
CREATE TABLE IF NOT EXISTS backup_archive_uploads (
  upload_id TEXT PRIMARY KEY,
  expires_at TIMESTAMPTZ NOT NULL
);
