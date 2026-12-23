import { ApprovedStackPlanSchema, DEFAULT_BACKUP_RETENTION_DAYS, appStackPlanSecretRefs } from "@hosting-panel/contracts";
import { verifyAppStackPlanHash } from "@hosting-panel/hosting-domain";
import { and, desc, eq, exists, inArray, isNotNull, isNull, or, sql } from "drizzle-orm";
import { getPolicy } from "./backup-targets-repository.js";
import type { DatabaseExecutor } from "./client.js";
import { ACTIVE_OPERATION_LOCK_STATUSES } from "./operations-repository.js";
import {
  backupTargets,
  appStackBackupCopies,
  appStackBackups,
  appStackRecoverySources,
  appStackRevisions,
  appStackSecrets,
  appStackVolumes,
  appStacks,
  operations,
} from "./schema.js";

/** Only data retained for this organisation, with a readable snapshot and the original applied revision. */
export async function deletedAppStackBackups(
  db: DatabaseExecutor,
  organizationId: string,
  options: { backupId?: string; stackId?: string; now?: Date } = {},
) {
  const days = (await getPolicy(db, "default_site")).retentionDays ?? DEFAULT_BACKUP_RETENTION_DAYS;
  const now = (options.now ?? new Date()).toISOString();
  const rows = await db
    .select({ backup: appStackBackups, name: appStacks.name, revision: appStackRevisions, hostAllocationId: appStacks.hostAllocationId })
    .from(appStackBackups)
    .innerJoin(appStacks, eq(appStacks.id, appStackBackups.stackId))
    .innerJoin(appStackRevisions, and(eq(appStackRevisions.id, appStackBackups.revisionId), eq(appStackRevisions.stackId, appStacks.id)))
    .where(and(
      eq(appStackBackups.organizationId, organizationId),
      eq(appStacks.organizationId, organizationId),
      eq(appStackRevisions.organizationId, organizationId),
      isNotNull(appStacks.deletedAt),
      options.backupId ? eq(appStackBackups.id, options.backupId) : undefined,
      options.stackId ? eq(appStacks.id, options.stackId) : undefined,
      inArray(appStackBackups.status, ["succeeded", "partial"]),
      exists(db.select({ one: sql`1` }).from(appStackBackupCopies)
        .innerJoin(backupTargets, eq(backupTargets.id, appStackBackupCopies.targetId)).where(and(
        sql`${appStackBackups.startedAt} >= ${now}::timestamptz - coalesce(${backupTargets.retentionDays}, ${days}) * interval '24 hours'`,
        eq(appStackBackupCopies.backupId, appStackBackups.id),
        isNull(appStackBackupCopies.archiveKeyVersion), eq(appStackBackupCopies.status, "succeeded"),
        isNotNull(appStackBackupCopies.snapshotId),
        or(isNull(appStackBackupCopies.backupKeyOrganizationId), eq(appStackBackupCopies.backupKeyOrganizationId, organizationId)),
      ))),
    ))
    .orderBy(desc(appStackBackups.startedAt), desc(appStackBackups.id));
  if (rows.length === 0) return [];
  // Legacy deletes may already have destroyed secrets. Never generate substitutes.
  const secrets = await db.select({
    stackId: appStackSecrets.stackId, parameterKey: appStackSecrets.parameterKey, version: appStackSecrets.version, generated: appStackSecrets.generated,
  }).from(appStackSecrets).where(and(
    eq(appStackSecrets.organizationId, organizationId),
    inArray(appStackSecrets.stackId, [...new Set(rows.map(({ backup }) => backup.stackId))]),
  ));
  return rows.flatMap(({ backup, name, revision, hostAllocationId }) => {
    const plan = ApprovedStackPlanSchema.safeParse(revision.plan);
    if (!plan.success || plan.data.revisionId !== revision.id || plan.data.planHash !== revision.planHash
      || !verifyAppStackPlanHash(plan.data) || plan.data.stackId !== backup.stackId || plan.data.templateVersionId !== revision.templateVersionId
      || plan.data.organizationId !== organizationId || !plan.data.volumes.some(({ key }) => backup.volumeKeys.includes(key))) return [];
    const refs = appStackPlanSecretRefs(plan.data);
    const pinned = secrets.filter((s) => s.stackId === backup.stackId && refs.some((r) => r.parameterKey === s.parameterKey && r.version === s.version));
    return pinned.length === refs.length ? [{ backup, name, revision, hostAllocationId, pinned }] : [];
  });
}

/** Existing retained volumes keep their keys. Otherwise only versions an unexpired backup needs survive deletion. */
export async function purgeExpiredAppStackSecrets(db: DatabaseExecutor, organizationId: string, stackId: string, now: Date): Promise<void> {
  const [retained] = await db.select({ key: appStackVolumes.volumeKey }).from(appStackVolumes)
    .where(and(eq(appStackVolumes.stackId, stackId), eq(appStackVolumes.status, "retained"))).limit(1);
  if (retained) return;
  const rows = await db.select({ id: appStackSecrets.id, parameterKey: appStackSecrets.parameterKey, version: appStackSecrets.version })
    .from(appStackSecrets).innerJoin(appStacks, eq(appStacks.id, appStackSecrets.stackId))
    .where(and(eq(appStacks.id, stackId), eq(appStacks.organizationId, organizationId), isNotNull(appStacks.deletedAt)));
  if (rows.length === 0) return;
  const keep = (await deletedAppStackBackups(db, organizationId, { stackId, now })).flatMap((b) => b.pinned);
  const drop = rows.filter((s) => !keep.some((p) => p.parameterKey === s.parameterKey && p.version === s.version));
  if (drop.length > 0) await db.delete(appStackSecrets).where(inArray(appStackSecrets.id, drop.map((s) => s.id)));
}

/** A deleted source has its own lifecycle lock. Serialize a new restore against the retention sweep. */
export async function lockAppStackRecoverySource(db: DatabaseExecutor, stackId: string): Promise<boolean> {
  await db.select({ id: appStacks.id }).from(appStacks).where(eq(appStacks.id, stackId)).for("update");
  const [busy] = await db.select({ id: operations.id }).from(appStackBackups)
    .innerJoin(operations, eq(operations.id, appStackBackups.restoreOperationId))
    .where(and(eq(appStackBackups.stackId, stackId), inArray(operations.status, [...ACTIVE_OPERATION_LOCK_STATUSES]))).limit(1);
  return busy === undefined;
}

/** A recovery installation can only read the source selected at creation and at its original version. */
export async function appStackRecoverySource(db: DatabaseExecutor, stack: typeof appStacks.$inferSelect) {
  const [link] = await db.select().from(appStackRecoverySources).where(eq(appStackRecoverySources.stackId, stack.id));
  if (!link || !stack.appliedRevisionId) return null;
  const [source] = await deletedAppStackBackups(db, stack.organizationId, { backupId: link.backupId });
  if (!source || source.revision.templateVersionId !== stack.templateVersionId) return null;
  const [applied] = await db.select({ id: appStackRevisions.id }).from(appStackRevisions).where(and(
    eq(appStackRevisions.stackId, stack.id), eq(appStackRevisions.id, stack.appliedRevisionId),
    eq(appStackRevisions.templateVersionId, source.revision.templateVersionId),
  ));
  return applied ? source : null;
}
