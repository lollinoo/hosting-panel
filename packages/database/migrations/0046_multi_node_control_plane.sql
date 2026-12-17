-- Multi-node control plane foundation, outbound worker enrollment, stateless HA leases, and distributed auth rate limits (FEAT-66).
-- Additive and idempotent: compatible with both PGlite and PostgreSQL 18.

CREATE TABLE IF NOT EXISTS clusters (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  slug TEXT NOT NULL UNIQUE,
  wireguard_cidr TEXT NOT NULL DEFAULT '10.200.0.0/16',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS fault_domains (
  id TEXT PRIMARY KEY,
  cluster_id TEXT NOT NULL REFERENCES clusters(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  slug TEXT NOT NULL,
  provider_label TEXT NOT NULL DEFAULT 'self-hosted',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_fault_domains_cluster_slug UNIQUE (cluster_id, slug)
);

CREATE TABLE IF NOT EXISTS node_enrollments (
  id TEXT PRIMARY KEY,
  cluster_id TEXT NOT NULL REFERENCES clusters(id) ON DELETE CASCADE,
  fault_domain_id TEXT NOT NULL REFERENCES fault_domains(id) ON DELETE RESTRICT,
  label TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  intended_roles JSONB NOT NULL DEFAULT '["worker"]'::jsonb,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','enrolled','revoked','expired')),
  expires_at TIMESTAMPTZ NOT NULL,
  consumed_host_id TEXT REFERENCES hosts(id) ON DELETE SET NULL,
  created_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  consumed_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS control_plane_leases (
  lease_key TEXT PRIMARY KEY,
  holder_id TEXT NOT NULL,
  fencing_token BIGINT NOT NULL DEFAULT 1,
  acquired_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS auth_rate_limits (
  bucket_key TEXT PRIMARY KEY,
  window_started_at TIMESTAMPTZ NOT NULL,
  hit_count INTEGER NOT NULL DEFAULT 0,
  locked_until TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_auth_rate_limits_updated_at ON auth_rate_limits (updated_at);

ALTER TABLE hosts ADD COLUMN IF NOT EXISTS cluster_id TEXT REFERENCES clusters(id);
ALTER TABLE hosts ADD COLUMN IF NOT EXISTS fault_domain_id TEXT REFERENCES fault_domains(id);
ALTER TABLE hosts ADD COLUMN IF NOT EXISTS node_roles JSONB NOT NULL DEFAULT '["control-plane","edge","worker","data"]'::jsonb;
ALTER TABLE hosts ADD COLUMN IF NOT EXISTS transport_mode TEXT NOT NULL DEFAULT 'local-uds' CHECK (transport_mode IN ('local-uds','remote-outbound'));
ALTER TABLE hosts ADD COLUMN IF NOT EXISTS wireguard_public_key TEXT;
ALTER TABLE hosts ADD COLUMN IF NOT EXISTS wireguard_ip TEXT;
ALTER TABLE hosts ADD COLUMN IF NOT EXISTS ipc_ed25519_public_key TEXT;
ALTER TABLE hosts ADD COLUMN IF NOT EXISTS enrollment_status TEXT NOT NULL DEFAULT 'enrolled' CHECK (enrollment_status IN ('pending','enrolled','revoked'));
ALTER TABLE hosts ADD COLUMN IF NOT EXISTS fencing_epoch BIGINT NOT NULL DEFAULT 1;
ALTER TABLE hosts ADD COLUMN IF NOT EXISTS last_heartbeat_at TIMESTAMPTZ;

CREATE UNIQUE INDEX IF NOT EXISTS uq_hosts_cluster_wireguard_ip ON hosts (cluster_id, wireguard_ip) WHERE wireguard_ip IS NOT NULL;

ALTER TABLE outbox_events ADD COLUMN IF NOT EXISTS target_host_id TEXT REFERENCES hosts(id) ON DELETE SET NULL;
ALTER TABLE operations ADD COLUMN IF NOT EXISTS target_host_id TEXT REFERENCES hosts(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS idx_outbox_events_target_host ON outbox_events (target_host_id) WHERE target_host_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_operations_target_host ON operations (target_host_id) WHERE target_host_id IS NOT NULL;

INSERT INTO clusters (id, name, slug, wireguard_cidr)
VALUES ('cluster_default', 'Default Cluster', 'default', '10.200.0.0/16')
ON CONFLICT (id) DO NOTHING;

INSERT INTO fault_domains (id, cluster_id, name, slug, provider_label)
VALUES ('fd_default', 'cluster_default', 'Local Fault Domain', 'local', 'self-hosted')
ON CONFLICT (id) DO NOTHING;

UPDATE hosts SET cluster_id = 'cluster_default' WHERE cluster_id IS NULL;
UPDATE hosts SET fault_domain_id = 'fd_default' WHERE fault_domain_id IS NULL;
