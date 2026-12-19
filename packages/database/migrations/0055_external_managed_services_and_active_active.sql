-- External managed services (mode), site-level managed service bindings, and active-active site replicas (FEAT-79 / M3-B).
-- Additive and idempotent: compatible with both PGlite and PostgreSQL 18.

ALTER TABLE managed_services
  ADD COLUMN IF NOT EXISTS mode text NOT NULL DEFAULT 'managed';

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'ck_managed_services_mode'
  ) THEN
    ALTER TABLE managed_services
      ADD CONSTRAINT ck_managed_services_mode
      CHECK (mode IN ('managed', 'external'));
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS site_managed_service_bindings (
  id text PRIMARY KEY,
  site_id text NOT NULL REFERENCES sites(id) ON DELETE CASCADE,
  managed_service_id text NOT NULL REFERENCES managed_services(id) ON DELETE RESTRICT,
  organization_id text NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  env_prefix text NOT NULL,
  credential_version integer NOT NULL DEFAULT 1 CHECK (credential_version >= 1),
  created_at timestamptz NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_site_managed_service_bindings_site_service UNIQUE (site_id, managed_service_id)
);

CREATE INDEX IF NOT EXISTS idx_site_managed_service_bindings_site
  ON site_managed_service_bindings (site_id);
CREATE INDEX IF NOT EXISTS idx_site_managed_service_bindings_service
  ON site_managed_service_bindings (managed_service_id);

CREATE TABLE IF NOT EXISTS site_replicas (
  id text PRIMARY KEY,
  site_id text NOT NULL REFERENCES sites(id) ON DELETE CASCADE,
  organization_id text NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  host_id text NOT NULL REFERENCES hosts(id) ON DELETE RESTRICT,
  replica_index integer NOT NULL CHECK (replica_index >= 0),
  role text NOT NULL DEFAULT 'active' CHECK (role IN ('primary', 'active', 'standby')),
  status text NOT NULL DEFAULT 'provisioning' CHECK (status IN ('provisioning', 'running', 'degraded', 'fenced', 'stopped')),
  fencing_epoch bigint NOT NULL DEFAULT 1 CHECK (fencing_epoch >= 1),
  wireguard_ip text NULL,
  published_port integer NULL CHECK (published_port IS NULL OR (published_port >= 1 AND published_port <= 65535)),
  created_at timestamptz NOT NULL DEFAULT NOW(),
  updated_at timestamptz NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_site_replicas_site_index UNIQUE (site_id, replica_index),
  CONSTRAINT uq_site_replicas_site_host UNIQUE (site_id, host_id)
);

CREATE INDEX IF NOT EXISTS idx_site_replicas_host_status
  ON site_replicas (host_id, status);
CREATE INDEX IF NOT EXISTS idx_site_replicas_site
  ON site_replicas (site_id);
