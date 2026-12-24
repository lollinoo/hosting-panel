import {
  DEFAULT_PHP_VERSION,
  resolveWordpressImage,
  type BackupKind,
  type ErrorCode,
  type ErrorDetail,
  type HaTier,
  type HostStatus,
  type NodeTransportMode,
  type OperationKind,
  type SiteStatus,
  type WarmFailoverIntervalMinutes,
  WORDPRESS_SITE_TYPE,
} from "@hosting-panel/contracts";
import { and, asc, desc, eq, inArray, isNotNull, isNull, lt, or, sql } from "drizzle-orm";
import type { DatabaseExecutor, HostingPanelDatabase } from "./client.js";
import { backupTargets, encryptedSecrets, hostAllocations, hosts, operations, resourceGrants, serviceInstances, serviceTemplates, siteBackupCopies, siteBackups, siteDatabases, siteManagedServiceBindings, sites, siteSftpUsers, tlsCertificates } from "./schema.js";
import { decryptSecretAesGcm, encryptSecretAesGcm } from "./secrets-crypto.js";
import { assertSiteLimitAvailable } from "./site-limit.js";
import { ensureBuiltInSiteTemplates } from "./site-templates-repository.js";
import { assertSiteMovable } from "./tls-coverage.js";

export const WORDPRESS_TEMPLATE_ID = WORDPRESS_SITE_TYPE.templateId;

function notFound(message: string): Error {
  return Object.assign(new Error(message), { code: "NOT_FOUND" satisfies ErrorCode });
}

function conflictError(message: string, details: readonly ErrorDetail[]): Error {
  return Object.assign(new Error(message), {
    code: "RESOURCE_LOCKED" satisfies ErrorCode,
    details: [...details],
  });
}

export async function ensureWordpressTemplate(db: DatabaseExecutor): Promise<void> {
  const defaultImage = resolveWordpressImage(DEFAULT_PHP_VERSION);
  await db
    .insert(serviceTemplates)
    .values({
      id: WORDPRESS_TEMPLATE_ID,
      name: "WordPress",
      slug: "site-wordpress",
      category: "site",
      defaultImage,
      defaultPort: 80,
      approvedForDedicated: true,
    })
    .onConflictDoUpdate({ target: serviceTemplates.id, set: { defaultImage, updatedAt: new Date() } });
  await ensureBuiltInSiteTemplates(db);
}

export type SiteRow = typeof sites.$inferSelect;
export type SiteDatabaseRow = typeof siteDatabases.$inferInsert;

export async function insertSiteDatabase(tx: DatabaseExecutor, row: SiteDatabaseRow) {
  const [inserted] = await tx.insert(siteDatabases).values(row).returning();
  return inserted!;
}

export function listSiteDatabases(
  db: DatabaseExecutor,
  input: { organizationId: string; siteId: string },
) {
  return db
    .select()
    .from(siteDatabases)
    .where(and(eq(siteDatabases.organizationId, input.organizationId), eq(siteDatabases.siteId, input.siteId)));
}

/** By resource id only, so it still works right after an ownership move. */
export async function latestSiteOperation(
  db: DatabaseExecutor,
  input: { siteId: string; kind: OperationKind },
) {
  const [row] = await db
    .select()
    .from(operations)
    .where(and(eq(operations.resourceId, input.siteId), eq(operations.kind, input.kind)))
    .orderBy(desc(operations.submittedAt), desc(operations.id))
    .limit(1);
  return row ?? null;
}

export interface MoveSiteInput {
  readonly siteId: string;
  readonly fromOrganizationId: string;
  readonly toOrganizationId: string;
  readonly toHostAllocationId: string;
  readonly masterKey: string;
}

/**
 * Moves a site and everything it owns (children via ON UPDATE CASCADE, secrets re-encrypted
 * under the new AAD, all its operations including a running one) in one transaction. Refused with
 * CERTIFICATE_IN_USE (T9) while a domain uses a manual certificate or a manual certificate of another organization
 * covers one of its hostnames, and with QUOTA_EXCEEDED (SiteLimitReachedError) when the destination is at its site limit.
 * Lock order: destination organization row, then site row, then the site's domain rows (`assertSiteMovable`), then the
 * TLS publish state (`assertNoForeignManualCoverage`).
 */
export async function moveSiteToOrganizationTransactional(
  db: HostingPanelDatabase,
  input: MoveSiteInput,
): Promise<void> {
  const { siteId, fromOrganizationId: from, toOrganizationId: to, masterKey } = input;
  await db.transaction(async (tx) => {
    // The destination's site limit, under its organization row lock (taken before the site row lock).
    await assertSiteLimitAvailable(tx, to);

    const [site] = await tx
      .select({ id: sites.id, haTier: sites.haTier })
      .from(sites)
      .where(and(eq(sites.id, siteId), eq(sites.organizationId, from)))
      .for("update");
    if (!site) throw notFound(`Site '${siteId}' not found in organization '${from}'`);

    if (site.haTier === "active-active") {
      const msg = "Active-active sites must be downgraded to single before changing organization.";
      throw conflictError(msg, [
        { field: "haTier", reason: "active_active_site_cannot_reassign", message: msg },
      ]);
    }

    const [bindingCountRow] = await tx
      .select({ count: sql<number>`count(*)::int` })
      .from(siteManagedServiceBindings)
      .where(eq(siteManagedServiceBindings.siteId, siteId));
    if (Number(bindingCountRow?.count ?? 0) > 0) {
      const msg = "Site has bound managed services and must be unbound before changing organization.";
      throw conflictError(msg, [
        {
          field: "managedServiceBindings",
          reason: "site_has_managed_service_bindings",
          message: msg,
        },
      ]);
    }

    await assertSiteMovable(tx, { siteId, toOrganizationId: to });
    // The provenance FK (site, organization) is ON UPDATE NO ACTION: detach the certificates created for this site.
    await tx.update(tlsCertificates).set({ createdForSiteId: null }).where(eq(tlsCertificates.createdForSiteId, siteId));

    const secrets = await tx.select().from(encryptedSecrets).where(eq(encryptedSecrets.siteId, siteId));
    const plain = secrets.map((row) => ({
      id: row.id,
      secretKey: row.secretKey,
      value: decryptSecretAesGcm({
        ciphertextBase64: row.ciphertextBase64,
        ivBase64: row.ivBase64,
        authTagBase64: row.authTagBase64,
        masterKey,
        organizationId: from,
        siteId,
        secretKey: row.secretKey,
      }),
    }));

    // Detach the former owner's policy and invalidate any prepared private download in the move transaction.
    await tx.execute(sql`DELETE FROM backup_policies p WHERE p.site_id = ${siteId}
      AND EXISTS (SELECT 1 FROM backup_policy_targets pt JOIN backup_targets t ON t.id = pt.target_id
        WHERE pt.policy_id = p.id AND t.organization_id IS NOT NULL)`);
    await tx.execute(sql`UPDATE site_backups SET archive_status = NULL, archive_target_id = NULL,
      archive_ready_until = NULL, archive_operation_id = NULL
      WHERE site_id = ${siteId} AND archive_target_id IN (SELECT id FROM backup_targets WHERE organization_id IS NOT NULL)`);

    // SFTP logins belong to the previous owner: drop them instead of cascading organization_id.
    await tx.delete(siteSftpUsers).where(eq(siteSftpUsers.siteId, siteId));

    await tx
      .update(sites)
      .set({ organizationId: to, hostAllocationId: input.toHostAllocationId, updatedAt: new Date() })
      .where(eq(sites.id, siteId));

    for (const secret of plain) {
      const env = encryptSecretAesGcm({
        plaintext: secret.value,
        masterKey,
        organizationId: to,
        siteId,
        secretKey: secret.secretKey,
      });
      await tx
        .update(encryptedSecrets)
        .set({
          ciphertextBase64: env.ciphertextBase64,
          ivBase64: env.ivBase64,
          authTagBase64: env.authTagBase64,
          keyVersion: env.keyVersion,
          updatedAt: new Date(),
        })
        .where(eq(encryptedSecrets.id, secret.id));
    }

    const serviceIds = (
      await tx.select({ id: serviceInstances.id }).from(serviceInstances).where(eq(serviceInstances.siteId, siteId))
    ).map((s) => s.id);
    // Grants belong to the old organization's users: drop them, do not move them.
    await tx.delete(resourceGrants).where(inArray(resourceGrants.resourceId, [siteId, ...serviceIds]));
    await tx
      .update(operations)
      .set({ organizationId: to })
      .where(
        serviceIds.length > 0
          ? or(eq(operations.resourceId, siteId), inArray(operations.resourceId, serviceIds))
          : eq(operations.resourceId, siteId),
      );
  });
}

export interface UpdateSiteAvailabilityInput {
  readonly siteId: string;
  readonly haTier: HaTier;
  readonly nodePoolId: string | null;
  readonly warmFailoverTargetId: string | null;
  readonly warmFailoverIntervalMinutes: WarmFailoverIntervalMinutes | null;
}

/** Updates a site's HA tier, node pool affinity, and warm-failover sync settings. */
export async function updateSiteAvailabilityTransactional(
  dbOrTx: DatabaseExecutor,
  input: UpdateSiteAvailabilityInput,
): Promise<SiteRow | null> {
  const [updated] = await dbOrTx
    .update(sites)
    .set({
      haTier: input.haTier,
      nodePoolId: input.nodePoolId,
      warmFailoverTargetId: input.warmFailoverTargetId,
      warmFailoverIntervalMinutes: input.warmFailoverIntervalMinutes,
      updatedAt: new Date(),
    })
    .where(eq(sites.id, input.siteId))
    .returning();
  return updated ?? null;
}

/** Advances last_warm_sync_at only when syncedAt is newer than the stored value (or NULL). */
export async function touchSiteLastWarmSyncAt(
  dbOrTx: DatabaseExecutor,
  siteId: string,
  syncedAt: Date = new Date(),
): Promise<void> {
  await dbOrTx
    .update(sites)
    .set({
      lastWarmSyncAt: syncedAt,
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(sites.id, siteId),
        or(isNull(sites.lastWarmSyncAt), lt(sites.lastWarmSyncAt, syncedAt)),
      ),
    );
}

/** Atomically increments a site's fencing_epoch and returns the new epoch, or null when missing. */
export async function bumpSiteFencingEpochTransactional(
  dbOrTx: DatabaseExecutor,
  siteId: string,
): Promise<number | null> {
  const [updated] = await dbOrTx
    .update(sites)
    .set({
      fencingEpoch: sql`${sites.fencingEpoch} + 1`,
      updatedAt: new Date(),
    })
    .where(eq(sites.id, siteId))
    .returning({ fencingEpoch: sites.fencingEpoch });
  return updated ? Number(updated.fencingEpoch) : null;
}

export interface SiteDueForWarmFailoverSyncRow {
  readonly siteId: string;
  readonly organizationId: string;
  readonly name: string;
  readonly status: SiteStatus;
  readonly hostId: string;
  readonly hostStatus: HostStatus;
  readonly hostTransportMode: NodeTransportMode;
  readonly warmFailoverTargetId: string;
  readonly warmFailoverIntervalMinutes: WarmFailoverIntervalMinutes;
  readonly lastWarmSyncAt: Date | null;
}

/** Lists warm-failover sites whose sync interval has elapsed (or never synced), oldest first. */
export async function listSitesDueForWarmFailoverSync(
  dbOrTx: DatabaseExecutor,
  now: Date,
  limit?: number,
  after?: Pick<SiteDueForWarmFailoverSyncRow, "lastWarmSyncAt" | "siteId">,
): Promise<SiteDueForWarmFailoverSyncRow[]> {
  if (limit !== undefined && limit <= 0) {
    return [];
  }
  const nowIso = now.toISOString();
  // Match the precision of the Date cursor, including ties. Never-synced sites sort first.
  const syncTime = sql`COALESCE(date_trunc('milliseconds', ${sites.lastWarmSyncAt}), '-infinity'::timestamptz)`;
  const baseQuery = dbOrTx
    .select({
      siteId: sites.id,
      organizationId: sites.organizationId,
      name: sites.name,
      status: sites.status,
      hostId: hosts.id,
      hostStatus: hosts.status,
      hostTransportMode: hosts.transportMode,
      warmFailoverTargetId: sites.warmFailoverTargetId,
      warmFailoverIntervalMinutes: sites.warmFailoverIntervalMinutes,
      lastWarmSyncAt: sites.lastWarmSyncAt,
    })
    .from(sites)
    .innerJoin(hostAllocations, eq(sites.hostAllocationId, hostAllocations.id))
    .innerJoin(hosts, eq(hostAllocations.hostId, hosts.id))
    .innerJoin(backupTargets, eq(sites.warmFailoverTargetId, backupTargets.id))
    .where(
      and(
        after && sql`(${syncTime}, ${sites.id}) > (${after.lastWarmSyncAt?.toISOString() ?? "-infinity"}::timestamptz, ${after.siteId})`,
        eq(sites.haTier, "warm-failover"),
        inArray(sites.status, ["ready", "degraded"]),
        eq(hosts.status, "ready"),
        eq(hosts.enrollmentStatus, "enrolled"),
        isNotNull(sites.warmFailoverTargetId),
        isNotNull(sites.warmFailoverIntervalMinutes),
        eq(backupTargets.kind, "s3"),
        eq(backupTargets.enabled, true),
        isNull(backupTargets.archivedAt),
        or(
          isNull(sites.lastWarmSyncAt),
          sql`${sites.lastWarmSyncAt} + make_interval(mins => ${sites.warmFailoverIntervalMinutes}) <= ${nowIso}::timestamptz`,
        ),
      ),
    )
    .orderBy(syncTime, asc(sites.id));

  const rows = limit !== undefined ? await baseQuery.limit(limit) : await baseQuery;
  return rows.map((row) => ({
    siteId: row.siteId,
    organizationId: row.organizationId,
    name: row.name,
    status: row.status,
    hostId: row.hostId,
    hostStatus: row.hostStatus,
    hostTransportMode: row.hostTransportMode,
    warmFailoverTargetId: row.warmFailoverTargetId!,
    warmFailoverIntervalMinutes: row.warmFailoverIntervalMinutes!,
    lastWarmSyncAt: row.lastWarmSyncAt ?? null,
  }));
}

export interface HostedSiteForHostRow {
  readonly siteId: string;
  readonly organizationId: string;
  readonly name: string;
  readonly slug: string;
  readonly status: SiteStatus;
  readonly siteType: string | null;
  readonly hostAllocationId: string;
  readonly haTier: HaTier;
  readonly nodePoolId: string | null;
  readonly warmFailoverTargetId: string | null;
  readonly fencingEpoch: number;
}

/** Lists all sites placed on hostId, ordered deterministically by creation time and ID. */
export async function listHostedSitesForHost(
  dbOrTx: DatabaseExecutor,
  hostId: string,
): Promise<HostedSiteForHostRow[]> {
  const rows = await dbOrTx
    .select({
      siteId: sites.id,
      organizationId: sites.organizationId,
      name: sites.name,
      slug: sites.slug,
      status: sites.status,
      siteType: sites.siteType,
      hostAllocationId: sites.hostAllocationId,
      haTier: sites.haTier,
      nodePoolId: sites.nodePoolId,
      warmFailoverTargetId: sites.warmFailoverTargetId,
      fencingEpoch: sites.fencingEpoch,
    })
    .from(sites)
    .innerJoin(hostAllocations, eq(sites.hostAllocationId, hostAllocations.id))
    .where(eq(hostAllocations.hostId, hostId))
    .orderBy(asc(sites.createdAt), asc(sites.id));

  return rows.map((row) => ({
    siteId: row.siteId,
    organizationId: row.organizationId,
    name: row.name,
    slug: row.slug,
    status: row.status,
    siteType: row.siteType ?? null,
    hostAllocationId: row.hostAllocationId,
    haTier: row.haTier,
    nodePoolId: row.nodePoolId ?? null,
    warmFailoverTargetId: row.warmFailoverTargetId ?? null,
    fencingEpoch: Number(row.fencingEpoch),
  }));
}

/** Counts sites whose warm_failover_target_id references backupTargetId. */
export async function countSitesUsingWarmFailoverTarget(
  dbOrTx: DatabaseExecutor,
  backupTargetId: string,
): Promise<number> {
  const [row] = await dbOrTx
    .select({ count: sql<number>`count(*)::int` })
    .from(sites)
    .where(eq(sites.warmFailoverTargetId, backupTargetId));
  return Number(row?.count ?? 0);
}

export interface LatestSucceededS3BackupCopyRow {
  readonly backupId: string;
  readonly copyId: string;
  readonly backupKind: BackupKind;
  readonly snapshotId: string;
  readonly backupTargetId: string;
  readonly backupKeyVersion: number | null;
  readonly backupKeyOrganizationId: string | null;
  readonly finishedAt: Date;
}

/** Finds the newest succeeded S3 backup copy with a snapshot on an enabled, unarchived S3 target for a site. */
export async function findLatestSucceededS3BackupCopyForSite(
  dbOrTx: DatabaseExecutor,
  siteId: string,
): Promise<LatestSucceededS3BackupCopyRow | null> {
  const finishedAtExpr = sql<Date>`COALESCE(${siteBackupCopies.finishedAt}, ${siteBackups.finishedAt}, ${siteBackups.startedAt})`;
  const [row] = await dbOrTx
    .select({
      backupId: siteBackups.id,
      copyId: siteBackupCopies.id,
      backupKind: siteBackups.kind,
      snapshotId: siteBackupCopies.snapshotId,
      backupTargetId: siteBackupCopies.targetId,
      backupKeyVersion: siteBackupCopies.backupKeyVersion,
      backupKeyOrganizationId: siteBackupCopies.backupKeyOrganizationId,
      finishedAt: finishedAtExpr,
    })
    .from(siteBackupCopies)
    .innerJoin(siteBackups, eq(siteBackupCopies.backupId, siteBackups.id))
    .innerJoin(backupTargets, eq(siteBackupCopies.targetId, backupTargets.id))
    .where(
      and(
        eq(siteBackups.siteId, siteId),
        isNull(siteBackupCopies.archiveKeyVersion), eq(siteBackupCopies.status, "succeeded"),
        isNotNull(siteBackupCopies.snapshotId),
        eq(backupTargets.kind, "s3"),
        eq(backupTargets.enabled, true),
        isNull(backupTargets.archivedAt),
      ),
    )
    .orderBy(sql`${finishedAtExpr} DESC`, desc(siteBackupCopies.id))
    .limit(1);

  if (!row) {
    return null;
  }
  return {
    backupId: row.backupId,
    copyId: row.copyId,
    backupKind: row.backupKind,
    snapshotId: row.snapshotId!,
    backupTargetId: row.backupTargetId,
    backupKeyVersion: row.backupKeyVersion === null ? null : Number(row.backupKeyVersion),
    backupKeyOrganizationId: row.backupKeyOrganizationId ?? null,
    finishedAt: row.finishedAt instanceof Date ? row.finishedAt : new Date(row.finishedAt),
  };
}

