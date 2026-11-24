-- A private value the platform generated (issue #50) is marked, so that it does not use up the ten values an application's
-- owner may save in an hour: only the values the customer sets count in that limit. Additive: the column is false on every
-- existing row, so a row written before this migration (a generated one included) stays counted for at most the hour the
-- limit looks at. The immutability trigger of 0025 is not in the way (no row is updated). The previous release, after an
-- automatic rollback, inserts rows that do not name the column, and the default stores them as ordinary values. Safe to
-- run again.
ALTER TABLE app_stack_secrets ADD COLUMN IF NOT EXISTS generated BOOLEAN NOT NULL DEFAULT false;
