-- Enrich panel branding (FEAT-80, ADR-0047): adds optional identity, login, metadata, footer, and
-- structured email template configuration on `panel_branding`, plus `panel_branding_assets` for
-- validated raster logos (`logo_light`, `logo_dark`) and `favicon` stored in PostgreSQL (HA-safe
-- and automatically captured by `pg_dump`). Strictly additive and idempotent so rollback stays safe.

ALTER TABLE panel_branding
  ADD COLUMN IF NOT EXISTS hide_name_with_logo BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS settings JSONB NOT NULL DEFAULT '{}'::jsonb;

CREATE TABLE IF NOT EXISTS panel_branding_assets (
  slot TEXT PRIMARY KEY CHECK (slot IN ('logo_light', 'logo_dark', 'favicon')),
  mime_type TEXT NOT NULL CHECK (mime_type IN ('image/png', 'image/webp', 'image/jpeg', 'image/x-icon')),
  sha256 TEXT NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  byte_size INTEGER NOT NULL CHECK (byte_size > 0 AND byte_size <= 262144),
  width INTEGER NOT NULL CHECK (width > 0 AND width <= 2048),
  height INTEGER NOT NULL CHECK (height > 0 AND height <= 1024),
  data_base64 TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  CONSTRAINT chk_panel_branding_assets_slot_rules CHECK (
    (slot = 'favicon' AND byte_size <= 65536 AND width <= 512 AND height <= 512 AND mime_type IN ('image/png', 'image/x-icon', 'image/webp'))
    OR
    (slot IN ('logo_light', 'logo_dark') AND mime_type IN ('image/png', 'image/webp', 'image/jpeg'))
  )
);
