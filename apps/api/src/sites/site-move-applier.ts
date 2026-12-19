import { createHash, randomUUID } from "node:crypto";
import { Inject, Injectable, Optional } from "@nestjs/common";
import {
  redactSensitiveString,
  type BackupJobStatus,
  type BackupProblem,
  type BackupRepoKeyScope,
  type SiteStatus,
  type SiteTypeKey,
} from "@hosting-panel/contracts";
import {
  and,
  appendAuditEvent,
  asc,
  backupTargets,
  bumpTlsDesiredGeneration,
  domains,
  ensureSiteHostAllocationTransactional,
  eq,
  findSiteHostInfo,
  hosts,
  inArray,
  listSiteDatabases,
  operationSteps,
  operations,
  releaseHostUpstreamPortsForWorkload,
  renewOperationLease,
  resolveDecryptedSecretRefs,
  resolveDispatchTarget,
  serviceInstances,
  settleOperation,
  settleSiteBackupAggregate,
  settleSiteBackupCopy,
  siteBackupCopies,
  siteBackups,
  sites,
  sql,
  stackRevisions,
  touchSiteLastWarmSyncAt,
  type DatabaseClient,
  type DatabaseExecutor,
  type HostingPanelDatabase,
} from "@hosting-panel/database";
import type { DockerExecutorPort } from "@hosting-panel/executor-contracts";
import {
  BACKUP_LEASE_MS,
  BACKUP_POLL_DEADLINE_MS,
  BACKUP_POLL_GIVE_UP_MS,
  BACKUP_POLL_MS,
  extractKnownErrorCode,
  isAmbiguousError,
  isTerminalStepStatus,
  normalizeBackupProblem,
  updateOpenStep,
} from "../backups/site-backups-applier.js";
import { ControlPlaneError } from "../common/control-plane.error.js";
import { EdgeRouteReconcilerService } from "../edge/edge-route-reconciler.service.js";
import {
  DEFAULT_FENCING_LEASE_TTL_MS,
  siteFencingReplicaId,
  siteFencingWorkloadId,
} from "../ha/ha-helpers.js";
import { ManagedServicesService } from "../ha/managed-services.service.js";
import { TenantBackupKeysService } from "../ha/tenant-backup-keys.service.js";
import { NodeRouterService } from "../nodes/node-router.service.js";
import type { RecoveryOutcome, RecoveryReadBound } from "../runtime/recovery-read-bound.js";
import {
  buildApprovedServiceSpec,
  recordDeployedState,
  resolveRevisionSecrets,
  sanitizeContainerIdentifier,
} from "../runtime/service-spec.js";
import { isAmbiguousFailure } from "../runtime/site-provisioner.js";
import { findApiSiteType } from "../site-types/index.js";
import {
  CONTROL_PLANE_CONFIG_TOKEN,
  DATABASE_CLIENT_TOKEN,
  DOCKER_EXECUTOR_TOKEN,
  type ControlPlaneRuntimeConfig,
} from "../tokens.js";
import {
  SITE_MOVE_STEPS,
  type SiteMoveOutboxPayload,
  type SiteMoveStepKey,
} from "./site-ha.service.js";
import { SiteSftpService } from "./site-sftp.service.js";

/** Settles any still-running `site_backups` and `site_backup_copies` rows created by a `site.move` operation. */
export async function settleOpenMoveBackups(
  db: DatabaseExecutor,
  operationId: string,
  now: Date = new Date(),
): Promise<void> {
  const moveBackups = await db
    .select({ id: siteBackups.id })
    .from(siteBackups)
    .where(eq(siteBackups.operationId, operationId));
  if (moveBackups.length === 0) {
    return;
  }

  const backupIds = moveBackups.map((row) => row.id);
  await db
    .update(siteBackupCopies)
    .set({ status: "failed", finishedAt: now, problem: "other" })
    .where(and(inArray(siteBackupCopies.backupId, backupIds), eq(siteBackupCopies.status, "running")));
  await db
    .update(siteBackups)
    .set({ status: "failed", finishedAt: now, problem: "other" })
    .where(and(eq(siteBackups.operationId, operationId), eq(siteBackups.status, "running")));
}

export type SiteMoveOperationRef = Pick<
  typeof operations.$inferSelect,
  "id" | "organizationId" | "kind" | "resourceId"
> & {
  readonly targetHostId?: string | null;
};

function derivedJobId(operationId: string, phase: "backup" | "restore"): string {
  const digest = createHash("sha256").update(`${operationId}:${phase}`).digest("hex").slice(0, 32);
  return `op_${digest}`;
}

function isAmbiguousMoveError(err: unknown): boolean {
  return isAmbiguousFailure(err) || isAmbiguousError(err);
}

@Injectable()
export class SiteMoveApplier {
  public leaseMs = BACKUP_LEASE_MS;
  public pollMs = BACKUP_POLL_MS;
  public pollGiveUpMs = BACKUP_POLL_GIVE_UP_MS;
  public pollDeadlineMs = BACKUP_POLL_DEADLINE_MS;

  public constructor(
    @Inject(DATABASE_CLIENT_TOKEN) private readonly dbClient: DatabaseClient,
    @Inject(DOCKER_EXECUTOR_TOKEN) private readonly dockerExecutor: DockerExecutorPort,
    @Inject(CONTROL_PLANE_CONFIG_TOKEN) private readonly config: ControlPlaneRuntimeConfig,
    @Optional() @Inject(NodeRouterService) private readonly nodeRouter?: NodeRouterService,
    @Optional() @Inject(TenantBackupKeysService) private readonly tenantBackupKeys?: TenantBackupKeysService,
    @Optional() @Inject(SiteSftpService) private readonly sftp?: SiteSftpService,
    @Optional() @Inject(EdgeRouteReconcilerService) private readonly edgeRouteReconciler?: EdgeRouteReconcilerService,
    @Optional() @Inject(ManagedServicesService) private readonly managedServices?: ManagedServicesService,
  ) {}

  /** Executes a queued `site.move` operation with atomic cutover and automatic pre-cutover rollback. */
  public async apply(op: SiteMoveOperationRef, payload: SiteMoveOutboxPayload): Promise<void> {
    const db = this.dbClient.db;
    const moveBackupJobId = derivedJobId(op.id, "backup");
    const moveRestoreJobId = derivedJobId(op.id, "restore");

    let cutoverCommitted = false;
    let sourceStopped = false;
    let targetTouched = false;
    let targetUpstreamPortAllocated = false;
    let currentStep: SiteMoveStepKey = "validate_spec";
    let sourceExecutor: DockerExecutorPort | null = null;
    let targetExecutor: DockerExecutorPort | null = null;
    let primarySvcId: string | null = null;
    let backupRowId: string | null = null;
    let backupCopyId: string | null = null;
    let backupCopySettled = false;
    let deployedSpec: Awaited<ReturnType<typeof buildApprovedServiceSpec>> | null = null;
    let deployedResult: Awaited<ReturnType<DockerExecutorPort["deployService"]>> | null = null;
    let hasExternalDb = false;

    try {
      // Step 1: validate_spec
      currentStep = "validate_spec";
      await this.#renewLeaseOrAmbiguous(op.id);
      await updateOpenStep(db, op.id, "validate_spec", "running", "Checking move requirements");

      const [site] = await db
        .select()
        .from(sites)
        .where(eq(sites.id, payload.siteId))
        .limit(1);
      if (!site) {
        throw new ControlPlaneError("NOT_FOUND", "Site not found for move.");
      }

      const siteType = findApiSiteType(site.siteType);
      if (!siteType) {
        throw new ControlPlaneError("NOT_FOUND", "Site type is not supported for move.");
      }
      const siteTypeKey = siteType.definition.key as SiteTypeKey;

      const [sourceHost] = await db
        .select()
        .from(hosts)
        .where(eq(hosts.id, payload.sourceHostId))
        .limit(1);
      if (!sourceHost || sourceHost.enrollmentStatus !== "enrolled" || sourceHost.status === "offline") {
        throw new ControlPlaneError("HOST_POLICY_DENIED", "Source server is not available for move.");
      }

      const [targetHost] = await db
        .select()
        .from(hosts)
        .where(eq(hosts.id, payload.targetHostId))
        .limit(1);
      if (
        !targetHost ||
        targetHost.enrollmentStatus !== "enrolled" ||
        targetHost.status !== "ready" ||
        !targetHost.nodeRoles.includes("worker")
      ) {
        throw new ControlPlaneError("HOST_POLICY_DENIED", "Target server is not eligible for move.");
      }

      const [targetRow] = await db
        .select({
          id: backupTargets.id,
          kind: backupTargets.kind,
          enabled: backupTargets.enabled,
          archivedAt: backupTargets.archivedAt,
        })
        .from(backupTargets)
        .where(eq(backupTargets.id, payload.backupTargetId))
        .limit(1);
      if (!targetRow || targetRow.kind !== "s3" || !targetRow.enabled || targetRow.archivedAt !== null) {
        throw new ControlPlaneError("VALIDATION_ERROR", "Selected S3 backup target is not available.");
      }

      const dispatchTarget = await resolveDispatchTarget(
        db,
        this.config.secretsMasterKey,
        payload.backupTargetId,
      );
      if (!dispatchTarget) {
        throw new ControlPlaneError("VALIDATION_ERROR", "Selected S3 backup target is not configured.");
      }

      sourceExecutor = await this.#resolveHostExecutor(payload.sourceHostId);
      targetExecutor = await this.#resolveHostExecutor(payload.targetHostId);

      const [primaryService] = await db
        .select({ id: serviceInstances.id, desiredStatus: serviceInstances.desiredStatus })
        .from(serviceInstances)
        .where(
          and(
            eq(serviceInstances.siteId, site.id),
            eq(serviceInstances.organizationId, payload.organizationId),
          ),
        )
        .orderBy(asc(serviceInstances.createdAt), asc(serviceInstances.id))
        .limit(1);
      primarySvcId = primaryService?.id ?? null;
      if (!primarySvcId) {
        throw new ControlPlaneError("NOT_FOUND", "Site service instance was not found for move.");
      }
      const serviceInstanceId = primarySvcId;

      // Reconcile Edge immediately so incoming traffic pauses while sites.status === "maintenance".
      await this.edgeRouteReconciler?.reconcileSite(site.id).catch(() => undefined);
      await updateOpenStep(db, op.id, "validate_spec", "succeeded", "Move requirements checked");

      // Step 2: freeze_and_snapshot
      currentStep = "freeze_and_snapshot";
      await this.#renewLeaseOrAmbiguous(op.id);
      await updateOpenStep(
        db,
        op.id,
        "freeze_and_snapshot",
        "running",
        "Freezing site and creating S3 snapshot",
      );

      if (payload.previousDesiredStatus !== "stopped" && primarySvcId) {
        // Release the source fencing lease before stopping the container so the watchdog never self-fences during move or rollback.
        await sourceExecutor
          .releaseFencingLease?.(siteFencingWorkloadId(payload.siteId))
          .catch(() => undefined);
        await sourceExecutor.stopService(primarySvcId);
        sourceStopped = true;
      }

      let tenantKeyFields:
        | { readonly backupKeyOverride: string; readonly repoKeyScope: BackupRepoKeyScope }
        | undefined;
      let backupKeyVersion: number | null = null;
      let backupKeyOrganizationId: string | null = null;
      if (this.tenantBackupKeys) {
        const keyRec = await this.tenantBackupKeys.ensureAndResolveLatestTenantBackupKey(
          payload.organizationId,
        );
        backupKeyVersion = keyRec.keyVersion;
        backupKeyOrganizationId = payload.organizationId;
        tenantKeyFields = {
          backupKeyOverride: keyRec.backupKey,
          repoKeyScope: {
            organizationId: payload.organizationId,
            keyVersion: keyRec.keyVersion,
          },
        };
      }

      backupRowId = `bkp_${randomUUID().replace(/-/g, "")}`;
      backupCopyId = `bcp_${randomUUID().replace(/-/g, "")}`;
      const startedAt = new Date();

      await db.insert(siteBackups).values({
        id: backupRowId,
        siteId: site.id,
        kind: "warm_sync",
        status: "running",
        operationId: op.id,
        siteUrl: site.siteUrl ?? null,
        startedAt,
      });

      // Persist copy key metadata BEFORE dispatching to the executor so restores/recovery know the encrypting key.
      await db.insert(siteBackupCopies).values({
        id: backupCopyId,
        backupId: backupRowId,
        targetId: payload.backupTargetId,
        priority: 1,
        required: true,
        jobId: moveBackupJobId,
        status: "running",
        backupKeyVersion,
        backupKeyOrganizationId,
        startedAt,
      });

      const backupStart = await sourceExecutor.backups({
        action: "start",
        jobId: moveBackupJobId,
        siteId: site.id,
        serviceInstanceId,
        siteType: siteTypeKey,
        target: dispatchTarget,
        ...(tenantKeyFields ?? {}),
      });

      const backupStatus = await this.#pollJobStatus(
        op.id,
        moveBackupJobId,
        backupStart,
        sourceExecutor,
      );

      if (backupStatus.state !== "succeeded" || !backupStatus.snapshot?.snapshotId) {
        const problem: BackupProblem = normalizeBackupProblem(backupStatus.failure);
        await settleSiteBackupCopy(db, backupCopyId, { status: "failed", problem });
        await settleSiteBackupAggregate(db, backupRowId);
        backupCopySettled = true;
        throw new ControlPlaneError(
          problem === "unreachable" ? "DOCKER_ENGINE_UNAVAILABLE" : "INTERNAL_ERROR",
          "Could not snapshot the site before moving it.",
        );
      }

      const snapshotId = backupStatus.snapshot.snapshotId;
      const finishedAt = new Date();
      await settleSiteBackupCopy(db, backupCopyId, {
        status: "succeeded",
        snapshotId,
        sizeBytes: backupStatus.snapshot.totalBytes,
        problem: null,
      });
      await settleSiteBackupAggregate(db, backupRowId);
      backupCopySettled = true;
      await touchSiteLastWarmSyncAt(db, site.id, finishedAt);
      await updateOpenStep(db, op.id, "freeze_and_snapshot", "succeeded", "S3 snapshot created");

      // Step 3: restore_target
      currentStep = "restore_target";
      await this.#renewLeaseOrAmbiguous(op.id);
      await updateOpenStep(
        db,
        op.id,
        "restore_target",
        "running",
        "Restoring snapshot on target server",
      );

      targetTouched = true;
      const targetState = await targetExecutor.backups({
        action: "siteState",
        siteId: site.id,
        serviceInstanceId,
        siteType: siteTypeKey,
      });
      const createVolume = !targetState.filesVolume;

      const boundEnv = await this.managedServices?.resolveSiteBoundServiceEnv(site.id);
      hasExternalDb = boundEnv?.hasExternalDatabase === true;

      if (siteType.definition.database && !hasExternalDb) {
        const [siteDb] = await listSiteDatabases(db, {
          organizationId: payload.organizationId,
          siteId: site.id,
        });
        if (!siteDb) {
          throw new ControlPlaneError("NOT_FOUND", "Site database metadata was not found.");
        }
        const provisionRes = await targetExecutor.runSiteJob({
          jobId: `job_${op.id.replace(/^op_/, "")}_mdb`,
          kind: "db.provision",
          siteId: site.id,
          organizationId: payload.organizationId,
          params: { dbName: siteDb.dbName, dbUser: siteDb.dbUser },
          resolvedSecrets: await resolveDecryptedSecretRefs(db, {
            organizationId: payload.organizationId,
            siteId: site.id,
            secretRefs: { HP_DB_PASSWORD: "SITE_DB_PASSWORD" },
            masterKey: this.config.secretsMasterKey,
          }),
        });
        if (provisionRes.exitCode !== 0) {
          throw new ControlPlaneError(
            "INTERNAL_ERROR",
            "Could not create the site database on the target server.",
          );
        }
      }

      const restoreStart = await targetExecutor.backups({
        action: "restore",
        jobId: moveRestoreJobId,
        siteId: site.id,
        serviceInstanceId,
        siteType: siteTypeKey,
        target: dispatchTarget,
        snapshotId,
        ...(createVolume ? { createVolume: true as const } : {}),
        ...(tenantKeyFields ?? {}),
      });

      const restoreStatus = await this.#pollJobStatus(
        op.id,
        moveRestoreJobId,
        restoreStart,
        targetExecutor,
      );

      if (restoreStatus.state !== "succeeded") {
        const problem = normalizeBackupProblem(restoreStatus.failure);
        throw new ControlPlaneError(
          problem === "unreachable" ? "DOCKER_ENGINE_UNAVAILABLE" : "INTERNAL_ERROR",
          "Could not restore the snapshot on the target server.",
        );
      }

      const passwordWriter = siteType.databasePasswordJob;
      if (passwordWriter && !hasExternalDb) {
        await this.#renewLeaseOrAmbiguous(op.id);
        const pwJob = passwordWriter.job(site);
        const pwRes = await targetExecutor.runSiteJob({
          jobId: `job_${op.id.replace(/^op_/, "")}_mdbpw`,
          kind: pwJob.kind,
          siteId: site.id,
          organizationId: payload.organizationId,
          serviceInstanceId,
          params: pwJob.params,
          ...(pwJob.secrets
            ? {
                resolvedSecrets: await resolveDecryptedSecretRefs(db, {
                  organizationId: payload.organizationId,
                  siteId: site.id,
                  secretRefs: pwJob.secrets,
                  masterKey: this.config.secretsMasterKey,
                }),
              }
            : {}),
        });
        if (pwRes.exitCode !== 0 && pwRes.exitCode !== passwordWriter.unwritableExitCode) {
          throw new ControlPlaneError(
            "INTERNAL_ERROR",
            "Could not update the site database password on the target server.",
          );
        }
      }

      await updateOpenStep(db, op.id, "restore_target", "succeeded", "Snapshot restored on target server");

      // Step 4: start_target
      currentStep = "start_target";
      await this.#renewLeaseOrAmbiguous(op.id);
      await updateOpenStep(
        db,
        op.id,
        "start_target",
        "running",
        "Starting site on target server",
      );

      if (payload.previousDesiredStatus !== "stopped" && primarySvcId) {
        const baseSpec = await buildApprovedServiceSpec(db, this.config, {
          organizationId: payload.organizationId,
          serviceInstanceId: primarySvcId,
          targetHostId: payload.targetHostId,
        });
        // Merge external service credentials strictly in memory before IPC; never persist or log them.
        const mergedSecrets =
          boundEnv && Object.keys(boundEnv.envSecrets).length > 0
            ? Object.freeze({ ...(baseSpec.resolvedSecrets ?? {}), ...boundEnv.envSecrets })
            : baseSpec.resolvedSecrets;
        deployedSpec = mergedSecrets
          ? Object.freeze({ ...baseSpec, resolvedSecrets: mergedSecrets })
          : baseSpec;
        if (deployedSpec.upstreamBind) {
          targetUpstreamPortAllocated = true;
        }
        deployedResult = await targetExecutor.deployService(deployedSpec);
        await updateOpenStep(db, op.id, "start_target", "succeeded", "Site started on target server");
      } else {
        await updateOpenStep(
          db,
          op.id,
          "start_target",
          "skipped",
          "Site was stopped; left stopped on target server",
        );
      }

      // Step 5: switch_routing (atomic cutover)
      currentStep = "switch_routing";
      await this.#renewLeaseOrAmbiguous(op.id);
      await updateOpenStep(
        db,
        op.id,
        "switch_routing",
        "running",
        "Switching routing to target server",
      );

      const bumpedEpoch = await db.transaction(async (tx) => {
        const t = tx as unknown as HostingPanelDatabase;
        const ensured = await ensureSiteHostAllocationTransactional(t, {
          hostId: payload.targetHostId,
          organizationId: payload.organizationId,
          requireWorkerRole: true,
        });
        const [updatedSite] = await tx
          .update(sites)
          .set({
            hostAllocationId: ensured.allocation.id,
            status: payload.previousSiteStatus === "degraded" ? "degraded" : "ready",
            fencingEpoch: sql`${sites.fencingEpoch} + 1`,
            updatedAt: new Date(),
          })
          .where(eq(sites.id, payload.siteId))
          .returning({ fencingEpoch: sites.fencingEpoch });
        const [manualDomain] = await tx
          .select({ id: domains.id })
          .from(domains)
          .where(and(eq(domains.siteId, payload.siteId), eq(domains.certMode, "manual")))
          .limit(1);
        if (manualDomain) {
          await bumpTlsDesiredGeneration(t);
        }
        return updatedSite ? Number(updatedSite.fencingEpoch) : null;
      });
      cutoverCommitted = true;

      if (deployedSpec && deployedResult) {
        await recordDeployedState(db, targetExecutor, deployedSpec, deployedResult);
      }

      if (
        site.haTier === "warm-failover" &&
        targetExecutor.registerFencingLease &&
        bumpedEpoch !== null &&
        deployedSpec &&
        deployedResult !== null &&
        payload.previousDesiredStatus !== "stopped"
      ) {
        await targetExecutor
          .registerFencingLease({
            workloadId: siteFencingWorkloadId(payload.siteId),
            replicaId: siteFencingReplicaId(payload.siteId, payload.targetHostId),
            containerNames: [deployedSpec.containerName || sanitizeContainerIdentifier(serviceInstanceId)],
            fencingEpoch: bumpedEpoch,
            leaseTtlMs: DEFAULT_FENCING_LEASE_TTL_MS,
          })
          .catch(() => undefined);
      }

      await this.sftp?.ensureApplied(true, payload.targetHostId).catch(() => undefined);
      await this.edgeRouteReconciler?.reconcileSite(payload.siteId).catch(() => undefined);
      await this.edgeRouteReconciler?.reconcileHost(payload.sourceHostId).catch(() => undefined);
      await this.edgeRouteReconciler?.reconcileHost(payload.targetHostId).catch(() => undefined);
      await updateOpenStep(db, op.id, "switch_routing", "succeeded", "Routing switched to target server");

      // Step 6: cleanup_source (best-effort post-cutover — never fails the move)
      currentStep = "cleanup_source";
      await this.#renewLeaseOrAmbiguous(op.id);
      await updateOpenStep(
        db,
        op.id,
        "cleanup_source",
        "running",
        "Cleaning up source server",
      );

      let oldHostPurged = false;
      if (
        payload.sourceHostId !== payload.targetHostId &&
        sourceExecutor !== targetExecutor
      ) {
        oldHostPurged = await this.#cleanupHostBestEffort(
          op.id,
          payload.organizationId,
          payload.siteId,
          payload.sourceHostId,
          sourceExecutor,
          { reconcileSftp: true, skipLocalDatabaseDrop: hasExternalDb, suffix: "mdrop" },
        );
      }

      await updateOpenStep(
        db,
        op.id,
        "cleanup_source",
        "succeeded",
        oldHostPurged ? "Source server cleaned up" : "Site moved; source cleanup pending",
      );

      await settleOperation(db, op.id, { status: "succeeded" }, async (tx) => {
        await appendAuditEvent(tx, {
          actorId: payload.actorId,
          actorType: "system",
          organizationId: payload.organizationId,
          action: "admin.site.move.finished",
          targetType: "site",
          targetId: payload.siteId,
          details: {
            operationId: op.id,
            sourceHostId: payload.sourceHostId,
            targetHostId: payload.targetHostId,
            backupTargetId: payload.backupTargetId,
            oldHostPurged,
          },
        });
      });
    } catch (err) {
      // Never roll back after cutover committed, and leave ambiguous outcomes to recover().
      if (cutoverCommitted) {
        if (isAmbiguousMoveError(err)) {
          throw err;
        }
        throw new ControlPlaneError(
          "OPERATION_AMBIGUOUS",
          "Site move cutover committed before post-cutover finalization failed.",
        );
      }
      if (isAmbiguousMoveError(err)) {
        throw err;
      }

      if (backupRowId && backupCopyId && !backupCopySettled) {
        const problem: BackupProblem =
          extractKnownErrorCode(err) === "RESOURCE_LOCKED" ? "site_busy" : "other";
        await settleSiteBackupCopy(db, backupCopyId, { status: "failed", problem }).catch(
          () => undefined,
        );
        await settleSiteBackupAggregate(db, backupRowId).catch(() => undefined);
      }

      if (
        targetTouched &&
        payload.sourceHostId !== payload.targetHostId &&
        targetExecutor &&
        targetExecutor !== sourceExecutor
      ) {
        await this.#cleanupHostBestEffort(
          op.id,
          payload.organizationId,
          payload.siteId,
          payload.targetHostId,
          targetExecutor,
          {
            reconcileSftp: false,
            releaseUpstreamPort: targetUpstreamPortAllocated,
            skipLocalDatabaseDrop: hasExternalDb,
            suffix: "mrb",
          },
        );
      }

      if (sourceStopped && sourceExecutor && primarySvcId) {
        await this.#restartSourceBestEffort(
          payload.organizationId,
          payload.siteId,
          primarySvcId,
          sourceExecutor,
        );
      }

      await db
        .update(sites)
        .set({ status: payload.previousSiteStatus, updatedAt: new Date() })
        .where(eq(sites.id, payload.siteId))
        .catch(() => undefined);

      await this.edgeRouteReconciler?.reconcileSite(payload.siteId).catch(() => undefined);

      const errorCode = extractKnownErrorCode(err) ?? "INTERNAL_ERROR";
      const safeReason =
        err instanceof ControlPlaneError
          ? redactSensitiveString(err.message)
          : "Site move failed before cutover.";

      await this.#failRemainingSteps(db, op.id, currentStep, safeReason);

      await settleOperation(
        db,
        op.id,
        { status: "failed", errorCode, errorMessage: safeReason },
        async (tx) => {
          await appendAuditEvent(tx, {
            actorId: payload.actorId,
            actorType: "system",
            organizationId: payload.organizationId,
            action: "admin.site.move.rolled_back",
            targetType: "site",
            targetId: payload.siteId,
            details: {
              operationId: op.id,
              sourceHostId: payload.sourceHostId,
              targetHostId: payload.targetHostId,
              reason: safeReason,
            },
          });
        },
      );

      throw err;
    }
  }

  /**
   * Read-only recovery check for an interrupted `site.move`: settles cleanly when cutover
   * already committed in DB, otherwise returns `"unconfirmed"` without replaying mutations.
   */
  public async recover(
    op: SiteMoveOperationRef,
    payload?: SiteMoveOutboxPayload,
    _reads?: RecoveryReadBound,
  ): Promise<RecoveryOutcome> {
    const db = this.dbClient.db;
    const targetHostId = payload?.targetHostId ?? op.targetHostId ?? null;

    const [site] = await db
      .select({
        id: sites.id,
        organizationId: sites.organizationId,
        status: sites.status,
      })
      .from(sites)
      .where(eq(sites.id, op.resourceId))
      .limit(1);

    const currentHost = site ? await findSiteHostInfo(db, site.id) : null;
    if (site && targetHostId && currentHost?.hostId === targetHostId) {
      const settledStatus: SiteStatus =
        payload?.previousSiteStatus === "degraded" ? "degraded" : "ready";
      const now = new Date();

      await settleOperation(db, op.id, { status: "succeeded" }, async (tx) => {
        if (site.status === "maintenance") {
          await tx
            .update(sites)
            .set({ status: settledStatus, updatedAt: now })
            .where(eq(sites.id, site.id));
        }
        await settleOpenMoveBackups(tx, op.id, now);
        await updateOpenStep(tx, op.id, "switch_routing", "succeeded", "Routing switched to target server");
        await updateOpenStep(tx, op.id, "cleanup_source", "succeeded", "Site moved; source cleanup pending");
        await appendAuditEvent(tx, {
          actorId: payload?.actorId ?? null,
          actorType: "system",
          organizationId: site.organizationId,
          action: "admin.site.move.finished",
          targetType: "site",
          targetId: site.id,
          details: {
            operationId: op.id,
            sourceHostId: payload?.sourceHostId ?? null,
            targetHostId,
            backupTargetId: payload?.backupTargetId ?? null,
            oldHostPurged: false,
            recovered: true,
          },
        });
      });

      await this.edgeRouteReconciler?.reconcileSite(site.id).catch(() => undefined);
      return "settled";
    }

    await settleOpenMoveBackups(db, op.id, new Date());
    return "unconfirmed";
  }

  async #resolveHostExecutor(hostId: string): Promise<DockerExecutorPort> {
    if (!this.nodeRouter) {
      return this.dockerExecutor;
    }
    const resolved = await this.nodeRouter.resolveHostExecutor(hostId);
    return resolved.executor;
  }

  async #pollJobStatus(
    operationId: string,
    jobId: string,
    initial: BackupJobStatus,
    executor: DockerExecutorPort,
  ): Promise<BackupJobStatus> {
    let statusRes = initial;
    let pollErrorSinceMs: number | null = null;
    let firstPoll = true;
    const startedMs = Date.now();

    while (statusRes.state === "running") {
      await this.#renewLeaseOrAmbiguous(operationId);
      if (!firstPoll && this.pollMs > 0) {
        await this.#delay(this.pollMs);
        await this.#renewLeaseOrAmbiguous(operationId);
      }
      firstPoll = false;

      try {
        statusRes = await executor.backups({ action: "status", jobId });
        pollErrorSinceMs = null;
      } catch {
        const nowMs = Date.now();
        pollErrorSinceMs ??= nowMs;
        if (nowMs - pollErrorSinceMs >= this.pollGiveUpMs) {
          throw new ControlPlaneError(
            "OPERATION_AMBIGUOUS",
            "Backup status polling timed out while executor was unreachable.",
          );
        }
        if (this.pollMs <= 0) {
          await this.#delay(1);
        }
      }

      if (statusRes.state === "running" && Date.now() - startedMs >= this.pollDeadlineMs) {
        throw new ControlPlaneError(
          "OPERATION_AMBIGUOUS",
          "Backup job is still running past the poll deadline.",
        );
      }
    }

    return statusRes;
  }

  async #cleanupHostBestEffort(
    operationId: string,
    organizationId: string,
    siteId: string,
    hostId: string,
    executor: DockerExecutorPort,
    opts: {
      readonly reconcileSftp: boolean;
      readonly releaseUpstreamPort?: boolean;
      readonly skipLocalDatabaseDrop?: boolean;
      readonly suffix: string;
    },
  ): Promise<boolean> {
    const db = this.dbClient.db;
    let remotePurged: boolean;
    try {
      await executor.releaseFencingLease?.(siteFencingWorkloadId(siteId)).catch(() => undefined);

      if (opts.reconcileSftp && this.sftp) {
        await this.sftp.ensureApplied(true, hostId);
      }

      const services = await db
        .select({ id: serviceInstances.id })
        .from(serviceInstances)
        .where(eq(serviceInstances.siteId, siteId));
      for (const svc of services) {
        await executor.deleteService(svc.id);
      }

      if (!opts.skipLocalDatabaseDrop) {
        const siteDbs = await listSiteDatabases(db, { organizationId, siteId });
        for (const [i, siteDb] of siteDbs.entries()) {
          await executor.runSiteJob({
            jobId: `job_${operationId.replace(/^op_/, "")}_${opts.suffix}${String(i)}`,
            kind: "db.drop",
            siteId,
            organizationId,
            params: { dbName: siteDb.dbName, dbUser: siteDb.dbUser },
          });
        }

        try {
          await executor.siteDatabases({ siteId, op: "dropAll" });
        } catch (err) {
          if ((err as { code?: unknown } | null)?.code !== "NOT_SUPPORTED") {
            throw err;
          }
        }
      }

      await executor.purgeSite(siteId);
      remotePurged = true;
    } catch {
      remotePurged = false;
    }

    // Release DB upstream port reservations independently so executor failures never leak ports.
    if (opts.releaseUpstreamPort !== false) {
      try {
        await releaseHostUpstreamPortsForWorkload(db, "site", siteId, hostId);
      } catch {
        // Best-effort DB port release; never block rollback or post-cutover cleanup.
      }
    }
    return remotePurged;
  }

  async #restartSourceBestEffort(
    organizationId: string,
    siteId: string,
    serviceInstanceId: string,
    sourceExecutor: DockerExecutorPort,
  ): Promise<void> {
    try {
      const db = this.dbClient.db;
      const [svc] = await db
        .select({ currentRevisionId: serviceInstances.currentRevisionId })
        .from(serviceInstances)
        .where(eq(serviceInstances.id, serviceInstanceId))
        .limit(1);
      const [rev] = svc?.currentRevisionId
        ? await db
            .select({ secretRefs: stackRevisions.secretRefs })
            .from(stackRevisions)
            .where(eq(stackRevisions.id, svc.currentRevisionId))
            .limit(1)
        : [undefined];
      const revisionSecrets = rev
        ? await resolveRevisionSecrets(db, this.config, {
            organizationId,
            siteId,
            secretRefs: (rev.secretRefs ?? {}) as Record<string, string>,
          }).catch(() => undefined)
        : undefined;
      const boundEnv = await this.managedServices
        ?.resolveSiteBoundServiceEnv(siteId)
        .catch(() => undefined);
      const secrets =
        boundEnv && Object.keys(boundEnv.envSecrets).length > 0
          ? Object.freeze({ ...(revisionSecrets ?? {}), ...boundEnv.envSecrets })
          : revisionSecrets;
      if (secrets && Object.keys(secrets).length > 0) {
        await sourceExecutor.restartService(serviceInstanceId, secrets);
      } else {
        await sourceExecutor.restartService(serviceInstanceId);
      }
    } catch {
      // Best-effort source restart on pre-cutover rollback.
    }
  }

  async #failRemainingSteps(
    db: HostingPanelDatabase,
    operationId: string,
    failedStep: SiteMoveStepKey,
    reason: string,
  ): Promise<void> {
    const existingSteps = await db
      .select({ key: operationSteps.key, status: operationSteps.status })
      .from(operationSteps)
      .where(eq(operationSteps.operationId, operationId))
      .orderBy(asc(operationSteps.id));

    for (const step of existingSteps) {
      if (isTerminalStepStatus(step.status)) continue;
      if (step.key === failedStep || step.status === "running") {
        await updateOpenStep(db, operationId, step.key, "failed", reason);
      } else {
        await updateOpenStep(db, operationId, step.key, "skipped", "Skipped because move rolled back");
      }
    }
    // Keep SITE_MOVE_STEPS referenced for callers inspecting the canonical order.
    if (existingSteps.length === 0 && SITE_MOVE_STEPS.includes(failedStep)) {
      await updateOpenStep(db, operationId, failedStep, "failed", reason);
    }
  }

  async #renewLeaseOrAmbiguous(operationId: string): Promise<void> {
    try {
      await renewOperationLease(this.dbClient.db, operationId, this.leaseMs);
    } catch {
      throw new ControlPlaneError(
        "OPERATION_AMBIGUOUS",
        "Could not renew site move operation lease while polling.",
      );
    }
  }

  #delay(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
}
