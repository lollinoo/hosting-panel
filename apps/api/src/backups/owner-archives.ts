import { createHash } from "node:crypto";
import { OwnerArchiveSchema } from "@hosting-panel/contracts";
import { sql, type DatabaseExecutor } from "@hosting-panel/database";
import { resolveDispatchTarget } from "./cloud-connections.js";

// Only new backup jobs can select an exclusive destination. A safety copy must be panel-readable.
export async function resolveCopy(db: DatabaseExecutor, key: Buffer, targetId: string, copyId: string,
  organizationId: string, stack: boolean) {
  const target = await resolveDispatchTarget(db, key, targetId, organizationId);
  if (!target) return null;
  if (!("kind" in target) || target.kind !== "cloud") return { target, ownerArchive: undefined };
  const keys = await db.execute(sql`SELECT version FROM backup_archive_recipients
    WHERE target_id=${targetId} ORDER BY version DESC LIMIT 1`);
  if (!keys.rows.length) return { target, ownerArchive: undefined };
  const current = keys.rows[0]!;
  const version = current.version;
  const bound = await db.execute(stack
    ? sql`UPDATE app_stack_backup_copies c SET archive_key_version=coalesce(c.archive_key_version,${version})
        FROM app_stack_backups b JOIN app_stacks s ON b.stack_id=s.id AND b.organization_id=s.organization_id
          JOIN backup_archive_templates a ON a.template_id=s.template_id
        WHERE c.id=${copyId} AND c.backup_id=b.id AND b.kind IN ('manual','scheduled') AND b.organization_id=${organizationId}
          AND c.target_id=${targetId} AND c.status='running' RETURNING c.archive_key_version`
    : sql`UPDATE site_backup_copies c SET archive_key_version=coalesce(c.archive_key_version,${version})
        FROM site_backups b JOIN sites s ON b.site_id=s.id
        WHERE c.id=${copyId} AND c.backup_id=b.id AND b.kind IN ('manual','nightly') AND s.organization_id=${organizationId}
          AND c.target_id=${targetId} AND c.status='running' RETURNING c.archive_key_version`);
  const pinned = bound.rows[0]?.archive_key_version;
  if (!pinned) return null;
  const verified = await db.execute(sql`SELECT recipient FROM backup_archive_recipients
    WHERE target_id=${targetId} AND version=${pinned}`);
  const objectId = createHash("sha256").update(copyId).digest("hex");
  return { target, ownerArchive: OwnerArchiveSchema.parse({ version: pinned, recipient: verified.rows[0]?.recipient, objectId }) };
}

export function archiveObject(copyId: string, version: number) {
  return "v" + version + "-" + createHash("sha256").update(copyId).digest("hex");
}
