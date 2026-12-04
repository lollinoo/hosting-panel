-- The backup destinations a server administrator chose for one application (ADR-0038 K14, issue #62). Additive: one new
-- table and a wider check on the skip of a night, so the previous release keeps running after an automatic rollback: it
-- never names the table and never writes the new skip. What it cannot do is honour a choice (it saves every application
-- to the destinations of the default policy), and it cannot delete a destination an application chose: the foreign key
-- refuses, so the destination stays. Safe to run again.

-- No row for an application = it uses the destinations of the default policy, as every application did before. One or two
-- rows = those destinations only, priority 1 first. A destination is archived or switched off, never deleted, while a row
-- names it (ON DELETE RESTRICT, like the policies): the row stays, the application then has no usable destination, and
-- the administrator is told. The rows go with the application.
CREATE TABLE IF NOT EXISTS app_stack_backup_targets (
  stack_id TEXT NOT NULL REFERENCES app_stacks(id) ON DELETE CASCADE,
  target_id TEXT NOT NULL REFERENCES backup_targets(id) ON DELETE RESTRICT,
  priority INTEGER NOT NULL CHECK (priority BETWEEN 1 AND 2),
  PRIMARY KEY (stack_id, target_id),
  CONSTRAINT uq_app_stack_backup_targets_priority UNIQUE (stack_id, priority)
);
CREATE INDEX IF NOT EXISTS idx_app_stack_backup_targets_target ON app_stack_backup_targets (target_id);

-- A night an application was not saved because none of its destinations could be used. The constraint made by 0037 for the
-- column has the name Postgres gives it.
ALTER TABLE app_stack_backup_schedules DROP CONSTRAINT IF EXISTS app_stack_backup_schedules_last_skip_check;
ALTER TABLE app_stack_backup_schedules ADD CONSTRAINT app_stack_backup_schedules_last_skip_check
  CHECK (last_skip IN ('operation_in_progress','degraded','failed','unknown','no_data','no_space','not_ready','queue_failed','no_destination'));
