-- A backup every night of an application whose owner switched it on (ADR-0038 K12, issue #59). Additive: one new table
-- and a wider check on the kind of a backup, so the previous release keeps running after an automatic rollback: it never
-- names the table and never writes the new kind. What it cannot do is read a `scheduled` backup (it would refuse the
-- kind and count it as a safety copy), so hp-update refuses to go back to it while one exists. Safe to run again.

-- The switch of an application. No row = off. enabled_at is the moment the switch last went from off to on: a backup that
-- started before it is not a night of this switch, so it raises no alert. last_run_on is the night (the UTC day of the
-- sites' run) the application was last dealt with, saved or skipped, and last_skip the reason when it was skipped; a
-- night that queued a backup clears it. updated_by is whoever last changed the switch (the user may go, the row stays).
CREATE TABLE IF NOT EXISTS app_stack_backup_schedules (
  stack_id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL,
  enabled BOOLEAN NOT NULL DEFAULT FALSE,
  enabled_at TIMESTAMPTZ,
  last_run_on DATE,
  last_skip TEXT CHECK (last_skip IN ('operation_in_progress','degraded','failed','unknown','no_data','no_space','not_ready','queue_failed')),
  updated_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT fk_app_stack_backup_schedules_stack_org FOREIGN KEY (stack_id, organization_id)
    REFERENCES app_stacks(id, organization_id) ON UPDATE NO ACTION ON DELETE CASCADE,
  CONSTRAINT ck_app_stack_backup_schedules_skip CHECK (last_skip IS NULL OR last_run_on IS NOT NULL)
);

-- The kind of a backup the nightly phase makes. The constraint made by 0027 for the column has the name Postgres gives it.
ALTER TABLE app_stack_backups DROP CONSTRAINT IF EXISTS app_stack_backups_kind_check;
ALTER TABLE app_stack_backups ADD CONSTRAINT app_stack_backups_kind_check CHECK (kind IN ('manual','pre_restore','scheduled'));
