import { createHash } from "node:crypto";
import { Inject, Injectable, Optional } from "@nestjs/common";
import {
  ConfigureSiteAvailabilityInputSchema,
  ManagedServiceDtoSchema,
  MoveSiteInputSchema,
  PLATFORM_OPS_ORG_ID,
  SiteAvailabilityDtoSchema,
  isPrivateWireguardIpv4,
  type ErrorCode,
  type ServiceDesiredStatus,
  type SiteAvailabilityDto,
  type SiteAvailabilityS3TargetDto,
  type SiteAvailabilityTargetHostDto,
  type SiteMoveAcceptedDto,
  type SiteStatus,
} from "@hosting-panel/contracts";
import {
  allocateHostUpstreamPort,
  and,
  appendAuditEvent,
  asc,
  backupTargets,
  enqueueOperationTransactional,
  eq,
  faultDomains,
  hostAllocations,
  hostUpstreamPorts,
  hosts,
  isNull,
  isSnapshotSharedReady,
  listManagedServices,
  listSiteManagedServiceBindings,
  listSiteReplicas,
  nodePools,
  operations,
  organizations,
  outboxEvents,
  releaseHostUpstreamPortsForWorkload,
  replaceSiteReplicas,
  serviceInstances,
  sites,
  sql,
  toManagedServiceDto,
  updateSiteAvailabilityTransactional,
  type DatabaseClient,
  type DatabaseExecutor,
  type HostingPanelDatabase,
  type HostingPanelTransaction,
} from "@hosting-panel/database";
import type {
  ApprovedServiceSpec,
  DockerExecutionResult,
  DockerExecutorPort,
} from "@hosting-panel/executor-contracts";
import {
  evaluateHostAllocationAdmission,
  evaluateSiteWarmFailoverPolicy,
  selectDrainTargetHost,
  type DrainTargetHostCandidate,
  type SiteWarmFailoverPolicyReason,
} from "@hosting-panel/policy-engine";
import { BACKUP_LEASE_MS } from "../backups/site-backups-applier.js";
import { ControlPlaneError } from "../common/control-plane.error.js";
import { EdgeRouteReconcilerService } from "../edge/edge-route-reconciler.service.js";
import { siteFencingWorkloadId } from "../ha/ha-helpers.js";
import { ManagedServicesService } from "../ha/managed-services.service.js";
import { NodeRouterService } from "../nodes/node-router.service.js";
import { buildApprovedServiceSpec, recordDeployedState } from "../runtime/service-spec.js";
import { findApiSiteType } from "../site-types/index.js";
import {
  CONTROL_PLANE_CONFIG_TOKEN,
  DATABASE_CLIENT_TOKEN,
  DOCKER_EXECUTOR_TOKEN,
  type ControlPlaneRuntimeConfig,
} from "../tokens.js";
import { assertNoDeleteAsked } from "./delete-requested.js";

export const SITE_MOVE_STEPS = [
  "validate_spec",
  "freeze_and_snapshot",
  "restore_target",
  "start_target",
  "switch_routing",
  "cleanup_source",
] as const;

export type SiteMoveStepKey = (typeof SITE_MOVE_STEPS)[number];

export const SITE_MOVE_STEP_DEFS: readonly {
  readonly key: SiteMoveStepKey;
  readonly label: string;
}[] = [
  { key: "validate_spec", label: "Check move requirements" },
  { key: "freeze_and_snapshot", label: "Freeze site and snapshot to S3" },
  { key: "restore_target", label: "Restore snapshot on target server" },
  { key: "start_target", label: "Start site on target server" },
  { key: "switch_routing", label: "Switch routing to target server" },
  { key: "cleanup_source", label: "Clean up source server" },
];

export interface SiteMoveOutboxPayload {
  readonly siteId: string;
  readonly organizationId: string;
  readonly sourceHostId: string;
  readonly targetHostId: string;
  readonly backupTargetId: string;
  readonly previousSiteStatus: SiteStatus;
  readonly previousDesiredStatus: ServiceDesiredStatus;
  readonly actorId: string | null;
}

const MOVABLE_SITE_STATUSES: ReadonlySet<SiteStatus> = new Set([
  "ready",
  "degraded",
  "stopped",
]);

function computeSiteMoveRequestHash(
  siteId: string,
  targetHostId: string,
  backupTargetId: string | null,
): string {
  return createHash("sha256")
    .update(JSON.stringify({ siteId, targetHostId, backupTargetId }))
    .digest("hex");
}

function fieldForPolicyReason(reason: SiteWarmFailoverPolicyReason): string {
  switch (reason) {
    case "invalid_warm_failover_interval":
      return "warmFailoverIntervalMinutes";
    case "warm_failover_s3_target_required":
    case "warm_failover_same_fault_domain":
      return "warmFailoverTargetId";
    case "active_active_requires_external_services":
    case "active_active_insufficient_healthy_nodes":
    case "active_active_insufficient_fault_domains":
    case "warm_failover_insufficient_healthy_nodes":
      return "haTier";
  }
}

function hostError(
  code: ErrorCode,
  field: string,
  reason: string,
  message: string,
  options?: { readonly retryable?: boolean },
): ControlPlaneError {
  return new ControlPlaneError(code, message, {
    ...(options?.retryable !== undefined ? { retryable: options.retryable } : {}),
    details: [{ field, message, reason }],
  });
}

function isTunnelOfflineError(field: "sourceHostId" | "targetHostId"): ControlPlaneError {
  return hostError(
    "NODE_TUNNEL_OFFLINE",
    field,
    "node_tunnel_offline",
    "The server hosting this resource is temporarily unavailable. Try again in a moment.",
    { retryable: true },
  );
}

@Injectable()
export class SiteHaService {
  public constructor(
    @Inject(DATABASE_CLIENT_TOKEN) private readonly dbClient: DatabaseClient,
    @Optional() @Inject(NodeRouterService) private readonly nodeRouter?: NodeRouterService,
    @Optional() @Inject(ManagedServicesService) private readonly managedServices?: ManagedServicesService,
    @Optional() @Inject(EdgeRouteReconcilerService) private readonly edgeRouteReconciler?: EdgeRouteReconcilerService,
    @Optional() @Inject(DOCKER_EXECUTOR_TOKEN) private readonly dockerExecutor?: DockerExecutorPort,
    @Optional() @Inject(CONTROL_PLANE_CONFIG_TOKEN) private readonly config?: ControlPlaneRuntimeConfig,
  ) {}

  /** Returns a site's current HA tier, placement metadata, healthy worker count, and eligible move/S3 targets. */
  public async getSiteAvailability(siteId: string): Promise<SiteAvailabilityDto> {
    const db = this.dbClient.db;
    const [site] = await db.select().from(sites).where(eq(sites.id, siteId)).limit(1);
    if (!site) {
      throw new ControlPlaneError("NOT_FOUND", "Requested organization or resource was not found.");
    }
    if (!findApiSiteType(site.siteType)) {
      throw new ControlPlaneError("NOT_SUPPORTED", "This site type is not supported for move.");
    }

    const [currentHostRow] = await db
      .select({
        host: hosts,
        faultDomainName: faultDomains.name,
      })
      .from(hostAllocations)
      .innerJoin(hosts, eq(hostAllocations.hostId, hosts.id))
      .leftJoin(faultDomains, eq(hosts.faultDomainId, faultDomains.id))
      .where(eq(hostAllocations.id, site.hostAllocationId))
      .limit(1);
    const currentHost = currentHostRow?.host ?? null;

    const [warmTargetRow] = site.warmFailoverTargetId
      ? await db
          .select({ name: backupTargets.name })
          .from(backupTargets)
          .where(and(eq(backupTargets.id, site.warmFailoverTargetId), isNull(backupTargets.organizationId)))
          .limit(1)
      : [undefined];

    const [allHosts, allPools, allFaultDomains, allAllocations, s3TargetRows, bindings, replicas, orgServices] =
      await Promise.all([
        db.select().from(hosts).orderBy(asc(hosts.name), asc(hosts.id)),
        db.select().from(nodePools),
        db.select({ id: faultDomains.id, name: faultDomains.name }).from(faultDomains),
        db.select().from(hostAllocations),
        db
          .select({
            id: backupTargets.id,
            name: backupTargets.name,
            enabled: backupTargets.enabled,
            faultDomainId: backupTargets.faultDomainId,
          })
          .from(backupTargets)
          .where(
            and(
              eq(backupTargets.kind, "s3"),
              eq(backupTargets.enabled, true),
              isNull(backupTargets.archivedAt),
            ),
          )
          .orderBy(asc(backupTargets.createdAt), asc(backupTargets.id)),
        listSiteManagedServiceBindings(db, siteId),
        listSiteReplicas(db, siteId),
        listManagedServices(db, { organizationId: site.organizationId }),
      ]);

    const poolById = new Map(allPools.map((pool) => [pool.id, pool]));
    const faultDomainNameById = new Map(allFaultDomains.map((fd) => [fd.id, fd.name]));
    const allocsByHostId = new Map<string, (typeof allAllocations)[number][]>();
    for (const alloc of allAllocations) {
      const existing = allocsByHostId.get(alloc.hostId);
      if (existing) {
        existing.push(alloc);
      } else {
        allocsByHostId.set(alloc.hostId, [alloc]);
      }
    }

    const effectivePoolId = site.nodePoolId ?? currentHost?.nodePoolId ?? null;
    const effectivePool = effectivePoolId ? (poolById.get(effectivePoolId) ?? null) : null;
    const scopeHosts = effectivePoolId
      ? allHosts.filter((h) => h.nodePoolId === effectivePoolId)
      : currentHost?.clusterId
        ? allHosts.filter((h) => h.clusterId === currentHost.clusterId)
        : allHosts;

    const healthyWorkerCount = scopeHosts.filter((h) => {
      if (h.enrollmentStatus !== "enrolled" || h.status !== "ready") return false;
      if (!h.nodeRoles.includes("worker")) return false;
      const hostPool = h.nodePoolId ? (poolById.get(h.nodePoolId) ?? null) : null;
      const poolForGate = effectivePool ?? hostPool;
      if (poolForGate?.isolationPolicy === "shared" && !isSnapshotSharedReady(h.sharedReadinessSnapshot)) {
        return false;
      }
      return true;
    }).length;

    const candidateHosts = currentHost?.clusterId
      ? allHosts.filter((h) => h.clusterId === currentHost.clusterId)
      : allHosts;

    const eligibleTargetHosts: SiteAvailabilityTargetHostDto[] = [];
    for (const candidate of candidateHosts) {
      if (currentHost && candidate.id === currentHost.id) continue;
      if (site.nodePoolId !== null && candidate.nodePoolId !== site.nodePoolId) continue;
      if (candidate.enrollmentStatus !== "enrolled" || candidate.status !== "ready") continue;
      if (!candidate.nodeRoles.includes("worker")) continue;

      const hostAllocs = allocsByHostId.get(candidate.id) ?? [];
      if (!this.#isCandidateHostAdmitted(candidate, site.organizationId, hostAllocs, poolById)) {
        continue;
      }

      const tunnelConnected =
        candidate.transportMode === "local-uds"
          ? true
          : (this.nodeRouter?.isTunnelConnected(candidate.id, "docker-executor") ?? false);

      eligibleTargetHosts.push({
        hostId: candidate.id,
        name: candidate.name,
        hostname: candidate.hostname,
        faultDomainId: candidate.faultDomainId ?? null,
        faultDomainName: candidate.faultDomainId
          ? (faultDomainNameById.get(candidate.faultDomainId) ?? null)
          : null,
        nodePoolId: candidate.nodePoolId ?? null,
        hostingMode: candidate.hostingMode,
        tunnelConnected,
      });
    }

    const eligibleS3Targets: SiteAvailabilityS3TargetDto[] = s3TargetRows.map((target) => ({
      id: target.id,
      name: target.name,
      faultDomainId: target.faultDomainId ?? null,
      faultDomainName: target.faultDomainId
        ? (faultDomainNameById.get(target.faultDomainId) ?? null)
        : null,
      enabled: target.enabled,
      distinctFaultDomain: Boolean(
        target.faultDomainId && target.faultDomainId !== currentHost?.faultDomainId,
      ),
    }));

    const eligibleExternalServices = orgServices
      .filter((service) => service.mode === "external")
      .map((service) => ManagedServiceDtoSchema.parse(toManagedServiceDto(service)));

    return SiteAvailabilityDtoSchema.parse({
      siteId: site.id,
      organizationId: site.organizationId,
      clusterId: currentHost?.clusterId ?? null,
      haTier: site.haTier,
      fencingEpoch: Number(site.fencingEpoch),
      nodePoolId: site.nodePoolId ?? null,
      warmFailoverTargetId: site.warmFailoverTargetId ?? null,
      warmFailoverTargetName: warmTargetRow?.name ?? null,
      warmFailoverIntervalMinutes: site.warmFailoverIntervalMinutes ?? null,
      lastWarmSyncAt: site.lastWarmSyncAt ? site.lastWarmSyncAt.toISOString() : null,
      hostId: currentHost?.id ?? null,
      hostName: currentHost?.name ?? null,
      hostHostname: currentHost?.hostname ?? null,
      faultDomainId: currentHost?.faultDomainId ?? null,
      faultDomainName: currentHostRow?.faultDomainName ?? null,
      healthyWorkerCount,
      eligibleTargetHosts,
      eligibleS3Targets,
      bindings,
      replicas,
      eligibleExternalServices,
    });
  }

  /** Validates and persists a site's HA tier, node pool affinity, and warm-failover sync settings. */
  public async configureSiteAvailability(
    siteId: string,
    rawInput: unknown,
    actorId: string | null,
  ): Promise<SiteAvailabilityDto> {
    const parsed = ConfigureSiteAvailabilityInputSchema.safeParse(rawInput);
    if (!parsed.success) {
      throw new ControlPlaneError(
        "VALIDATION_ERROR",
        "The availability settings are invalid.",
        {
          details: parsed.error.issues.map((issue) => ({
            field: issue.path.join(".") || "body",
            reason: issue.code,
            message: issue.message,
          })),
        },
      );
    }
    const input = parsed.data;
    const db = this.dbClient.db;

    const [site] = await db.select().from(sites).where(eq(sites.id, siteId)).limit(1);
    if (!site) {
      throw new ControlPlaneError("NOT_FOUND", "Requested organization or resource was not found.");
    }
    if (!findApiSiteType(site.siteType)) {
      throw new ControlPlaneError("NOT_SUPPORTED", "This site type is not supported for move.");
    }

    const [currentHostRow] = await db
      .select({ host: hosts })
      .from(hostAllocations)
      .innerJoin(hosts, eq(hostAllocations.hostId, hosts.id))
      .where(eq(hostAllocations.id, site.hostAllocationId))
      .limit(1);
    const currentHost = currentHostRow?.host ?? null;

    if (input.nodePoolId !== undefined && input.nodePoolId !== null) {
      const [explicitPool] = await db
        .select({ id: nodePools.id, status: nodePools.status })
        .from(nodePools)
        .where(eq(nodePools.id, input.nodePoolId))
        .limit(1);
      if (!explicitPool) {
        throw hostError("NOT_FOUND", "nodePoolId", "node_pool_not_found", "The selected node pool was not found.");
      }
      if (explicitPool.status !== "active") {
        throw hostError(
          "HOST_POLICY_DENIED",
          "nodePoolId",
          "pool_not_active",
          "The selected node pool is not active for site placement.",
        );
      }
    }

    const nextNodePoolId =
      input.nodePoolId !== undefined ? input.nodePoolId : (site.nodePoolId ?? null);

    const previousHaTier = site.haTier;
    let nextWarmFailoverTargetId: string | null = null;
    let nextWarmFailoverIntervalMinutes: typeof site.warmFailoverIntervalMinutes = null;
    let activeActivePeerHost: typeof hosts.$inferSelect | null = null;
    let activeActivePrimaryPort: number | null = null;
    let activeActivePeerPort: number | null = null;
    let activeActiveHealthyWorkerCount = 0;
    let activeActiveDistinctFdCount = 0;
    let deployedPeerExecutor: DockerExecutorPort | null = null;
    let deployedPeerServiceId: string | null = null;
    let peerWasExistingReplica = false;
    let primaryExecutorForRecord: DockerExecutorPort | null = null;
    let primarySpecForRecord: ApprovedServiceSpec | null = null;
    let primaryDeployResult: DockerExecutionResult | null = null;
    const existingReplicas =
      previousHaTier === "active-active" || input.haTier === "active-active"
        ? await listSiteReplicas(db, siteId)
        : [];

    if (input.haTier === "active-active") {
      const [siteBindings, allHosts, allPools, allAllocations] = await Promise.all([
        listSiteManagedServiceBindings(db, siteId),
        db.select().from(hosts).orderBy(asc(hosts.name), asc(hosts.id)),
        db.select().from(nodePools),
        db.select().from(hostAllocations),
      ]);
      const boundExternalServiceKinds = siteBindings
        .filter((binding) => binding.managedServiceMode === "external")
        .map((binding) => binding.managedServiceKind);

      const scopePoolId = nextNodePoolId ?? currentHost?.nodePoolId ?? null;
      const poolById = new Map(allPools.map((pool) => [pool.id, pool]));
      const scopePool = scopePoolId ? (poolById.get(scopePoolId) ?? null) : null;
      const scopeHosts = scopePoolId
        ? allHosts.filter((h) => h.nodePoolId === scopePoolId)
        : currentHost?.clusterId
          ? allHosts.filter((h) => h.clusterId === currentHost.clusterId)
          : allHosts;

      const healthyWorkers = scopeHosts.filter((h) => {
        if (h.enrollmentStatus !== "enrolled" || h.status !== "ready") return false;
        if (!h.nodeRoles.includes("worker")) return false;
        if (scopePool?.isolationPolicy === "shared" && !isSnapshotSharedReady(h.sharedReadinessSnapshot)) {
          return false;
        }
        return true;
      });
      const distinctWorkerFaultDomainCount = new Set(
        healthyWorkers
          .map((h) => h.faultDomainId)
          .filter((fd): fd is string => typeof fd === "string" && fd.length > 0),
      ).size;
      activeActiveHealthyWorkerCount = healthyWorkers.length;
      activeActiveDistinctFdCount = distinctWorkerFaultDomainCount;

      const policyResult = evaluateSiteWarmFailoverPolicy({
        haTier: "active-active",
        warmFailoverIntervalMinutes: null,
        backupTargetKind: null,
        backupTargetEnabled: false,
        backupTargetFaultDomainId: null,
        primaryHostFaultDomainId: currentHost?.faultDomainId ?? null,
        healthyWorkerNodeCount: healthyWorkers.length,
        distinctWorkerFaultDomainCount,
        boundExternalServiceKinds,
      });

      if (!policyResult.allowed) {
        throw new ControlPlaneError(policyResult.errorCode, policyResult.message, {
          details: [
            {
              field: fieldForPolicyReason(policyResult.reason),
              reason: policyResult.reason,
              message: policyResult.message,
            },
          ],
        });
      }

      if (!currentHost) {
        throw hostError(
          "HOST_POLICY_DENIED",
          "haTier",
          "active_active_insufficient_healthy_nodes",
          "Active-active sites require at least 2 healthy worker nodes.",
        );
      }

      const allocsByHostId = new Map<string, (typeof allAllocations)[number][]>();
      const activeOrgIdsByHostId = new Map<string, string[]>();
      for (const alloc of allAllocations) {
        const list = allocsByHostId.get(alloc.hostId);
        if (list) {
          list.push(alloc);
        } else {
          allocsByHostId.set(alloc.hostId, [alloc]);
        }
        if (alloc.status === "active") {
          const orgList = activeOrgIdsByHostId.get(alloc.hostId);
          if (orgList) {
            orgList.push(alloc.organizationId);
          } else {
            activeOrgIdsByHostId.set(alloc.hostId, [alloc.organizationId]);
          }
        }
      }

      const poolIsolationPolicy = scopePool ? scopePool.isolationPolicy : "dedicated";
      const drainCandidates: DrainTargetHostCandidate[] = [];
      for (const candidate of scopeHosts) {
        if (candidate.id === currentHost.id) continue;
        if (candidate.enrollmentStatus !== "enrolled" || candidate.status !== "ready") continue;
        if (!candidate.nodeRoles.includes("worker")) continue;
        const hostAllocs = allocsByHostId.get(candidate.id) ?? [];
        if (!this.#isCandidateHostAdmitted(candidate, site.organizationId, hostAllocs, poolById)) {
          continue;
        }
        const hostPool = candidate.nodePoolId ? (poolById.get(candidate.nodePoolId) ?? null) : null;
        const tunnelConnected =
          candidate.transportMode === "local-uds"
            ? true
            : (this.nodeRouter?.isTunnelConnected(candidate.id, "docker-executor") ??
                Boolean(this.dockerExecutor));
        drainCandidates.push({
          hostId: candidate.id,
          faultDomainId: candidate.faultDomainId ?? null,
          status: candidate.status,
          enrollmentStatus: candidate.enrollmentStatus,
          nodeRoles: [...candidate.nodeRoles],
          sharedReadinessReady: hostPool
            ? hostPool.isolationPolicy === "shared"
              ? isSnapshotSharedReady(candidate.sharedReadinessSnapshot)
              : true
            : candidate.sharedApproved,
          freeCpuMilli: Math.max(0, candidate.totalCpuMilli),
          freeMemoryBytes: Math.max(0, Number(candidate.totalMemoryBytes) || 0),
          freeStorageBytes: Math.max(0, Number(candidate.totalStorageBytes) || 0),
          tunnelConnected,
          hostingMode: hostPool ? hostPool.isolationPolicy : candidate.hostingMode,
          dedicatedOrganizationId: hostPool?.dedicatedOrganizationId ?? null,
          activeOrganizationIds: activeOrgIdsByHostId.get(candidate.id) ?? [],
        });
      }

      const selection = selectDrainTargetHost({
        drainingHostId: currentHost.id,
        sourceFaultDomainId: currentHost.faultDomainId ?? null,
        organizationId: site.organizationId,
        poolIsolationPolicy,
        nodes: drainCandidates,
      });

      if (!selection.selected) {
        throw hostError(
          "HOST_POLICY_DENIED",
          "haTier",
          "active_active_insufficient_healthy_nodes",
          selection.reason,
        );
      }

      if (
        !currentHost.faultDomainId ||
        !selection.faultDomainId ||
        selection.faultDomainId === currentHost.faultDomainId
      ) {
        throw hostError(
          "HOST_POLICY_DENIED",
          "haTier",
          "active_active_insufficient_fault_domains",
          "Active-active sites require healthy worker servers in at least 2 distinct fault domains.",
        );
      }

      activeActivePeerHost = allHosts.find((h) => h.id === selection.hostId) ?? null;
      if (!activeActivePeerHost) {
        throw hostError(
          "HOST_POLICY_DENIED",
          "haTier",
          "active_active_insufficient_healthy_nodes",
          "No eligible secondary worker server found for active-active placement.",
        );
      }
      peerWasExistingReplica = existingReplicas.some((r) => r.hostId === activeActivePeerHost!.id);

      const [primarySvc] = await db
        .select()
        .from(serviceInstances)
        .where(eq(serviceInstances.siteId, siteId))
        .orderBy(asc(serviceInstances.createdAt), asc(serviceInstances.id))
        .limit(1);

      if (primarySvc && this.config) {
        const boundEnv = await this.managedServices?.resolveSiteBoundServiceEnv(siteId);
        // Inject external credentials strictly in memory for the deploy IPC calls; never persist or log them.
        const mergeBoundSecrets = <
          T extends { readonly resolvedSecrets?: Readonly<Record<string, string>> },
        >(
          baseSpec: T,
        ): T => {
          if (!boundEnv || Object.keys(boundEnv.envSecrets).length === 0) {
            return baseSpec;
          }
          const mergedSecrets = Object.freeze({
            ...(baseSpec.resolvedSecrets ?? {}),
            ...boundEnv.envSecrets,
          });
          return Object.freeze({ ...baseSpec, resolvedSecrets: mergedSecrets });
        };

        const primarySpec = mergeBoundSecrets(
          await buildApprovedServiceSpec(db, this.config, {
            organizationId: site.organizationId,
            serviceInstanceId: primarySvc.id,
            targetHostId: currentHost.id,
          }),
        );
        activeActivePrimaryPort = primarySpec.upstreamBind?.publishedPort ?? null;

        const peerSpec = mergeBoundSecrets(
          await buildApprovedServiceSpec(db, this.config, {
            organizationId: site.organizationId,
            serviceInstanceId: primarySvc.id,
            targetHostId: activeActivePeerHost.id,
          }),
        );
        activeActivePeerPort = peerSpec.upstreamBind?.publishedPort ?? null;

        // Deploy peer first while primary stays untouched; roll back only newly created peer replicas on failure.
        try {
          const peerExecutor = this.nodeRouter
            ? (await this.nodeRouter.resolveHostExecutor(activeActivePeerHost.id)).executor
            : this.dockerExecutor;
          if (peerExecutor) {
            await peerExecutor.deployService(peerSpec);
            deployedPeerExecutor = peerExecutor;
            deployedPeerServiceId = primarySvc.id;
          }
        } catch (err) {
          if (!peerWasExistingReplica) {
            await releaseHostUpstreamPortsForWorkload(
              db,
              "site",
              siteId,
              activeActivePeerHost.id,
            ).catch(() => undefined);
          }
          throw err;
        }

        try {
          const primaryExecutor = this.nodeRouter
            ? (await this.nodeRouter.resolveHostExecutor(currentHost.id)).executor
            : this.dockerExecutor;
          if (primaryExecutor) {
            primaryDeployResult = await primaryExecutor.deployService(primarySpec);
            primaryExecutorForRecord = primaryExecutor;
            primarySpecForRecord = primarySpec;
          }
        } catch (err) {
          if (!peerWasExistingReplica) {
            if (deployedPeerExecutor && deployedPeerServiceId) {
              try {
                await deployedPeerExecutor.deleteService(deployedPeerServiceId);
              } catch {
                // Best-effort compensating rollback; preserve the primary deploy error.
              }
            }
            await releaseHostUpstreamPortsForWorkload(
              db,
              "site",
              siteId,
              activeActivePeerHost.id,
            ).catch(() => undefined);
          }
          throw err;
        }
      } else {
        if (currentHost.wireguardIp && isPrivateWireguardIpv4(currentHost.wireguardIp)) {
          const [existingPrimaryPort] = await db
            .select({ publishedPort: hostUpstreamPorts.publishedPort })
            .from(hostUpstreamPorts)
            .where(
              and(
                eq(hostUpstreamPorts.hostId, currentHost.id),
                eq(hostUpstreamPorts.workloadKind, "site"),
                eq(hostUpstreamPorts.workloadId, siteId),
              ),
            )
            .limit(1);
          activeActivePrimaryPort =
            existingPrimaryPort?.publishedPort ??
            (
              await allocateHostUpstreamPort(db, {
                hostId: currentHost.id,
                workloadKind: "site",
                workloadId: siteId,
              })
            ).publishedPort;
        }
        if (
          activeActivePeerHost.wireguardIp &&
          isPrivateWireguardIpv4(activeActivePeerHost.wireguardIp)
        ) {
          activeActivePeerPort = (
            await allocateHostUpstreamPort(db, {
              hostId: activeActivePeerHost.id,
              workloadKind: "site",
              workloadId: siteId,
            })
          ).publishedPort;
        }
      }
    } else if (input.haTier === "warm-failover") {
      const selectedTargetId =
        input.warmFailoverTargetId !== undefined
          ? input.warmFailoverTargetId
          : site.warmFailoverTargetId;
      const selectedInterval =
        input.warmFailoverIntervalMinutes !== undefined
          ? input.warmFailoverIntervalMinutes
          : site.warmFailoverIntervalMinutes;

      const [targetRow] = selectedTargetId
        ? await db
            .select({
              id: backupTargets.id,
              kind: backupTargets.kind,
              enabled: backupTargets.enabled,
              archivedAt: backupTargets.archivedAt,
              faultDomainId: backupTargets.faultDomainId,
            })
            .from(backupTargets)
            .where(and(eq(backupTargets.id, selectedTargetId), isNull(backupTargets.organizationId)))
            .limit(1)
        : [undefined];

      const scopePoolId = nextNodePoolId ?? currentHost?.nodePoolId ?? null;
      const healthyWorkerNodeCount = await this.#countHealthyWorkers(
        db,
        scopePoolId,
        currentHost?.clusterId ?? null,
      );

      const policyResult = evaluateSiteWarmFailoverPolicy({
        haTier: input.haTier,
        warmFailoverIntervalMinutes: selectedInterval,
        backupTargetKind: targetRow?.kind ?? null,
        backupTargetEnabled: targetRow ? targetRow.enabled && targetRow.archivedAt === null : false,
        backupTargetFaultDomainId: targetRow?.faultDomainId ?? null,
        primaryHostFaultDomainId: currentHost?.faultDomainId ?? null,
        healthyWorkerNodeCount,
      });

      if (!policyResult.allowed) {
        throw new ControlPlaneError(policyResult.errorCode, policyResult.message, {
          details: [
            {
              field: fieldForPolicyReason(policyResult.reason),
              reason: policyResult.reason,
              message: policyResult.message,
            },
          ],
        });
      }

      nextWarmFailoverTargetId = selectedTargetId;
      nextWarmFailoverIntervalMinutes = selectedInterval;
    }

    try {
      await db.transaction(async (tx) => {
        let currentFencingEpoch = Number(site.fencingEpoch);
        if (input.haTier === "active-active") {
          // Serialize with unbindFromSite (which locks the same sites row FOR UPDATE).
          const [lockedSite] = await tx
            .select({ id: sites.id, fencingEpoch: sites.fencingEpoch })
            .from(sites)
            .where(eq(sites.id, siteId))
            .for("update");
          if (!lockedSite) {
            throw new ControlPlaneError("NOT_FOUND", "Requested organization or resource was not found.");
          }
          currentFencingEpoch = Number(lockedSite.fencingEpoch);
          const lockedBindings = await listSiteManagedServiceBindings(tx, siteId);
          const lockedExternalKinds = lockedBindings
            .filter((binding) => binding.managedServiceMode === "external")
            .map((binding) => binding.managedServiceKind);
          const lockedPolicy = evaluateSiteWarmFailoverPolicy({
            haTier: "active-active",
            warmFailoverIntervalMinutes: null,
            backupTargetKind: null,
            backupTargetEnabled: false,
            backupTargetFaultDomainId: null,
            primaryHostFaultDomainId: currentHost?.faultDomainId ?? null,
            healthyWorkerNodeCount: activeActiveHealthyWorkerCount,
            distinctWorkerFaultDomainCount: activeActiveDistinctFdCount,
            boundExternalServiceKinds: lockedExternalKinds,
          });
          if (!lockedPolicy.allowed) {
            throw new ControlPlaneError(lockedPolicy.errorCode, lockedPolicy.message, {
              details: [
                {
                  field: fieldForPolicyReason(lockedPolicy.reason),
                  reason: lockedPolicy.reason,
                  message: lockedPolicy.message,
                },
              ],
            });
          }
        }

        if (input.haTier === "warm-failover" && nextWarmFailoverTargetId !== null) {
          const [lockedTarget] = await tx
            .select({
              id: backupTargets.id,
              kind: backupTargets.kind,
              enabled: backupTargets.enabled,
              archivedAt: backupTargets.archivedAt,
            })
            .from(backupTargets)
            .where(and(eq(backupTargets.id, nextWarmFailoverTargetId), isNull(backupTargets.organizationId)))
            .for("update");
          if (
            !lockedTarget ||
            lockedTarget.kind !== "s3" ||
            !lockedTarget.enabled ||
            lockedTarget.archivedAt !== null
          ) {
            throw hostError(
              "VALIDATION_ERROR",
              "warmFailoverTargetId",
              "warm_failover_s3_target_required",
              "Warm failover requires an enabled off-node S3 backup target.",
            );
          }
        }

        await updateSiteAvailabilityTransactional(tx, {
          siteId,
          haTier: input.haTier,
          nodePoolId: nextNodePoolId,
          warmFailoverTargetId: nextWarmFailoverTargetId,
          warmFailoverIntervalMinutes: nextWarmFailoverIntervalMinutes,
        });

        if (input.haTier === "active-active" && currentHost && activeActivePeerHost) {
          await replaceSiteReplicas(tx, {
            siteId,
            organizationId: site.organizationId,
            replicas: [
              {
                hostId: currentHost.id,
                replicaIndex: 0,
                role: "active",
                status: "running",
                fencingEpoch: currentFencingEpoch,
                wireguardIp: currentHost.wireguardIp ?? null,
                publishedPort: activeActivePrimaryPort,
              },
              {
                hostId: activeActivePeerHost.id,
                replicaIndex: 1,
                role: "active",
                status: "running",
                fencingEpoch: currentFencingEpoch,
                wireguardIp: activeActivePeerHost.wireguardIp ?? null,
                publishedPort: activeActivePeerPort,
              },
            ],
          });
        } else if (previousHaTier === "active-active") {
          await replaceSiteReplicas(tx, {
            siteId,
            organizationId: site.organizationId,
            replicas: [],
          });
        }

        await appendAuditEvent(tx as unknown as HostingPanelDatabase, {
          actorId,
          actorType: actorId ? "user" : "system",
          organizationId: site.organizationId,
          action: "admin.site.availability.updated",
          targetType: "site",
          targetId: siteId,
          details: {
            haTier: input.haTier,
            nodePoolId: nextNodePoolId,
            warmFailoverTargetId: nextWarmFailoverTargetId,
            warmFailoverIntervalMinutes: nextWarmFailoverIntervalMinutes,
          },
        });
      });
    } catch (err) {
      if (input.haTier === "active-active" && activeActivePeerHost && !peerWasExistingReplica) {
        if (deployedPeerExecutor && deployedPeerServiceId) {
          try {
            await deployedPeerExecutor.deleteService(deployedPeerServiceId);
          } catch {
            // Best-effort compensating rollback; preserve the original transaction error.
          }
        }
        try {
          await releaseHostUpstreamPortsForWorkload(db, "site", siteId, activeActivePeerHost.id);
        } catch {
          // Best-effort compensating rollback; preserve the original transaction error.
        }
      }
      throw err;
    }

    if (input.haTier === "active-active" && activeActivePeerHost) {
      if (primaryExecutorForRecord && primarySpecForRecord && primaryDeployResult) {
        await recordDeployedState(
          db,
          primaryExecutorForRecord,
          primarySpecForRecord,
          primaryDeployResult,
        );
      }
      const staleReplicaHosts = existingReplicas
        .map((replica) => replica.hostId)
        .filter((hostId) => hostId !== currentHost?.id && hostId !== activeActivePeerHost!.id);
      if (staleReplicaHosts.length > 0) {
        await this.#cleanupSecondaryReplicaHosts(db, siteId, staleReplicaHosts);
      }
      await this.edgeRouteReconciler?.reconcileSite(siteId).catch(() => undefined);
    } else if (previousHaTier === "active-active") {
      const secondaryHostIds = existingReplicas
        .map((replica) => replica.hostId)
        .filter((hostId) => hostId !== currentHost?.id);
      await this.#cleanupSecondaryReplicaHosts(db, siteId, secondaryHostIds);
      await this.edgeRouteReconciler?.reconcileSite(siteId).catch(() => undefined);
    }

    if (previousHaTier === "warm-failover" && input.haTier !== "warm-failover") {
      const primaryExecutor =
        this.nodeRouter && typeof this.nodeRouter.getExecutorForSite === "function"
          ? (
              await this.nodeRouter
                .getExecutorForSite(siteId, { requireAvailable: false })
                .catch(() => null)
            )?.executor
          : this.nodeRouter &&
              currentHost &&
              typeof this.nodeRouter.resolveHostExecutor === "function"
            ? (
                await this.nodeRouter
                  .resolveHostExecutor(currentHost.id, { requireAvailable: false })
                  .catch(() => null)
              )?.executor
            : this.dockerExecutor;
      await primaryExecutor?.releaseFencingLease?.(siteFencingWorkloadId(siteId)).catch(() => undefined);
    }

    return this.getSiteAvailability(siteId);
  }

  /**
   * Validates preconditions and enqueues a `site.move` operation to relocate a site across hosts
   * via an off-node S3 snapshot with automatic pre-cutover rollback.
   */
  public async enqueueMoveSite(
    siteId: string,
    rawInput: unknown,
    actorId: string | null,
    idempotencyKey: string,
    onNew?: (tx: HostingPanelTransaction, opId: string) => Promise<void>,
  ): Promise<SiteMoveAcceptedDto> {
    const parsed = MoveSiteInputSchema.safeParse(rawInput);
    if (!parsed.success) {
      throw new ControlPlaneError("VALIDATION_ERROR", "The site move request is invalid.", {
        details: parsed.error.issues.map((issue) => ({
          field: issue.path.join(".") || "body",
          reason: issue.code,
          message: issue.message,
        })),
      });
    }
    const input = parsed.data;
    const db = this.dbClient.db;

    const [site] = await db.select().from(sites).where(eq(sites.id, siteId)).limit(1);
    if (!site) {
      throw new ControlPlaneError("NOT_FOUND", "Requested organization or resource was not found.");
    }
    if (!findApiSiteType(site.siteType)) {
      throw new ControlPlaneError("NOT_SUPPORTED", "This site type is not supported for move.");
    }

    const resolvedBackupTargetId = await this.#resolveBackupTargetId(
      db,
      input.backupTargetId,
      site.warmFailoverTargetId,
    );
    const expectedRequestHash = computeSiteMoveRequestHash(
      siteId,
      input.targetHostId,
      resolvedBackupTargetId,
    );

    // Check idempotency replay BEFORE live host/tunnel checks so retries of already-accepted moves replay cleanly.
    const replay = await this.#findIdempotentMoveReplay(
      db,
      site.organizationId,
      siteId,
      idempotencyKey,
      expectedRequestHash,
    );
    if (replay) {
      return replay;
    }

    if (site.haTier === "active-active") {
      throw hostError(
        "HOST_POLICY_DENIED",
        "haTier",
        "active_active_site_cannot_move",
        "Active-active sites cannot be moved directly; switch to single or warm-failover first.",
      );
    }

    if (!MOVABLE_SITE_STATUSES.has(site.status)) {
      throw hostError(
        "RESOURCE_LOCKED",
        "siteId",
        "not_ready",
        "The site cannot be moved while another change is in progress.",
      );
    }

    const [sourceHostRow] = await db
      .select({ host: hosts })
      .from(hostAllocations)
      .innerJoin(hosts, eq(hostAllocations.hostId, hosts.id))
      .where(eq(hostAllocations.id, site.hostAllocationId))
      .limit(1);
    const sourceHost = sourceHostRow?.host ?? null;
    if (!sourceHost) {
      throw new ControlPlaneError("NOT_FOUND", "Source server for this site was not found.");
    }

    if (input.targetHostId === sourceHost.id) {
      throw hostError(
        "VALIDATION_ERROR",
        "targetHostId",
        "same_host",
        "The target server must be different from the current server.",
      );
    }

    // Allow moving OFF a "draining", "maintenance", or "ready" source host so host.drain can relocate workloads.
    if (sourceHost.enrollmentStatus !== "enrolled") {
      throw hostError(
        "HOST_POLICY_DENIED",
        "sourceHostId",
        "host_not_enrolled",
        "The source server is not enrolled.",
      );
    }
    if (sourceHost.status === "offline") {
      throw isTunnelOfflineError("sourceHostId");
    }
    if (
      sourceHost.transportMode === "remote-outbound" &&
      this.nodeRouter &&
      !this.nodeRouter.isTunnelConnected(sourceHost.id, "docker-executor")
    ) {
      throw isTunnelOfflineError("sourceHostId");
    }

    await this.#assertTargetHostOnlineAndEligible(
      db,
      input.targetHostId,
      sourceHost.clusterId,
      site.nodePoolId,
    );

    if (!resolvedBackupTargetId) {
      throw hostError(
        "VALIDATION_ERROR",
        "backupTargetId",
        "site_move_requires_s3",
        "Moving a site requires an enabled off-node S3 backup target.",
      );
    }

    const [backupTarget] = await db
      .select({
        id: backupTargets.id,
        kind: backupTargets.kind,
        enabled: backupTargets.enabled,
        archivedAt: backupTargets.archivedAt,
      })
      .from(backupTargets)
      .where(and(eq(backupTargets.id, resolvedBackupTargetId), isNull(backupTargets.organizationId)))
      .limit(1);

    if (
      !backupTarget ||
      backupTarget.kind !== "s3" ||
      !backupTarget.enabled ||
      backupTarget.archivedAt !== null
    ) {
      throw hostError(
        "VALIDATION_ERROR",
        "backupTargetId",
        "site_move_requires_s3",
        "Moving a site requires an enabled off-node S3 backup target.",
      );
    }

    return db.transaction(async (tx) => {
      const t = tx as unknown as HostingPanelDatabase;

      // Lock order: organizations (FOR NO KEY UPDATE) before hosts (FOR UPDATE) to stay deadlock-free.
      const [org] = await tx
        .select({ id: organizations.id })
        .from(organizations)
        .where(and(eq(organizations.id, site.organizationId), isNull(organizations.deletedAt)))
        .for("no key update");
      if (!org) {
        throw new ControlPlaneError("NOT_FOUND", "The requested organization was not found.");
      }

      const [lockedTargetHost] = await tx
        .select()
        .from(hosts)
        .where(eq(hosts.id, input.targetHostId))
        .for("update");

      const [lockedSite] = await tx
        .select({
          id: sites.id,
          status: sites.status,
          haTier: sites.haTier,
          organizationId: sites.organizationId,
          hostAllocationId: sites.hostAllocationId,
          nodePoolId: sites.nodePoolId,
        })
        .from(sites)
        .where(eq(sites.id, siteId))
        .for("update");
      if (!lockedSite) {
        throw new ControlPlaneError("NOT_FOUND", "Requested organization or resource was not found.");
      }

      // Check idempotent replay AFTER row locks and BEFORE status/admission checks so concurrent retries replay cleanly.
      const txReplay = await this.#findIdempotentMoveReplay(
        tx,
        lockedSite.organizationId,
        siteId,
        idempotencyKey,
        expectedRequestHash,
      );
      if (txReplay) {
        return txReplay;
      }

      if (lockedSite.haTier === "active-active") {
        throw hostError(
          "HOST_POLICY_DENIED",
          "haTier",
          "active_active_site_cannot_move",
          "Active-active sites cannot be moved directly; switch to single or warm-failover first.",
        );
      }

      if (!MOVABLE_SITE_STATUSES.has(lockedSite.status)) {
        throw hostError(
          "RESOURCE_LOCKED",
          "siteId",
          "not_ready",
          "The site cannot be moved while another change is in progress.",
        );
      }

      const [lockedSourceHostRow] = await tx
        .select({ host: hosts })
        .from(hostAllocations)
        .innerJoin(hosts, eq(hostAllocations.hostId, hosts.id))
        .where(eq(hostAllocations.id, lockedSite.hostAllocationId))
        .limit(1);
      const lockedSourceHost = lockedSourceHostRow?.host ?? null;
      if (!lockedSourceHost) {
        throw new ControlPlaneError("NOT_FOUND", "Source server for this site was not found.");
      }
      if (input.targetHostId === lockedSourceHost.id) {
        throw hostError(
          "VALIDATION_ERROR",
          "targetHostId",
          "same_host",
          "The target server must be different from the current server.",
        );
      }
      if (lockedSourceHost.enrollmentStatus !== "enrolled") {
        throw hostError(
          "HOST_POLICY_DENIED",
          "sourceHostId",
          "host_not_enrolled",
          "The source server is not enrolled.",
        );
      }
      if (lockedSourceHost.status === "offline") {
        throw isTunnelOfflineError("sourceHostId");
      }

      await this.#assertTargetHostAdmittedInTx(
        tx,
        lockedTargetHost ?? null,
        lockedSite.organizationId,
        lockedSourceHost.clusterId,
        lockedSite.nodePoolId,
      );

      const [primaryService] = await tx
        .select({ desiredStatus: serviceInstances.desiredStatus })
        .from(serviceInstances)
        .where(eq(serviceInstances.siteId, siteId))
        .orderBy(asc(serviceInstances.createdAt), asc(serviceInstances.id))
        .limit(1);

      const movePayload: SiteMoveOutboxPayload = {
        siteId,
        organizationId: lockedSite.organizationId,
        sourceHostId: lockedSourceHost.id,
        targetHostId: input.targetHostId,
        backupTargetId: resolvedBackupTargetId,
        previousSiteStatus: lockedSite.status,
        previousDesiredStatus: primaryService?.desiredStatus ?? "running",
        actorId,
      };

      const enqueued = await enqueueOperationTransactional(t, {
        organizationId: lockedSite.organizationId,
        kind: "site.move",
        resourceType: "site",
        resourceId: siteId,
        targetHostId: input.targetHostId,
        lockKey: `site:${siteId}`,
        idempotencyKey,
        requestHash: expectedRequestHash,
        ...(actorId ? { requestedByUserId: actorId } : {}),
        leaseDurationMs: BACKUP_LEASE_MS,
        steps: SITE_MOVE_STEP_DEFS,
        outboxPayload: movePayload as unknown as Record<string, unknown>,
      });

      if (enqueued.idempotentReplay) {
        const stored = await this.#readMoveOutboxPayload(tx, siteId, enqueued.operation.id);
        return {
          operationId: enqueued.operation.id,
          status: enqueued.operation.status,
          siteId,
          sourceHostId: stored?.sourceHostId ?? lockedSourceHost.id,
          targetHostId: stored?.targetHostId ?? input.targetHostId,
          backupTargetId: stored?.backupTargetId ?? resolvedBackupTargetId,
        };
      }

      await assertNoDeleteAsked(tx, siteId);

      await tx
        .update(sites)
        .set({ status: "maintenance", updatedAt: new Date() })
        .where(eq(sites.id, siteId));

      await appendAuditEvent(t, {
        actorId,
        actorType: actorId ? "user" : "system",
        organizationId: lockedSite.organizationId,
        action: "admin.site.move.queued",
        targetType: "site",
        targetId: siteId,
        details: {
          operationId: enqueued.operation.id,
          sourceHostId: lockedSourceHost.id,
          targetHostId: input.targetHostId,
          backupTargetId: resolvedBackupTargetId,
        },
      });

      await onNew?.(tx as unknown as HostingPanelTransaction, enqueued.operation.id);

      return {
        operationId: enqueued.operation.id,
        status: "queued",
        siteId,
        sourceHostId: lockedSourceHost.id,
        targetHostId: input.targetHostId,
        backupTargetId: resolvedBackupTargetId,
      };
    });
  }

  async #cleanupSecondaryReplicaHosts(
    db: DatabaseExecutor,
    siteId: string,
    hostIds: readonly string[],
  ): Promise<void> {
    if (hostIds.length === 0) return;
    const uniqueHostIds = [...new Set(hostIds)];
    const services = await db
      .select({ id: serviceInstances.id })
      .from(serviceInstances)
      .where(eq(serviceInstances.siteId, siteId));

    for (const hostId of uniqueHostIds) {
      const peerExecutor = this.nodeRouter
        ? (await this.nodeRouter.resolveHostExecutor(hostId, { requireAvailable: false }).catch(() => null))
            ?.executor
        : this.dockerExecutor;
      if (peerExecutor) {
        await peerExecutor.releaseFencingLease?.(siteFencingWorkloadId(siteId)).catch(() => undefined);
        for (const svc of services) {
          await peerExecutor.deleteService(svc.id).catch(() => undefined);
        }
        await peerExecutor.purgeSite(siteId).catch(() => undefined);
      }
      await releaseHostUpstreamPortsForWorkload(db, "site", siteId, hostId).catch(() => undefined);
    }
  }

  async #countHealthyWorkers(
    db: DatabaseExecutor,
    nodePoolId: string | null,
    clusterId: string | null,
  ): Promise<number> {
    const [poolRow] = nodePoolId
      ? await db
          .select({ id: nodePools.id, isolationPolicy: nodePools.isolationPolicy })
          .from(nodePools)
          .where(eq(nodePools.id, nodePoolId))
          .limit(1)
      : [undefined];

    const scopeHosts = nodePoolId
      ? await db.select().from(hosts).where(eq(hosts.nodePoolId, nodePoolId))
      : clusterId
        ? await db.select().from(hosts).where(eq(hosts.clusterId, clusterId))
        : await db.select().from(hosts);

    return scopeHosts.filter((h) => {
      if (h.enrollmentStatus !== "enrolled" || h.status !== "ready") return false;
      if (!h.nodeRoles.includes("worker")) return false;
      if (poolRow?.isolationPolicy === "shared" && !isSnapshotSharedReady(h.sharedReadinessSnapshot)) {
        return false;
      }
      return true;
    }).length;
  }

  #isCandidateHostAdmitted(
    host: typeof hosts.$inferSelect,
    organizationId: string,
    existingAllocations: readonly (typeof hostAllocations.$inferSelect)[],
    poolById: ReadonlyMap<string, typeof nodePools.$inferSelect>,
  ): boolean {
    const pool = host.nodePoolId ? (poolById.get(host.nodePoolId) ?? null) : null;
    if (pool) {
      if (pool.status !== "active") return false;
      if (pool.isolationPolicy === "shared") {
        return isSnapshotSharedReady(host.sharedReadinessSnapshot);
      }
      if (
        organizationId !== PLATFORM_OPS_ORG_ID &&
        pool.dedicatedOrganizationId !== null &&
        pool.dedicatedOrganizationId !== organizationId
      ) {
        return false;
      }
    }

    const hasActiveOrgAlloc = existingAllocations.some(
      (alloc) => alloc.organizationId === organizationId && alloc.status === "active",
    );
    if (hasActiveOrgAlloc) return true;

    const targetMode = pool ? pool.isolationPolicy : host.hostingMode;
    return evaluateHostAllocationAdmission(
      host,
      organizationId,
      existingAllocations,
      targetMode,
    ).admitted;
  }

  async #resolveBackupTargetId(
    db: DatabaseExecutor,
    explicitTargetId: string | undefined,
    siteWarmTargetId: string | null,
  ): Promise<string | null> {
    if (explicitTargetId !== undefined) return explicitTargetId;
    if (siteWarmTargetId !== null) return siteWarmTargetId;
    const enabledS3 = await db
      .select({ id: backupTargets.id })
      .from(backupTargets)
      .where(
        and(
          eq(backupTargets.kind, "s3"),
          eq(backupTargets.enabled, true),
          isNull(backupTargets.archivedAt),
        ),
      )
      .orderBy(asc(backupTargets.createdAt), asc(backupTargets.id))
      .limit(2);
    return enabledS3.length === 1 ? enabledS3[0]!.id : null;
  }

  async #findIdempotentMoveReplay(
    db: DatabaseExecutor,
    organizationId: string,
    siteId: string,
    idempotencyKey: string,
    expectedRequestHash: string,
  ): Promise<SiteMoveAcceptedDto | null> {
    const [existingOp] = await db
      .select({
        id: operations.id,
        kind: operations.kind,
        status: operations.status,
        resourceType: operations.resourceType,
        resourceId: operations.resourceId,
        requestHash: operations.requestHash,
        targetHostId: operations.targetHostId,
      })
      .from(operations)
      .where(
        and(
          eq(operations.organizationId, organizationId),
          eq(operations.idempotencyKey, idempotencyKey),
        ),
      )
      .limit(1);

    if (!existingOp) return null;

    if (
      existingOp.kind !== "site.move" ||
      existingOp.resourceType !== "site" ||
      existingOp.resourceId !== siteId
    ) {
      throw new ControlPlaneError(
        "IDEMPOTENCY_CONFLICT",
        "Idempotency key was already used for a different operation target",
      );
    }
    if (existingOp.requestHash !== expectedRequestHash) {
      throw new ControlPlaneError(
        "IDEMPOTENCY_CONFLICT",
        "Idempotency key was already used for a different request",
      );
    }

    const stored = await this.#readMoveOutboxPayload(db, siteId, existingOp.id);
    if (!stored) {
      throw new ControlPlaneError(
        "IDEMPOTENCY_CONFLICT",
        "Idempotency key was already used for a different request",
      );
    }

    return {
      operationId: existingOp.id,
      status: existingOp.status,
      siteId,
      sourceHostId: stored.sourceHostId,
      targetHostId: stored.targetHostId,
      backupTargetId: stored.backupTargetId,
    };
  }

  async #readMoveOutboxPayload(
    db: DatabaseExecutor,
    siteId: string,
    operationId: string,
  ): Promise<Pick<SiteMoveOutboxPayload, "sourceHostId" | "targetHostId" | "backupTargetId"> | null> {
    const [evt] = await db
      .select({ payload: outboxEvents.payload })
      .from(outboxEvents)
      .where(
        and(
          eq(outboxEvents.aggregateId, siteId),
          sql`${outboxEvents.payload}->>'operationId' = ${operationId}`,
        ),
      )
      .limit(1);

    const payload = evt?.payload as Record<string, unknown> | undefined;
    const sourceHostId = payload?.["sourceHostId"];
    const targetHostId = payload?.["targetHostId"];
    const backupTargetId = payload?.["backupTargetId"];
    if (
      typeof sourceHostId === "string" &&
      typeof targetHostId === "string" &&
      typeof backupTargetId === "string"
    ) {
      return { sourceHostId, targetHostId, backupTargetId };
    }
    return null;
  }

  async #assertTargetHostOnlineAndEligible(
    db: DatabaseExecutor,
    targetHostId: string,
    sourceClusterId: string | null,
    siteNodePoolId: string | null,
  ): Promise<void> {
    const [targetHost] = await db
      .select({
        id: hosts.id,
        transportMode: hosts.transportMode,
        enrollmentStatus: hosts.enrollmentStatus,
        status: hosts.status,
        nodeRoles: hosts.nodeRoles,
        clusterId: hosts.clusterId,
        nodePoolId: hosts.nodePoolId,
      })
      .from(hosts)
      .where(eq(hosts.id, targetHostId))
      .limit(1);

    if (!targetHost) {
      throw hostError("NOT_FOUND", "targetHostId", "host_not_found", "The selected server was not found.");
    }
    if (targetHost.enrollmentStatus === "revoked") {
      throw hostError(
        "HOST_POLICY_DENIED",
        "targetHostId",
        "host_revoked",
        "The selected server's enrollment has been revoked and cannot accept allocations.",
      );
    }
    if (targetHost.enrollmentStatus !== "enrolled") {
      throw hostError(
        "HOST_POLICY_DENIED",
        "targetHostId",
        "host_not_enrolled",
        "The selected server is not enrolled and cannot host sites.",
      );
    }
    if (targetHost.status !== "ready") {
      throw hostError(
        "HOST_POLICY_DENIED",
        "targetHostId",
        "host_not_ready",
        "The selected server is not ready for site placement.",
      );
    }
    if (!targetHost.nodeRoles.includes("worker")) {
      throw hostError(
        "HOST_POLICY_DENIED",
        "targetHostId",
        "host_not_worker",
        "The selected server does not have the worker role and cannot host sites.",
      );
    }
    if (sourceClusterId !== null && targetHost.clusterId !== sourceClusterId) {
      throw hostError(
        "HOST_POLICY_DENIED",
        "targetHostId",
        "cross_cluster_move_forbidden",
        "Moving a site across clusters is not allowed.",
      );
    }
    if (siteNodePoolId !== null && targetHost.nodePoolId !== siteNodePoolId) {
      throw hostError(
        "HOST_POLICY_DENIED",
        "targetHostId",
        "node_pool_mismatch",
        "The selected server does not belong to the site's node pool.",
      );
    }
    if (
      targetHost.transportMode === "remote-outbound" &&
      this.nodeRouter &&
      !this.nodeRouter.isTunnelConnected(targetHost.id, "docker-executor")
    ) {
      throw isTunnelOfflineError("targetHostId");
    }
  }

  async #assertTargetHostAdmittedInTx(
    tx: DatabaseExecutor,
    host: typeof hosts.$inferSelect | null,
    organizationId: string,
    sourceClusterId: string | null,
    siteNodePoolId: string | null,
  ): Promise<void> {
    if (!host) {
      throw hostError("NOT_FOUND", "targetHostId", "host_not_found", "The selected server was not found.");
    }
    if (host.enrollmentStatus === "revoked") {
      throw hostError(
        "HOST_POLICY_DENIED",
        "targetHostId",
        "host_revoked",
        "The selected server's enrollment has been revoked and cannot accept allocations.",
      );
    }
    if (host.enrollmentStatus !== "enrolled") {
      throw hostError(
        "HOST_POLICY_DENIED",
        "targetHostId",
        "host_not_enrolled",
        "The selected server is not enrolled and cannot host sites.",
      );
    }
    if (host.status !== "ready") {
      throw hostError(
        "HOST_POLICY_DENIED",
        "targetHostId",
        "host_not_ready",
        "The selected server is not ready for site placement.",
      );
    }
    if (!host.nodeRoles.includes("worker")) {
      throw hostError(
        "HOST_POLICY_DENIED",
        "targetHostId",
        "host_not_worker",
        "The selected server does not have the worker role and cannot host sites.",
      );
    }
    if (sourceClusterId !== null && host.clusterId !== sourceClusterId) {
      throw hostError(
        "HOST_POLICY_DENIED",
        "targetHostId",
        "cross_cluster_move_forbidden",
        "Moving a site across clusters is not allowed.",
      );
    }
    if (siteNodePoolId !== null && host.nodePoolId !== siteNodePoolId) {
      throw hostError(
        "HOST_POLICY_DENIED",
        "targetHostId",
        "node_pool_mismatch",
        "The selected server does not belong to the site's node pool.",
      );
    }

    const pool = host.nodePoolId
      ? (await tx.select().from(nodePools).where(eq(nodePools.id, host.nodePoolId)).limit(1))[0] ??
        null
      : null;

    if (pool) {
      if (pool.status !== "active") {
        throw hostError(
          "HOST_POLICY_DENIED",
          "targetHostId",
          "pool_not_active",
          "The selected node pool is not active for site placement.",
        );
      }
      if (pool.isolationPolicy === "shared" && !isSnapshotSharedReady(host.sharedReadinessSnapshot)) {
        throw hostError(
          "SHARED_MODE_GATED",
          "targetHostId",
          "shared_mode_gated",
          "The selected server in the shared pool is not shared-ready.",
        );
      }
      if (
        pool.isolationPolicy === "dedicated" &&
        organizationId !== PLATFORM_OPS_ORG_ID &&
        pool.dedicatedOrganizationId !== null &&
        pool.dedicatedOrganizationId !== organizationId
      ) {
        throw hostError(
          "DEDICATED_HOST_OCCUPIED",
          "targetHostId",
          "dedicated_host_occupied",
          "The selected dedicated node pool is already assigned to another organization.",
        );
      }
    }

    const [existingActive] = await tx
      .select({ id: hostAllocations.id })
      .from(hostAllocations)
      .where(
        and(
          eq(hostAllocations.organizationId, organizationId),
          eq(hostAllocations.hostId, host.id),
          eq(hostAllocations.status, "active"),
        ),
      )
      .limit(1);
    if (existingActive) return;

    const existing = await tx
      .select()
      .from(hostAllocations)
      .where(eq(hostAllocations.hostId, host.id));

    const targetMode = pool ? pool.isolationPolicy : host.hostingMode;
    if (pool?.isolationPolicy === "shared") return;

    const admission = evaluateHostAllocationAdmission(
      host,
      organizationId,
      existing,
      targetMode,
    );
    if (!admission.admitted) {
      const resolvedCode = admission.errorCode ?? "HOST_POLICY_DENIED";
      const reason =
        resolvedCode === "DEDICATED_HOST_OCCUPIED"
          ? "dedicated_host_occupied"
          : resolvedCode === "SHARED_MODE_GATED"
            ? "shared_mode_gated"
            : "host_policy_denied";
      const safeMessage =
        resolvedCode === "DEDICATED_HOST_OCCUPIED"
          ? "The selected dedicated server is already occupied by another organization."
          : admission.reason;
      throw hostError(resolvedCode, "targetHostId", reason, safeMessage);
    }
  }
}
