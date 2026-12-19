import { createHash } from "node:crypto";
import { Inject, Injectable, Optional } from "@nestjs/common";
import {
  redactSensitiveString,
  type BackupJobStatus,
  type BackupRepoKeyScope,
  type ServiceDesiredStatus,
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
  listSiteDatabases,
  operationSteps,
  operations,
  releaseHostUpstreamPortsForWorkload,
  renewOperationLease,
  resolveDecryptedSecretRefs,
  resolveDispatchTarget,
  serviceInstances,
  settleOperation,
  sites,
  sql,
  type DatabaseClient,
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
import { SiteSftpService } from "./site-sftp.service.js";

export const SITE_FAILOVER_RESTORE_STEPS = [
  "validate_spec",
  "restore_target",
  "start_target",
  "switch_routing",
  "cleanup_ports",
] as const;

export type SiteFailoverRestoreStepKey = (typeof SITE_FAILOVER_RESTORE_STEPS)[number];

export const SITE_FAILOVER_RESTORE_STEP_DEFS: readonly {
  readonly key: SiteFailoverRestoreStepKey;
  readonly label: string;
}[] = [
  { key: "validate_spec", label: "Check failover restore requirements" },
  { key: "restore_target", label: "Restore latest S3 snapshot on target server" },
  { key: "start_target", label: "Start site on target server" },
  { key: "switch_routing", label: "Switch routing to target server" },
  { key: "cleanup_ports", label: "Release dead source server port reservations" },
];

export interface SiteFailoverRestoreOutboxPayload {
  readonly siteId: string;
  readonly organizationId: string;
  readonly sourceHostId: string;
  readonly targetHostId: string;
  readonly backupId: string;
  readonly copyId: string;
  readonly backupTargetId: string;
  readonly snapshotId: string;
  readonly backupKeyVersion: number | null;
  readonly backupKeyOrganizationId: string | null;
  readonly previousDesiredStatus: ServiceDesiredStatus;
  readonly expectedFencingEpoch: number;
}

export type SiteFailoverRestoreOperationRef = Pick<
  typeof operations.$inferSelect,
  "id" | "organizationId" | "kind" | "resourceId"
> & {
  readonly targetHostId?: string | null;
};

function derivedJobId(operationId: string, phase: "restore"): string {
  const digest = createHash("sha256").update(`${operationId}:${phase}`).digest("hex").slice(0, 32);
  return `op_${digest}`;
}

function isAmbiguousFailoverError(err: unknown): boolean {
  return isAmbiguousFailure(err) || isAmbiguousError(err);
}

/**
 * Restores a warm-failover site onto a surviving worker host from its latest succeeded S3 copy
 * without ever contacting the dead source host.
 */
@Injectable()
export class SiteFailoverRestoreApplier {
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

  /** Executes a queued `site.failover_restore` operation strictly against the surviving target host. */
  public async apply(
    op: SiteFailoverRestoreOperationRef,
    payload: SiteFailoverRestoreOutboxPayload,
  ): Promise<void> {
    const db = this.dbClient.db;
    const restoreJobId = derivedJobId(op.id, "restore");

    let cutoverCommitted = false;
    let targetTouched = false;
    let targetUpstreamPortAllocated = false;
    let hasExternalDb = false;
    let currentStep: SiteFailoverRestoreStepKey = "validate_spec";
    let targetExecutor: DockerExecutorPort | null = null;
    let deployedSpec: Awaited<ReturnType<typeof buildApprovedServiceSpec>> | null = null;
    let deployedResult: Awaited<ReturnType<DockerExecutorPort["deployService"]>> | null = null;
    let promotedFencingEpoch: number | null = null;

    try {
      // Step 1: validate_spec (never resolve or contact sourceHostId; it is offline)
      currentStep = "validate_spec";
      await this.#renewLeaseOrAmbiguous(op.id);
      await updateOpenStep(
        db,
        op.id,
        "validate_spec",
        "running",
        "Checking failover restore requirements",
      );

      const [site] = await db
        .select()
        .from(sites)
        .where(eq(sites.id, payload.siteId))
        .limit(1);
      if (!site) {
        throw new ControlPlaneError("NOT_FOUND", "Site not found for failover restore.");
      }

      const siteType = findApiSiteType(site.siteType);
      if (!siteType) {
        throw new ControlPlaneError("NOT_FOUND", "Site type is not supported for failover restore.");
      }
      const siteTypeKey = siteType.definition.key as SiteTypeKey;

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
        throw new ControlPlaneError(
          "HOST_POLICY_DENIED",
          "Target server is not eligible for failover restore.",
        );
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
        throw new ControlPlaneError(
          "VALIDATION_ERROR",
          "Selected S3 backup target is not available for failover restore.",
        );
      }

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
      if (!primaryService) {
        throw new ControlPlaneError(
          "NOT_FOUND",
          "Site service instance was not found for failover restore.",
        );
      }
      const serviceInstanceId = primaryService.id;

      targetExecutor = await this.#resolveHostExecutor(payload.targetHostId);
      await updateOpenStep(
        db,
        op.id,
        "validate_spec",
        "succeeded",
        "Failover restore requirements checked",
      );

      // Step 2: restore_target
      currentStep = "restore_target";
      await this.#renewLeaseOrAmbiguous(op.id);
      await updateOpenStep(
        db,
        op.id,
        "restore_target",
        "running",
        "Restoring snapshot on target server",
      );

      const dispatchTarget = await resolveDispatchTarget(
        db,
        this.config.secretsMasterKey,
        payload.backupTargetId,
      );
      if (!dispatchTarget) {
        throw new ControlPlaneError(
          "VALIDATION_ERROR",
          "Selected S3 backup target is not configured for failover restore.",
        );
      }

      let tenantKeyFields:
        | { readonly backupKeyOverride: string; readonly repoKeyScope: BackupRepoKeyScope }
        | undefined;
      if (payload.backupKeyOrganizationId !== null || payload.backupKeyVersion !== null) {
        if (!payload.backupKeyOrganizationId || payload.backupKeyVersion === null) {
          throw new ControlPlaneError(
            "VALIDATION_ERROR",
            "Backup encryption key metadata is incomplete for failover restore.",
          );
        }
        // Fail closed when a copy was encrypted with a per-tenant key and the key service is unavailable.
        if (!this.tenantBackupKeys) {
          throw new ControlPlaneError(
            "INTERNAL_ERROR",
            "Tenant backup key service is unavailable for failover restore.",
          );
        }
        const keyRec = await this.tenantBackupKeys.resolveDecryptedTenantBackupKeyByVersion(
          payload.backupKeyOrganizationId,
          payload.backupKeyVersion,
          { allowDeletedOrganization: true },
        );
        tenantKeyFields = {
          backupKeyOverride: keyRec.backupKey,
          repoKeyScope: {
            organizationId: payload.backupKeyOrganizationId,
            keyVersion: keyRec.keyVersion,
          },
        };
      }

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
          jobId: `job_${op.id.replace(/^op_/, "")}_fodb`,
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
        jobId: restoreJobId,
        siteId: site.id,
        serviceInstanceId,
        siteType: siteTypeKey,
        target: dispatchTarget,
        snapshotId: payload.snapshotId,
        ...(createVolume ? { createVolume: true as const } : {}),
        ...(tenantKeyFields ?? {}),
      });

      const restoreStatus = await this.#pollJobStatus(
        op.id,
        restoreJobId,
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
          jobId: `job_${op.id.replace(/^op_/, "")}_fodbpw`,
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

      await updateOpenStep(
        db,
        op.id,
        "restore_target",
        "succeeded",
        "Snapshot restored on target server",
      );

      // Step 3: start_target
      currentStep = "start_target";
      await this.#renewLeaseOrAmbiguous(op.id);
      await updateOpenStep(
        db,
        op.id,
        "start_target",
        "running",
        "Starting site on target server",
      );

      if (payload.previousDesiredStatus !== "stopped") {
        const baseSpec = await buildApprovedServiceSpec(db, this.config, {
          organizationId: payload.organizationId,
          serviceInstanceId,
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
        await updateOpenStep(
          db,
          op.id,
          "start_target",
          "succeeded",
          "Site started on target server",
        );
      } else {
        await updateOpenStep(
          db,
          op.id,
          "start_target",
          "skipped",
          "Site was stopped; left stopped on target server",
        );
      }

      // Step 4: switch_routing (atomic cutover)
      currentStep = "switch_routing";
      await this.#renewLeaseOrAmbiguous(op.id);
      await updateOpenStep(
        db,
        op.id,
        "switch_routing",
        "running",
        "Switching routing to target server",
      );

      promotedFencingEpoch = await db.transaction(async (tx) => {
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
            status: "ready",
            fencingEpoch: sql`GREATEST(${sites.fencingEpoch}, ${payload.expectedFencingEpoch}) + 1`,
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
        return updatedSite ? Number(updatedSite.fencingEpoch) : payload.expectedFencingEpoch + 1;
      });
      cutoverCommitted = true;

      // Record deployed state strictly after cutover commits so target never overwrites dead source observation pre-cutover.
      if (deployedSpec && deployedResult) {
        await recordDeployedState(db, targetExecutor, deployedSpec, deployedResult);
      }

      if (
        site.haTier === "warm-failover" &&
        targetExecutor.registerFencingLease &&
        promotedFencingEpoch !== null &&
        deployedSpec &&
        deployedResult !== null &&
        payload.previousDesiredStatus !== "stopped"
      ) {
        await targetExecutor
          .registerFencingLease({
            workloadId: siteFencingWorkloadId(payload.siteId),
            replicaId: siteFencingReplicaId(payload.siteId, payload.targetHostId),
            containerNames: [deployedSpec.containerName || sanitizeContainerIdentifier(serviceInstanceId)],
            fencingEpoch: promotedFencingEpoch,
            leaseTtlMs: DEFAULT_FENCING_LEASE_TTL_MS,
          })
          .catch(() => undefined);
      }

      await this.sftp?.ensureApplied(true, payload.targetHostId).catch(() => undefined);
      await this.edgeRouteReconciler?.reconcileSite(payload.siteId).catch(() => undefined);
      await this.edgeRouteReconciler?.reconcileHost(payload.sourceHostId).catch(() => undefined);
      await this.edgeRouteReconciler?.reconcileHost(payload.targetHostId).catch(() => undefined);
      await updateOpenStep(
        db,
        op.id,
        "switch_routing",
        "succeeded",
        "Routing switched to target server",
      );

      // Step 5: cleanup_ports (pure DB operation, never contacts dead source host, never fails the failover)
      currentStep = "cleanup_ports";
      await this.#renewLeaseOrAmbiguous(op.id);
      await updateOpenStep(
        db,
        op.id,
        "cleanup_ports",
        "running",
        "Releasing dead source server port reservations",
      );

      if (payload.sourceHostId !== payload.targetHostId) {
        await releaseHostUpstreamPortsForWorkload(
          db,
          "site",
          payload.siteId,
          payload.sourceHostId,
        ).catch(() => undefined);
      }

      await updateOpenStep(
        db,
        op.id,
        "cleanup_ports",
        "succeeded",
        "Dead source port reservations released",
      );

      await settleOperation(db, op.id, { status: "succeeded" }, async (tx) => {
        await appendAuditEvent(tx, {
          actorId: null,
          actorType: "system",
          organizationId: payload.organizationId,
          action: "admin.site.failover_restore.finished",
          targetType: "site",
          targetId: payload.siteId,
          details: {
            operationId: op.id,
            sourceHostId: payload.sourceHostId,
            targetHostId: payload.targetHostId,
            backupId: payload.backupId,
            copyId: payload.copyId,
            backupTargetId: payload.backupTargetId,
            fencingEpoch: promotedFencingEpoch,
          },
        });
      });
    } catch (err) {
      // Never mark a committed failover failed; defer finalization to recover().
      if (cutoverCommitted) {
        if (isAmbiguousFailoverError(err)) {
          throw err;
        }
        throw new ControlPlaneError(
          "OPERATION_AMBIGUOUS",
          "Site failover restore cutover committed before post-cutover finalization failed.",
        );
      }
      if (isAmbiguousFailoverError(err)) {
        throw err;
      }

      if (targetTouched && payload.sourceHostId !== payload.targetHostId && targetExecutor) {
        await this.#cleanupTargetBestEffort(
          op.id,
          payload.organizationId,
          payload.siteId,
          payload.targetHostId,
          targetExecutor,
          targetUpstreamPortAllocated,
          hasExternalDb,
        );
      }

      await db
        .update(sites)
        .set({ status: "degraded", updatedAt: new Date() })
        .where(eq(sites.id, payload.siteId))
        .catch(() => undefined);

      await this.edgeRouteReconciler?.reconcileSite(payload.siteId).catch(() => undefined);

      const errorCode = extractKnownErrorCode(err) ?? "INTERNAL_ERROR";
      const safeReason =
        err instanceof ControlPlaneError
          ? redactSensitiveString(err.message)
          : "Site failover restore failed before cutover.";

      await this.#failRemainingSteps(db, op.id, currentStep, safeReason);

      await settleOperation(
        db,
        op.id,
        { status: "failed", errorCode, errorMessage: safeReason },
        async (tx) => {
          await appendAuditEvent(tx, {
            actorId: null,
            actorType: "system",
            organizationId: payload.organizationId,
            action: "admin.site.failover_restore.failed",
            targetType: "site",
            targetId: payload.siteId,
            details: {
              operationId: op.id,
              sourceHostId: payload.sourceHostId,
              targetHostId: payload.targetHostId,
              backupId: payload.backupId,
              copyId: payload.copyId,
              backupTargetId: payload.backupTargetId,
              reason: safeReason,
            },
          });
        },
      );

      throw err;
    }
  }

  /**
   * Read-only recovery check for an interrupted `site.failover_restore`: settles cleanly when cutover
   * already committed on `targetHostId`, otherwise returns `"unconfirmed"` without replaying mutations.
   */
  public async recover(
    op: SiteFailoverRestoreOperationRef,
    payload?: SiteFailoverRestoreOutboxPayload,
    _reads?: RecoveryReadBound,
  ): Promise<RecoveryOutcome> {
    const db = this.dbClient.db;
    const targetHostId = payload?.targetHostId ?? op.targetHostId ?? null;
    const sourceHostId = payload?.sourceHostId ?? null;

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
      const now = new Date();
      await settleOperation(db, op.id, { status: "succeeded" }, async (tx) => {
        if (site.status === "maintenance") {
          await tx
            .update(sites)
            .set({ status: "ready", updatedAt: now })
            .where(eq(sites.id, site.id));
        }
        if (sourceHostId && sourceHostId !== targetHostId) {
          await releaseHostUpstreamPortsForWorkload(tx, "site", site.id, sourceHostId);
        }
        await updateOpenStep(
          tx,
          op.id,
          "switch_routing",
          "succeeded",
          "Routing switched to target server",
        );
        await updateOpenStep(
          tx,
          op.id,
          "cleanup_ports",
          "succeeded",
          "Dead source port reservations released",
        );
        await appendAuditEvent(tx, {
          actorId: null,
          actorType: "system",
          organizationId: site.organizationId,
          action: "admin.site.failover_restore.finished",
          targetType: "site",
          targetId: site.id,
          details: {
            operationId: op.id,
            sourceHostId,
            targetHostId,
            backupId: payload?.backupId ?? null,
            copyId: payload?.copyId ?? null,
            backupTargetId: payload?.backupTargetId ?? null,
            recovered: true,
          },
        });
      });

      await this.sftp?.ensureApplied(true, targetHostId).catch(() => undefined);
      await this.edgeRouteReconciler?.reconcileSite(site.id).catch(() => undefined);
      if (sourceHostId) {
        await this.edgeRouteReconciler?.reconcileHost(sourceHostId).catch(() => undefined);
      }
      await this.edgeRouteReconciler?.reconcileHost(targetHostId).catch(() => undefined);
      return "settled";
    }

    return "unconfirmed";
  }

  async #resolveHostExecutor(hostId: string): Promise<DockerExecutorPort> {
    if (!this.nodeRouter) {
      return this.dockerExecutor;
    }
    const resolved = await this.nodeRouter.resolveHostExecutor(hostId, {
      requireAvailable: true,
    });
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

  async #cleanupTargetBestEffort(
    operationId: string,
    organizationId: string,
    siteId: string,
    targetHostId: string,
    targetExecutor: DockerExecutorPort,
    releaseUpstreamPort: boolean,
    hasExternalDb: boolean,
  ): Promise<void> {
    const db = this.dbClient.db;
    const services = await db
      .select({ id: serviceInstances.id })
      .from(serviceInstances)
      .where(eq(serviceInstances.siteId, siteId))
      .catch(() => []);

    for (const svc of services) {
      await targetExecutor.deleteService(svc.id).catch(() => undefined);
    }

    if (!hasExternalDb) {
      const siteDbs = await listSiteDatabases(db, { organizationId, siteId }).catch(() => []);
      for (const [i, siteDb] of siteDbs.entries()) {
        await targetExecutor
          .runSiteJob({
            jobId: `job_${operationId.replace(/^op_/, "")}_forb${String(i)}`,
            kind: "db.drop",
            siteId,
            organizationId,
            params: { dbName: siteDb.dbName, dbUser: siteDb.dbUser },
          })
          .catch(() => undefined);
      }

      await targetExecutor.siteDatabases({ siteId, op: "dropAll" }).catch(() => undefined);
    }
    await targetExecutor.purgeSite(siteId).catch(() => undefined);

    if (releaseUpstreamPort) {
      await releaseHostUpstreamPortsForWorkload(db, "site", siteId, targetHostId).catch(
        () => undefined,
      );
    }
  }

  async #failRemainingSteps(
    db: HostingPanelDatabase,
    operationId: string,
    failedStep: SiteFailoverRestoreStepKey,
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
        await updateOpenStep(
          db,
          operationId,
          step.key,
          "skipped",
          "Skipped because failover restore failed",
        );
      }
    }
    if (existingSteps.length === 0 && SITE_FAILOVER_RESTORE_STEPS.includes(failedStep)) {
      await updateOpenStep(db, operationId, failedStep, "failed", reason);
    }
  }

  async #renewLeaseOrAmbiguous(operationId: string): Promise<void> {
    try {
      await renewOperationLease(this.dbClient.db, operationId, this.leaseMs);
    } catch {
      throw new ControlPlaneError(
        "OPERATION_AMBIGUOUS",
        "Could not renew site failover restore operation lease while polling.",
      );
    }
  }

  #delay(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
}
