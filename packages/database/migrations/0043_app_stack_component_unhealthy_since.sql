-- Since when a component of an application is in trouble (issue #361): the start of the trouble the application's down
-- alert counts the grace from, kept across a part that flaps between healthy and not healthy, so the alert is not
-- postponed by every change of health. NULL while the component has not been in trouble, or was not lately: the alert
-- then dates the trouble from `updated_at`, the last change of health, as before. Additive: the column is NULL on every
-- existing row, and the previous release, after an automatic rollback, inserts and updates rows that do not name it.
-- Safe to run again.
ALTER TABLE app_stack_components ADD COLUMN IF NOT EXISTS unhealthy_since TIMESTAMPTZ;
