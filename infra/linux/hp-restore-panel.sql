-- infra/linux/hp-restore-panel.sql (NEW). Runs after `hp-accounts setup`, inside psql --single-transaction. Idempotent.
-- Copies of the panel backup being restored: resolved while the operation is still open (the generic close below
-- ignores them). One copy row with a recorded snapshot = that copy is the backup we restored from. A copy without a
-- snapshot id cannot be 'succeeded' (ck_panel_backup_copies_snapshot), and two copies cannot be told apart: 'unknown'.
UPDATE panel_backup_copies c
   SET status = CASE WHEN c.snapshot_id IS NOT NULL
                      AND (SELECT count(*) FROM panel_backup_copies x WHERE x.operation_id = c.operation_id) = 1
                     THEN 'succeeded' ELSE 'unknown' END,
       finished_at = COALESCE(c.finished_at, now())
 WHERE c.status = 'running'
   AND c.operation_id IN (SELECT id FROM operations WHERE kind = 'panel.backups.create'
                             AND status IN ('queued', 'processing', 'accepted', 'reconciling', 'unknown'));
UPDATE operation_steps SET status = 'succeeded', completed_at = COALESCE(completed_at, now())
 WHERE status IN ('pending', 'running', 'unknown')
   AND operation_id IN (SELECT id FROM operations WHERE kind = 'panel.backups.create'
                           AND status IN ('queued', 'processing', 'accepted', 'reconciling', 'unknown'));
UPDATE backup_settings
   SET last_panel_backup_at = o.started_at, last_panel_backup_status = 'succeeded', last_panel_backup_problem = NULL
  FROM operations o
 WHERE o.kind = 'panel.backups.create' AND o.status IN ('queued', 'processing', 'accepted', 'reconciling', 'unknown')
   AND o.started_at IS NOT NULL;
UPDATE operations SET status = 'succeeded', lease_expires_at = NULL, completed_at = now(), updated_at = now()
 WHERE kind = 'panel.backups.create' AND status IN ('queued', 'processing', 'accepted', 'reconciling', 'unknown');
UPDATE operation_steps SET status = CASE WHEN status = 'pending' THEN 'cancelled' ELSE 'failed' END,
       message = COALESCE(message, 'Not finished when the panel copy was made'), completed_at = COALESCE(completed_at, now())
 WHERE status IN ('pending', 'running', 'unknown')
   AND operation_id IN (SELECT id FROM operations WHERE status IN ('queued', 'processing', 'accepted', 'reconciling', 'unknown'));
UPDATE operations SET status = 'failed', error_code = 'OPERATION_INTERRUPTED',
       error_message = 'Not finished when the panel copy was made', lease_expires_at = NULL, completed_at = now(), updated_at = now()
 WHERE status IN ('queued', 'processing', 'accepted', 'reconciling', 'unknown');
UPDATE panel_backup_copies SET status = 'failed', problem = 'interrupted', finished_at = COALESCE(finished_at, now())
 WHERE status = 'running';
UPDATE outbox_events SET status = 'failed', locked_at = NULL, last_error = 'Not finished when the panel copy was made'
 WHERE status IN ('pending', 'processing');
UPDATE quota_reservations SET status = 'released' WHERE status = 'pending';
-- Close interrupted copies first, then mirror settleSiteBackupAggregate for open backups.
UPDATE site_backup_copies SET status = 'failed', problem = 'interrupted', finished_at = COALESCE(finished_at, now())
 WHERE status = 'running';
WITH agg AS (
  SELECT b.id,
         bool_and(c.status = 'succeeded' OR NOT c.required) AS all_required,
         (array_agg(c.snapshot_id ORDER BY c.priority) FILTER (WHERE c.status = 'succeeded'))[1] AS snapshot_id,
         (array_agg(c.size_bytes ORDER BY c.priority) FILTER (WHERE c.status = 'succeeded'))[1] AS size_bytes,
         (array_agg(c.problem ORDER BY c.priority)
            FILTER (WHERE c.required AND c.status <> 'succeeded' AND c.problem IS NOT NULL))[1] AS problem
    FROM site_backups b LEFT JOIN site_backup_copies c ON c.backup_id = b.id
   WHERE b.status = 'running'
   GROUP BY b.id)
UPDATE site_backups b
   SET status = CASE WHEN agg.snapshot_id IS NULL THEN 'failed' WHEN agg.all_required THEN 'succeeded' ELSE 'partial' END,
       snapshot_id = agg.snapshot_id, size_bytes = agg.size_bytes,
       problem = CASE WHEN agg.snapshot_id IS NULL THEN COALESCE(agg.problem, 'interrupted') ELSE agg.problem END,
       finished_at = COALESCE(b.finished_at, now())
  FROM agg
 WHERE b.id = agg.id;
UPDATE site_backups SET restore_status = 'failed', restore_problem = 'interrupted', restored_at = COALESCE(restored_at, now())
 WHERE restore_status = 'running';
UPDATE site_backups SET archive_operation_id = NULL, archive_target_id = NULL, archive_status = NULL, archive_problem = NULL, archive_ready_until = NULL
 WHERE archive_status IS NOT NULL;
UPDATE backup_settings SET nightly_run_started_at = NULL WHERE nightly_run_started_at IS NOT NULL;
UPDATE backup_policies SET nightly_run_started_at = NULL WHERE nightly_run_started_at IS NOT NULL;
-- Recheck ownership, destination and TLS on the restored installation before using any dedicated domain.
UPDATE customer_branding_domains SET status = 'pending', checked_at = NULL, expires_at = NULL, problem = NULL;
-- Manual certificates: the files do not exist on the new host. An interrupted apply is failed (active stays active);
-- generation 0 makes the API/executor re-materialise every active version at start.
UPDATE tls_certificate_versions SET status = 'failed', last_error_code = 'interrupted' WHERE status = 'applying';
UPDATE tls_publish_state SET confirmed_generation = 0 WHERE confirmed_generation <> 0;
-- No stale "healthy" for a folder that may not be mounted on the new host (the target stays enabled).
UPDATE backup_targets SET last_test_at = NULL, last_test_outcome = NULL, last_test_problem = NULL,
       last_test_available_bytes = NULL, last_test_total_bytes = NULL
 WHERE kind = 'local';
UPDATE sites SET status = 'degraded', updated_at = now() WHERE status IN ('deploying', 'maintenance');
-- Application stacks: the new host has no containers, volumes or routes. Revisions, secrets and deleted stacks stay.
-- An upgrade or rollback in flight already wrote the new desired revision: it is only marked here (PANEL_RESTORED), and
-- the API takes it back to the revision it replaced when it starts, with the code it uses for a request that changed nothing.
UPDATE app_stack_deployments d SET status = 'failed', ended_at = COALESCE(d.ended_at, now()),
       problem = CASE WHEN d.replaced_revision_id IS NOT NULL
                       AND EXISTS (SELECT 1 FROM operations o WHERE o.id = d.operation_id AND o.kind IN ('stack.upgrade','stack.rollback'))
                       AND EXISTS (SELECT 1 FROM app_stacks s WHERE s.id = d.stack_id AND s.desired_revision_id = d.revision_id)
                      THEN 'PANEL_RESTORED' ELSE 'OPERATION_INTERRUPTED' END
 WHERE d.status IN ('queued','running','unknown');
-- The start of a part's trouble (issue #361) dates from the old host: the grace of the down alert starts again here.
UPDATE app_stack_components SET health = 'missing', health_observed_at = NULL, unhealthy_since = NULL, updated_at = now()
 WHERE health <> 'missing' OR unhealthy_since IS NOT NULL;
UPDATE app_stack_volumes SET status = 'missing', updated_at = now() WHERE status IN ('pending','present','retained');
-- Links between a database and an application (ADR-0039): nothing is attached on the new host, so none is active.
-- A link the customer disconnected stays as it is: the first pass of the panel confirms it gone.
UPDATE app_stack_links SET state = 'pending', updated_at = now() WHERE state = 'active';
-- An address being removed (issue #112) holds its name only while a route file may serve it: none is published here.
DELETE FROM app_stack_domains WHERE removal_requested_at IS NOT NULL;
UPDATE app_stack_domains SET status = 'pending', cert_status = 'none', cert_expires_at = NULL, dns_next_check_at = now(),
       updated_at = now() WHERE status <> 'pending' OR cert_status <> 'none';
UPDATE app_stacks SET status = 'delete_failed', applied_routes_hash = NULL, applied_addresses_hash = NULL, updated_at = now()
 WHERE status = 'deleting';
UPDATE app_stacks SET status = 'failed', applied_routes_hash = NULL, applied_addresses_hash = NULL, updated_at = now()
 WHERE deleted_at IS NULL AND status NOT IN ('draft','failed','delete_failed','deleting');
-- Backups of applications (ADR-0038): a copy still open did not finish. Its backup then follows its copies by the
-- rule of settleAppStackBackupAggregate: a copy that succeeded stays good, its snapshot is on the destination.
UPDATE app_stack_backup_copies SET status = 'failed', snapshot_id = NULL, size_bytes = NULL, problem = 'interrupted',
       finished_at = COALESCE(finished_at, now())
 WHERE status = 'running';
WITH agg AS (
  SELECT b.id,
         COALESCE(bool_or(c.status = 'succeeded'), FALSE) AS any_good,
         COALESCE(bool_and(c.status = 'succeeded' OR NOT c.required), FALSE) AS all_good,
         (array_agg(c.size_bytes ORDER BY c.priority) FILTER (WHERE c.status = 'succeeded'))[1] AS size_bytes,
         (array_agg(c.problem ORDER BY c.priority)
            FILTER (WHERE c.required AND c.status <> 'succeeded' AND c.problem IS NOT NULL))[1] AS problem
    FROM app_stack_backups b LEFT JOIN app_stack_backup_copies c ON c.backup_id = b.id
   WHERE b.status = 'running'
   GROUP BY b.id)
UPDATE app_stack_backups b
   SET status = CASE WHEN agg.any_good AND agg.all_good THEN 'succeeded' WHEN agg.any_good THEN 'partial' ELSE 'failed' END,
       size_bytes = agg.size_bytes,
       problem = CASE WHEN agg.any_good AND agg.all_good THEN NULL ELSE COALESCE(agg.problem, 'interrupted') END,
       finished_at = COALESCE(b.finished_at, now())
  FROM agg
 WHERE b.id = agg.id;
-- A restore left open may have begun writing once its safety backup was good: that backup keeps the data to go back to.
UPDATE app_stack_backups s SET left_incomplete = (s.status IN ('succeeded','partial') OR s.incomplete_data)
  FROM app_stack_backups src
 WHERE src.restore_status = 'running' AND src.restore_operation_id = s.operation_id AND s.kind = 'pre_restore';
UPDATE app_stack_backups SET restore_status = 'failed', restore_problem = 'interrupted', restored_at = COALESCE(restored_at, now())
 WHERE restore_status = 'running';
-- The archive being prepared for a download (issue #376) lived on the executor of the old host, as for a site backup above:
-- its operation was closed here, so a mark left behind would read "being prepared" for good.
UPDATE app_stack_backups SET archive_operation_id = NULL, archive_target_id = NULL, archive_status = NULL, archive_problem = NULL,
       archive_ready_until = NULL
 WHERE archive_status IS NOT NULL;
-- Notifications (ADR-0040): the alerts a channel was told belong to the host the copy was made on. Forgetting them
-- makes the first passes tell what is open here as new, and tell no alert of the old host as closed. A message that
-- was still waiting when the copy was made is old news: it is not sent. The channels and their secrets stay.
DELETE FROM notification_channel_alerts;
UPDATE notification_deliveries SET status = 'failed', problem = 'expired', next_attempt_at = NULL,
       finished_at = COALESCE(finished_at, now())
 WHERE status = 'pending';
DELETE FROM user_sessions;
