-- Node pools, shared-readiness host snapshots, and tenant pool allocations (FEAT-67).
-- Additive and idempotent: compatible with both PGlite and PostgreSQL 18.

CREATE TABLE IF NOT EXISTS node_pools (
  id TEXT PRIMARY KEY,
  cluster_id TEXT NOT NULL REFERENCES clusters(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  slug TEXT NOT NULL,
  isolation_policy TEXT NOT NULL DEFAULT 'dedicated' CHECK (isolation_policy IN ('dedicated','shared')),
  dedicated_organization_id TEXT REFERENCES organizations(id) ON DELETE SET NULL,
  allow_custom_compose BOOLEAN NOT NULL DEFAULT FALSE,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','draining','disabled')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_node_pools_cluster_slug UNIQUE (cluster_id, slug),
  CONSTRAINT chk_node_pools_shared_no_custom_compose CHECK (NOT (isolation_policy = 'shared' AND allow_custom_compose = TRUE))
);

CREATE TABLE IF NOT EXISTS pool_allocations (
  id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  node_pool_id TEXT NOT NULL REFERENCES node_pools(id) ON DELETE CASCADE,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','suspended','released')),
  max_workloads INTEGER NOT NULL DEFAULT 10 CHECK (max_workloads >= 0),
  max_replicas INTEGER NOT NULL DEFAULT 20 CHECK (max_replicas >= 0),
  max_cpu_milli INTEGER NOT NULL DEFAULT 4000 CHECK (max_cpu_milli >= 0),
  max_memory_bytes BIGINT NOT NULL DEFAULT 4294967296 CHECK (max_memory_bytes >= 0),
  max_storage_bytes BIGINT NOT NULL DEFAULT 53687091200 CHECK (max_storage_bytes >= 0),
  used_workloads INTEGER NOT NULL DEFAULT 0 CHECK (used_workloads >= 0),
  used_replicas INTEGER NOT NULL DEFAULT 0 CHECK (used_replicas >= 0),
  used_cpu_milli INTEGER NOT NULL DEFAULT 0 CHECK (used_cpu_milli >= 0),
  used_memory_bytes BIGINT NOT NULL DEFAULT 0 CHECK (used_memory_bytes >= 0),
  used_storage_bytes BIGINT NOT NULL DEFAULT 0 CHECK (used_storage_bytes >= 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_pool_allocations_org_pool UNIQUE (organization_id, node_pool_id)
);

ALTER TABLE hosts ADD COLUMN IF NOT EXISTS node_pool_id TEXT REFERENCES node_pools(id) ON DELETE SET NULL;
ALTER TABLE hosts ADD COLUMN IF NOT EXISTS shared_readiness_snapshot JSONB;
ALTER TABLE hosts ADD COLUMN IF NOT EXISTS shared_readiness_checked_at TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS idx_hosts_node_pool_id ON hosts (node_pool_id) WHERE node_pool_id IS NOT NULL;

INSERT INTO clusters (id, name, slug, wireguard_cidr)
VALUES ('cluster_default', 'Default Cluster', 'default', '10.200.0.0/16')
ON CONFLICT (id) DO NOTHING;

INSERT INTO node_pools (id, cluster_id, name, slug, isolation_policy, dedicated_organization_id, allow_custom_compose, status)
VALUES ('pool_default', 'cluster_default', 'Default Dedicated Pool', 'default', 'dedicated', NULL, FALSE, 'active')
ON CONFLICT (id) DO NOTHING;

UPDATE hosts SET node_pool_id = 'pool_default' WHERE node_pool_id IS NULL;
