-- Per-host WireGuard upstream port allocations for cross-node edge routing (FEAT-76 / M2-A).
-- Additive and idempotent: compatible with both PGlite and PostgreSQL 18.

CREATE TABLE IF NOT EXISTS host_upstream_ports (
  id TEXT PRIMARY KEY NOT NULL,
  host_id TEXT NOT NULL REFERENCES hosts(id) ON DELETE CASCADE,
  workload_kind TEXT NOT NULL CHECK (workload_kind IN ('site', 'app_stack')),
  workload_id TEXT NOT NULL,
  component_key TEXT NOT NULL DEFAULT 'main',
  internal_port INTEGER NOT NULL DEFAULT 80 CHECK (internal_port BETWEEN 1 AND 65535),
  published_port INTEGER NOT NULL CHECK (published_port BETWEEN 18000 AND 27999),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT uq_host_upstream_ports_host_port UNIQUE (host_id, published_port),
  CONSTRAINT uq_host_upstream_ports_workload UNIQUE (host_id, workload_kind, workload_id, component_key, internal_port)
);

CREATE INDEX IF NOT EXISTS idx_host_upstream_ports_workload ON host_upstream_ports (workload_kind, workload_id);
CREATE INDEX IF NOT EXISTS idx_host_upstream_ports_host ON host_upstream_ports (host_id);
