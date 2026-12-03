-- The size of the writable layer of the container of a component, as the Engine last measured it (issue #47), and when:
-- NULL while no measure was taken or when the Engine could not say. An administrator is told of a layer that grows
-- large; the customer never reads these columns. Additive: both columns are NULL on every existing row, and the
-- previous release, after an automatic rollback, inserts and updates rows that do not name them. Safe to run again.
ALTER TABLE app_stack_components ADD COLUMN IF NOT EXISTS writable_bytes BIGINT CHECK (writable_bytes IS NULL OR writable_bytes >= 0);
ALTER TABLE app_stack_components ADD COLUMN IF NOT EXISTS writable_observed_at TIMESTAMPTZ;
