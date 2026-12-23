ALTER TABLE backup_targets
  ADD COLUMN IF NOT EXISTS calendar jsonb,
  ADD COLUMN IF NOT EXISTS site_progress jsonb,
  ADD COLUMN IF NOT EXISTS app_progress jsonb;

CREATE TABLE IF NOT EXISTS backup_transfers (
  copy_id text PRIMARY KEY,
  lane text NOT NULL CHECK (lane IN ('site','stack','panel')),
  operation_id text NOT NULL REFERENCES operations(id) ON DELETE CASCADE,
  snapshot_id text,
  attempt integer NOT NULL DEFAULT 0,
  job_id text,
  due_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS backup_transfers_due ON backup_transfers(lane, due_at);
