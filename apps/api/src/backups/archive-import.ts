import { createHash } from "node:crypto";
import type { ArchiveSettings } from "@hosting-panel/contracts";
import {
  appendAuditEvent, enqueueAppStackBackupTransactional, sql, type DatabaseExecutor, type HostingPanelDatabase,
} from "@hosting-panel/database";
import { cloudError } from "./cloud-oauth.js";
import { SiteBackupsService, type SiteBackupActor } from "./site-backups.service.js";
import { assertHeavyActionAllowed } from "./site-restore.service.js";

type Input = Extract<ArchiveSettings, { action: "upload" | "import" }>;

export async function archiveSource(db: DatabaseExecutor, input: Input, actor: SiteBackupActor) {
  const { organizationId, resourceId, targetId, filename } = input;
  const stack = filename.endsWith(".tar");
  const source = stack
    ? sql`SELECT c.id, c.snapshot_id, c.archive_key_version, b.had_open_address,
        b.incomplete_data, b.revision_id, b.volume_keys FROM app_stack_backup_copies c
        JOIN app_stack_backups b ON b.id=c.backup_id
        JOIN app_stacks s ON s.id=b.stack_id AND s.applied_revision_id=b.revision_id
        JOIN backup_archive_templates a ON a.template_id=s.template_id
        WHERE b.stack_id=${resourceId} AND s.deleted_at IS NULL AND s.organization_id=${organizationId}
          AND b.organization_id=s.organization_id AND NOT b.incomplete_data`
    : sql`SELECT c.id, c.snapshot_id, c.archive_key_version, b.site_url, s.status FROM site_backup_copies c
        JOIN site_backups b ON b.id=c.backup_id JOIN sites s ON s.id=b.site_id
        WHERE s.id=${resourceId} AND s.organization_id=${organizationId}
          AND s.status NOT IN ('deploying','maintenance','deleted','deleting')`;
  const result = await db.execute(sql`${source}
    AND c.target_id=${targetId} AND c.status='succeeded' AND b.status IN ('succeeded','partial')
    AND c.archive_key_version IS NOT NULL AND c.snapshot_id IS NOT NULL
    AND 'v' || c.archive_key_version || '-' || encode(sha256(convert_to(c.id,'UTF8')), 'hex') = ${filename.slice(0,-4)}`);
  const row = result.rows[0];
  if (!row || typeof row.snapshot_id !== "string") throw cloudError();
  const uploadId = createHash("sha256").update(JSON.stringify([
    organizationId, resourceId, targetId, filename, actor.auth.user.id, actor.auth.claims.jti, row.snapshot_id,
  ])).digest("hex");
  return { stack, uploadId, digest: row.snapshot_id, source: row };
}

// Enqueue locks the stack. Compare that locked snapshot before assigning source metadata.
export function stackImportMetadata(source: Record<string, unknown>, backup: { revisionId: string | null; volumeKeys: string[] }) {
  if (!backup.revisionId || source.revision_id !== backup.revisionId ||
    JSON.stringify(source.volume_keys) !== JSON.stringify(backup.volumeKeys) || source.incomplete_data !== false) {
    throw cloudError();
  }
  return { hadOpenAddress: source.had_open_address, incompleteData: source.incomplete_data };
}

// Confirmation creates a managed backup. Applying it still goes through the normal restore and safety-copy workflow.
export async function queueArchiveImport(tx: DatabaseExecutor, input: Input, actor: SiteBackupActor) {
  const { stack, uploadId, digest, source } = await archiveSource(tx, input, actor);
  const proof = await tx.execute(sql`DELETE FROM backup_archive_uploads
    WHERE upload_id=${uploadId} AND expires_at>now() RETURNING upload_id`);
  if (!proof.rows.length) throw cloudError();
  const { organizationId, resourceId } = input;
  const actorId = actor.auth.user.id;
  const options = { requestedByUserId: actorId, idempotencyKey: "import-" + uploadId };
  let operationId: string;
  let backupId: string;
  if (stack) {
    const written = await enqueueAppStackBackupTransactional(tx as HostingPanelDatabase, {
      organizationId, stackId: resourceId, ...options, kind: "stack.backup", sourceBackupId: null,
      limited: true, requestHash: uploadId,
    });
    if (written.idempotentReplay) throw cloudError();
    operationId = written.operation.id;
    backupId = written.backup.id;
    const metadata = stackImportMetadata(source, written.backup);
    await tx.execute(sql`UPDATE app_stack_backups SET had_open_address=${metadata.hadOpenAddress},
      incomplete_data=${metadata.incompleteData} WHERE id=${backupId}`);
  } else {
    const written = await SiteBackupsService.enqueueBackupTx(tx,
      { id: resourceId, organizationId, status: String(source.status) }, { kind: "manual", ...options });
    if (written.idempotentReplay) throw cloudError();
    operationId = written.operationId;
    backupId = written.backupId;
    await assertHeavyActionAllowed(tx, resourceId, actor, { id: operationId, submittedAt: written.submittedAt });
    await tx.execute(sql`UPDATE site_backups SET site_url=${source.site_url} WHERE id=${backupId}`);
  }
  const copies = stack ? sql`app_stack_backup_copies` : sql`site_backup_copies`;
  const rows = await tx.execute(sql`UPDATE ${copies} c SET archive_import=${JSON.stringify({ uploadId, digest })}::jsonb
    WHERE c.backup_id=${backupId} AND NOT EXISTS (
      SELECT 1 FROM backup_archive_recipients r WHERE r.target_id=c.target_id)
    AND (SELECT count(*) FROM ${copies} WHERE backup_id=${backupId})=1 RETURNING id`);
  if (rows.rows.length !== 1) throw cloudError();
  await appendAuditEvent(tx as HostingPanelDatabase, { actorId, organizationId, action: "backup.archive.import",
    targetType: stack ? "app_stack" : "site", targetId: resourceId, details: { backupId, operationId } });
  return { data: { operationId } };
}
