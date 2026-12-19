-- Site HA tier, fencing epoch, node pool affinity, and warm-failover sync metadata (FEAT-78 / M3-A).
-- Additive and idempotent: compatible with both PGlite and PostgreSQL 18.

ALTER TABLE sites
  ADD COLUMN IF NOT EXISTS ha_tier TEXT NOT NULL DEFAULT 'single',
  ADD COLUMN IF NOT EXISTS fencing_epoch BIGINT NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS node_pool_id TEXT NULL REFERENCES node_pools(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS warm_failover_target_id TEXT NULL REFERENCES backup_targets(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS warm_failover_interval_minutes INTEGER NULL,
  ADD COLUMN IF NOT EXISTS last_warm_sync_at TIMESTAMPTZ NULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'ck_sites_ha_tier'
  ) THEN
    ALTER TABLE sites
      ADD CONSTRAINT ck_sites_ha_tier
      CHECK (ha_tier IN ('single', 'warm-failover', 'active-active'));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'ck_sites_fencing_epoch'
  ) THEN
    ALTER TABLE sites
      ADD CONSTRAINT ck_sites_fencing_epoch
      CHECK (fencing_epoch >= 1);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'ck_sites_warm_failover_interval'
  ) THEN
    ALTER TABLE sites
      ADD CONSTRAINT ck_sites_warm_failover_interval
      CHECK (warm_failover_interval_minutes IS NULL OR warm_failover_interval_minutes IN (5, 15, 30, 60));
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_sites_warm_failover_sync
  ON sites (ha_tier, last_warm_sync_at)
  WHERE ha_tier = 'warm-failover';

CREATE INDEX IF NOT EXISTS idx_sites_node_pool_id
  ON sites (node_pool_id)
  WHERE node_pool_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_sites_warm_failover_target_id
  ON sites (warm_failover_target_id)
  WHERE warm_failover_target_id IS NOT NULL;

ALTER TABLE site_backups DROP CONSTRAINT IF EXISTS site_backups_kind_check;
ALTER TABLE site_backups ADD CONSTRAINT site_backups_kind_check
  CHECK (kind IN ('nightly', 'manual', 'pre_update', 'warm_sync'));
