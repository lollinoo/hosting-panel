-- A dump must start after the key transaction commits to cover that revision.
ALTER TABLE backup_policies ADD COLUMN IF NOT EXISTS key_revision integer NOT NULL DEFAULT 0;
ALTER TABLE panel_backup_copies ADD COLUMN IF NOT EXISTS key_revision integer NOT NULL DEFAULT 0;
UPDATE backup_policies SET key_revision = 1
WHERE scope = 'panel' AND key_revision = 0 AND EXISTS (SELECT 1 FROM tenant_backup_keys);
CREATE INDEX IF NOT EXISTS idx_panel_backup_key_coverage
ON panel_backup_copies (target_id, key_revision) WHERE status = 'succeeded';
