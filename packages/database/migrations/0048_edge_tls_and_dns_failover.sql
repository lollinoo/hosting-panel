-- Edge TLS fleet convergence, centralized ACME broker, and multi-A DNS failover (FEAT-68).
-- Additive and idempotent: compatible with both PGlite and PostgreSQL 18.

CREATE TABLE IF NOT EXISTS edge_tls_publish_state (
  host_id TEXT PRIMARY KEY REFERENCES hosts(id) ON DELETE CASCADE,
  desired_generation INTEGER NOT NULL DEFAULT 0 CHECK (desired_generation >= 0),
  confirmed_generation INTEGER NOT NULL DEFAULT 0 CHECK (confirmed_generation >= 0),
  last_error TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS acme_challenges (
  token TEXT PRIMARY KEY,
  domain TEXT NOT NULL,
  key_authorization TEXT NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_acme_challenges_expires_at ON acme_challenges (expires_at);

CREATE TABLE IF NOT EXISTS acme_accounts (
  id TEXT PRIMARY KEY,
  directory_url TEXT NOT NULL UNIQUE,
  account_url TEXT NOT NULL,
  contact_email TEXT,
  key_ciphertext_base64 TEXT NOT NULL,
  key_iv_base64 TEXT NOT NULL,
  key_auth_tag_base64 TEXT NOT NULL,
  key_version INTEGER NOT NULL DEFAULT 1,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE tls_certificates ADD COLUMN IF NOT EXISTS source TEXT NOT NULL DEFAULT 'manual' CHECK (source IN ('manual','acme'));
ALTER TABLE tls_certificates ADD COLUMN IF NOT EXISTS auto_renew BOOLEAN NOT NULL DEFAULT FALSE;

CREATE TABLE IF NOT EXISTS dns_failover_records (
  id TEXT PRIMARY KEY,
  cluster_id TEXT NOT NULL REFERENCES clusters(id) ON DELETE CASCADE,
  organization_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  hostname TEXT NOT NULL,
  mode TEXT NOT NULL DEFAULT 'managed-multi-a' CHECK (mode IN ('managed-multi-a','static-single-a')),
  ttl_seconds INTEGER NOT NULL DEFAULT 30 CHECK (ttl_seconds >= 10 AND ttl_seconds <= 3600),
  target_edge_host_ids JSONB NOT NULL DEFAULT '[]'::jsonb,
  active_ips JSONB NOT NULL DEFAULT '[]'::jsonb,
  provider_record_ids JSONB NOT NULL DEFAULT '{}'::jsonb,
  health_status TEXT NOT NULL DEFAULT 'unknown' CHECK (health_status IN ('healthy','degraded','down','unknown')),
  last_synced_at TIMESTAMPTZ,
  last_error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_dns_failover_records_cluster_hostname UNIQUE (cluster_id, hostname)
);

CREATE INDEX IF NOT EXISTS idx_dns_failover_records_org ON dns_failover_records (organization_id);

INSERT INTO edge_tls_publish_state (host_id, desired_generation, confirmed_generation, updated_at)
SELECT
  h.id,
  COALESCE((SELECT desired_generation::integer FROM tls_publish_state WHERE id = 'default'), 0),
  COALESCE((SELECT confirmed_generation::integer FROM tls_publish_state WHERE id = 'default'), 0),
  NOW()
FROM hosts h
WHERE h.node_roles @> '["edge"]'::jsonb
ON CONFLICT (host_id) DO NOTHING;
