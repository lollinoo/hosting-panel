-- Cluster lifecycle parameters, WireGuard port/MTU/default pool, host NAT profiles, and cross-cluster pool cleanup (FEAT-72).
-- Additive and idempotent: compatible with both PGlite and PostgreSQL 18.

ALTER TABLE clusters ADD COLUMN IF NOT EXISTS description TEXT;
ALTER TABLE clusters ADD COLUMN IF NOT EXISTS region TEXT;
ALTER TABLE clusters ADD COLUMN IF NOT EXISTS wireguard_listen_port INTEGER NOT NULL DEFAULT 51820 CHECK (wireguard_listen_port BETWEEN 1024 AND 65535);
ALTER TABLE clusters ADD COLUMN IF NOT EXISTS wireguard_mtu INTEGER NOT NULL DEFAULT 1420 CHECK (wireguard_mtu BETWEEN 1280 AND 1500);
ALTER TABLE clusters ADD COLUMN IF NOT EXISTS default_node_pool_id TEXT REFERENCES node_pools(id) ON DELETE SET NULL;

ALTER TABLE hosts ADD COLUMN IF NOT EXISTS network_exposure TEXT NOT NULL DEFAULT 'public-direct' CHECK (network_exposure IN ('public-direct','nat-outbound','nat-port-forwarded'));
ALTER TABLE hosts ADD COLUMN IF NOT EXISTS private_ipv4 TEXT;
ALTER TABLE hosts ADD COLUMN IF NOT EXISTS public_ipv4 TEXT;
ALTER TABLE hosts ADD COLUMN IF NOT EXISTS wireguard_endpoint TEXT;

-- Idempotent NAT exposure backfill for pre-existing hosts not yet classified.
UPDATE hosts
SET
  network_exposure = 'nat-outbound',
  private_ipv4 = ipv4_address,
  public_ipv4 = NULL
WHERE private_ipv4 IS NULL
  AND public_ipv4 IS NULL
  AND ipv4_address ~ '^(10\.|172\.(1[6-9]|2[0-9]|3[01])\.|192\.168\.|100\.(6[4-9]|[7-9][0-9]|1[01][0-9]|12[0-7])\.|127\.|169\.254\.|0\.|22[4-9]\.|23[0-9]\.|24[0-9]\.|25[0-5]\.)';

UPDATE hosts
SET
  network_exposure = 'public-direct',
  public_ipv4 = ipv4_address
WHERE private_ipv4 IS NULL
  AND public_ipv4 IS NULL;

-- Idempotent default cluster and fault domain backfill when cluster_default / fd_default exist.
UPDATE hosts
SET cluster_id = 'cluster_default', updated_at = NOW()
WHERE cluster_id IS NULL
  AND EXISTS (SELECT 1 FROM clusters WHERE id = 'cluster_default');

UPDATE hosts
SET fault_domain_id = 'fd_default', updated_at = NOW()
WHERE fault_domain_id IS NULL
  AND cluster_id = 'cluster_default'
  AND EXISTS (SELECT 1 FROM fault_domains WHERE id = 'fd_default' AND cluster_id = 'cluster_default');

-- Clear any cross-cluster node_pool_id mismatch left over from previous enrollments.
UPDATE hosts h
SET node_pool_id = NULL, updated_at = NOW()
FROM node_pools p
WHERE h.node_pool_id = p.id
  AND h.cluster_id IS NOT NULL
  AND h.cluster_id <> p.cluster_id;
