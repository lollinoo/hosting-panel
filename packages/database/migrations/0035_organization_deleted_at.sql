-- An administrator removes a customer (issue #14): the organization row stays as a tombstone, so that the audit rows that
-- name it (a foreign key that sets the column to null when the row goes) keep their organization and stay readable. The
-- column is NULL on every existing organization, which stays live. Additive: no row is updated and no constraint changes.
-- The previous release, after an automatic rollback, never names the column; a customer removed by this release would
-- show again there, with its memberships already gone. Safe to run again.
ALTER TABLE organizations ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ;
