-- What the last reading of an application's container said about its settings (issue #172): false when the container was
-- built by an earlier release of the container builder, true when it was built by this one or a later one, NULL when no
-- reading has said so (an application never read since this release, a container that is not there, an executor of an
-- earlier release). Only a Reinstall replaces such a container, so the page of the application says so while the value is
-- false. Additive: the column is NULL on every existing row, which is "not known" and is never shown as older, and the
-- previous release, after an automatic rollback, writes health without naming the column and leaves the value as it was.
-- Safe to run again.
ALTER TABLE app_stack_components ADD COLUMN IF NOT EXISTS body_current BOOLEAN;
