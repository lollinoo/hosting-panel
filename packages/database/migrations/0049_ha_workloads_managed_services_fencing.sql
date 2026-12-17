-- HA Tiers, Workload Replicas, Managed Services, Fencing Epochs, Quorum Observer Reports, and Per-Tenant Backup Keys (FEAT-69 / ADR-0050 / ADR-0052).
-- Additive and idempotent: compatible with both PGlite and PostgreSQL 18.

ALTER TABLE app_stacks ADD COLUMN IF NOT EXISTS ha_tier TEXT NOT NULL DEFAULT 'single' CHECK (ha_tier IN ('single','warm-failover','active-active'));
ALTER TABLE app_stacks ADD COLUMN IF NOT EXISTS desired_replicas INTEGER NOT NULL DEFAULT 1 CHECK (desired_replicas >= 1 AND desired_replicas <= 32);
ALTER TABLE app_stacks ADD COLUMN IF NOT EXISTS fencing_epoch BIGINT NOT NULL DEFAULT 1 CHECK (fencing_epoch >= 1);
ALTER TABLE app_stacks ADD COLUMN IF NOT EXISTS node_pool_id TEXT REFERENCES node_pools(id) ON DELETE SET NULL;
ALTER TABLE app_stacks ADD COLUMN IF NOT EXISTS pool_allocation_id TEXT REFERENCES pool_allocations(id) ON DELETE SET NULL;
ALTER TABLE backup_targets ADD COLUMN IF NOT EXISTS fault_domain_id TEXT REFERENCES fault_domains(id) ON DELETE SET NULL;

CREATE TABLE IF NOT EXISTS workload_replicas (
  id TEXT PRIMARY KEY,
  stack_id TEXT NOT NULL REFERENCES app_stacks(id) ON DELETE CASCADE,
  organization_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  host_id TEXT NOT NULL REFERENCES hosts(id) ON DELETE RESTRICT,
  replica_index INTEGER NOT NULL CHECK (replica_index >= 0),
  role TEXT NOT NULL DEFAULT 'active' CHECK (role IN ('primary','active','standby')),
  status TEXT NOT NULL DEFAULT 'provisioning' CHECK (status IN ('provisioning','running','degraded','fenced','stopped')),
  fencing_epoch BIGINT NOT NULL DEFAULT 1 CHECK (fencing_epoch >= 1),
  wireguard_ip TEXT,
  published_port INTEGER,
  lease_expires_at TIMESTAMPTZ,
  last_seen_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (stack_id, replica_index)
);

CREATE INDEX IF NOT EXISTS idx_workload_replicas_host_status ON workload_replicas (host_id, status);

CREATE TABLE IF NOT EXISTS managed_services (
  id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  cluster_id TEXT NOT NULL REFERENCES clusters(id) ON DELETE CASCADE,
  node_pool_id TEXT REFERENCES node_pools(id) ON DELETE SET NULL,
  kind TEXT NOT NULL CHECK (kind IN ('postgres-ha','mariadb-ha','s3-ha','valkey-ha')),
  name TEXT NOT NULL,
  ha_tier TEXT NOT NULL DEFAULT 'warm-failover' CHECK (ha_tier IN ('single','warm-failover','active-active')),
  status TEXT NOT NULL DEFAULT 'ready' CHECK (status IN ('provisioning','ready','degraded','stopped')),
  endpoint_host TEXT NOT NULL,
  endpoint_port INTEGER NOT NULL CHECK (endpoint_port >= 1 AND endpoint_port <= 65535),
  fencing_epoch BIGINT NOT NULL DEFAULT 1 CHECK (fencing_epoch >= 1),
  credential_version INTEGER NOT NULL DEFAULT 1 CHECK (credential_version >= 1),
  credentials_ciphertext_base64 TEXT NOT NULL,
  credentials_iv_base64 TEXT NOT NULL,
  credentials_auth_tag_base64 TEXT NOT NULL,
  credentials_key_version INTEGER NOT NULL DEFAULT 1,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (organization_id, name)
);

CREATE TABLE IF NOT EXISTS workload_managed_service_bindings (
  id TEXT PRIMARY KEY,
  stack_id TEXT NOT NULL REFERENCES app_stacks(id) ON DELETE CASCADE,
  managed_service_id TEXT NOT NULL REFERENCES managed_services(id) ON DELETE RESTRICT,
  organization_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  env_prefix TEXT NOT NULL,
  credential_version INTEGER NOT NULL DEFAULT 1,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (stack_id, managed_service_id)
);

CREATE TABLE IF NOT EXISTS node_observer_reports (
  target_host_id TEXT NOT NULL REFERENCES hosts(id) ON DELETE CASCADE,
  observer_host_id TEXT NOT NULL REFERENCES hosts(id) ON DELETE CASCADE,
  observer_fault_domain_id TEXT NOT NULL REFERENCES fault_domains(id) ON DELETE CASCADE,
  observed_status TEXT NOT NULL CHECK (observed_status IN ('healthy','unreachable')),
  first_observed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_observed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (target_host_id, observer_host_id)
);

CREATE TABLE IF NOT EXISTS tenant_backup_keys (
  organization_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  key_version INTEGER NOT NULL DEFAULT 1,
  ciphertext_base64 TEXT NOT NULL,
  iv_base64 TEXT NOT NULL,
  auth_tag_base64 TEXT NOT NULL,
  master_key_version INTEGER NOT NULL DEFAULT 1,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (organization_id, key_version)
);
