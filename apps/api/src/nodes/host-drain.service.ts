import { createHash } from "node:crypto";
import { Inject, Injectable, Optional } from "@nestjs/common";
import {
  DrainHostInputSchema,
  PLATFORM_OPS_ORG_ID,
  ResumeHostInputSchema,
  type ErrorCode,
  type HostDrainAcceptedDto,
  type HostDto,
  type HostStatus,
} from "@hosting-panel/contracts";
import {
  ACTIVE_OPERATION_LOCK_STATUSES,
  and,
  appendAuditEvent,
  asc,
  backupTargets,
  clusters,
  enqueueOperationTransactional,
  eq,
  faultDomains,
  hostAllocations,
  hosts,
  inArray,
  isNull,
  isSnapshotSharedReady,
  listHostedSitesForHost,
  nodePools,
  not,
  operations,
  organizations,
  platformInstallations,
  siteReplicas,
  type DatabaseClient,
  type DatabaseExecutor,
  type HostedSiteForHostRow,
  type HostingPanelDatabase,
  type HostingPanelTransaction,
} from "@hosting-panel/database";
import {
  selectDrainTargetHost,
  type DrainTargetHostCandidate,
  type SelectDrainTargetHostResult,
} from "@hosting-panel/policy-engine";
import { BACKUP_LEASE_MS } from "../backups/site-backups-applier.js";
import { ControlPlaneError } from "../common/control-plane.error.js";
import { EdgeDnsReconcilerService } from "../dns/edge-dns-reconciler.service.js";
import { EdgeRouteReconcilerService } from "../edge/edge-route-reconciler.service.js";
import { findApiSiteType } from "../site-types/index.js";
import { DATABASE_CLIENT_TOKEN } from "../tokens.js";
import { NodeRouterService } from "./node-router.service.js";
import { mapHostToDto } from "./nodes.service.js";

export const HOST_DRAIN_STEPS = [
  "validate_spec",
  "exclude_from_routing",
  "evacuate_sites",
  "finalize_drain",
] as const;

export type HostDrainStepKey = (typeof HOST_DRAIN_STEPS)[number];

export const HOST_DRAIN_STEP_DEFS: readonly {
  readonly key: HostDrainStepKey;
  readonly label: string;
}[] = [
  { key: "validate_spec", label: "Check drain requirements" },
  { key: "exclude_from_routing", label: "Exclude server from routing" },
  { key: "evacuate_sites", label: "Evacuate hosted sites" },
  { key: "finalize_drain", label: "Finalize server drain" },
];

export interface HostDrainOutboxPayload {
  readonly hostId: string;
  readonly targetHostId: string | null;
  readonly backupTargetId: string | null;
  readonly actorId: string | null;
}

const PLATFORM_OPS_ORG_SLUG = "platform-ops";

function computeHostDrainRequestHash(
  hostId: string,
  targetHostId: string | null,
  backupTargetId: string | null,
): string {
  return createHash("sha256")
    .update(JSON.stringify({ hostId, targetHostId, backupTargetId }))
    .digest("hex");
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

// Local helper avoids a circular import cycle: backup-scheduler.service.ts imports outbox-worker.service.ts.
async function ensurePlatformOpsOrgTx(tx: DatabaseExecutor): Promise<void> {
  const [existing] = await tx
    .select({ id: organizations.id })
    .from(organizations)
    .where(eq(organizations.id, PLATFORM_OPS_ORG_ID))
    .limit(1);
  if (existing) {
    return;
  }

  const [inst] = await tx
    .select({ id: platformInstallations.id })
    .from(platformInstallations)
    .limit(1);
  if (!inst) {
    return;
  }

  await tx
    .insert(organizations)
    .values({
      id: PLATFORM_OPS_ORG_ID,
      platformInstallationId: inst.id,
      name: "Platform Infrastructure Operations",
      slug: PLATFORM_OPS_ORG_SLUG,
      status: "active",
    })
    .onConflictDoNothing();
}

export function buildActiveOrgIdsByHostId(
  allocations: readonly (typeof hostAllocations.$inferSelect)[],
): Map<string, string[]> {
  const activeOrgIdsByHostId = new Map<string, string[]>();
  for (const alloc of allocations) {
    if (alloc.status !== "active") continue;
    const list = activeOrgIdsByHostId.get(alloc.hostId);
    if (list) {
      if (!list.includes(alloc.organizationId)) {
        list.push(alloc.organizationId);
      }
    } else {
      activeOrgIdsByHostId.set(alloc.hostId, [alloc.organizationId]);
    }
  }
  return activeOrgIdsByHostId;
}

function isTunnelConnectedForHost(
  host: Pick<typeof hosts.$inferSelect, "id" | "transportMode">,
  nodeRouter?: NodeRouterService,
): boolean {
  return host.transportMode === "local-uds"
    ? true
    : (nodeRouter?.isTunnelConnected(host.id, "docker-executor") ?? false);
}

function isCandidatePoolEligible(
  host: typeof hosts.$inferSelect,
  organizationId: string,
  poolById: ReadonlyMap<string, typeof nodePools.$inferSelect>,
  activeOrgIds: readonly string[],
): boolean {
  const hostPool = host.nodePoolId ? (poolById.get(host.nodePoolId) ?? null) : null;
  if (hostPool) {
    if (hostPool.status !== "active") {
      return false;
    }
    if (hostPool.isolationPolicy === "shared" && !isSnapshotSharedReady(host.sharedReadinessSnapshot)) {
      return false;
    }
    if (
      hostPool.isolationPolicy === "dedicated" &&
      organizationId !== PLATFORM_OPS_ORG_ID &&
      hostPool.dedicatedOrganizationId !== null &&
      hostPool.dedicatedOrganizationId !== organizationId
    ) {
      return false;
    }
    return true;
  }

  if (
    host.hostingMode === "shared" &&
    organizationId !== PLATFORM_OPS_ORG_ID &&
    !activeOrgIds.includes(organizationId) &&
    !host.sharedApproved
  ) {
    return false;
  }

  return true;
}

function toDrainCandidate(
  host: typeof hosts.$inferSelect,
  poolById: ReadonlyMap<string, typeof nodePools.$inferSelect>,
  activeOrgIdsByHostId: ReadonlyMap<string, readonly string[]>,
  nodeRouter?: NodeRouterService,
): DrainTargetHostCandidate {
  const hostPool = host.nodePoolId ? (poolById.get(host.nodePoolId) ?? null) : null;
  const activeOrganizationIds = activeOrgIdsByHostId.get(host.id) ?? [];
  return {
    hostId: host.id,
    faultDomainId: host.faultDomainId ?? null,
    status: host.status,
    enrollmentStatus: host.enrollmentStatus,
    nodeRoles: [...host.nodeRoles],
    sharedReadinessReady: hostPool
      ? hostPool.isolationPolicy === "shared"
        ? isSnapshotSharedReady(host.sharedReadinessSnapshot)
        : true
      : host.sharedApproved,
    freeCpuMilli: Math.max(0, host.totalCpuMilli),
    freeMemoryBytes: Math.max(0, Number(host.totalMemoryBytes) || 0),
    freeStorageBytes: Math.max(0, Number(host.totalStorageBytes) || 0),
    tunnelConnected: isTunnelConnectedForHost(host, nodeRouter),
    hostingMode: hostPool ? hostPool.isolationPolicy : host.hostingMode,
    dedicatedOrganizationId: hostPool?.dedicatedOrganizationId ?? null,
    activeOrganizationIds,
  };
}

/** Selects the best healthy, connected target worker host for evacuating a site during drain. */
export function selectBestDrainTargetHost(context: {
  readonly drainingHostId: string;
  readonly drainingHostClusterId: string | null;
  readonly drainingHostFaultDomainId: string | null;
  readonly site: Pick<HostedSiteForHostRow, "organizationId" | "nodePoolId">;
  readonly allHosts: readonly (typeof hosts.$inferSelect)[];
  readonly poolById: ReadonlyMap<string, typeof nodePools.$inferSelect>;
  readonly activeOrgIdsByHostId: ReadonlyMap<string, readonly string[]>;
  readonly nodeRouter?: NodeRouterService;
}): SelectDrainTargetHostResult {
  const {
    drainingHostId,
    drainingHostClusterId,
    drainingHostFaultDomainId,
    site,
    allHosts,
    poolById,
    activeOrgIdsByHostId,
    nodeRouter,
  } = context;

  let scopeHosts: readonly (typeof hosts.$inferSelect)[];
  let poolIsolationPolicy: "dedicated" | "shared";

  if (site.nodePoolId !== null) {
    const sitePool = poolById.get(site.nodePoolId) ?? null;
    if (!sitePool || sitePool.status !== "active") {
      return {
        selected: false,
        reason: "The site's node pool is not active for evacuation",
      };
    }
    scopeHosts = allHosts.filter((h) => h.nodePoolId === site.nodePoolId);
    poolIsolationPolicy = sitePool.isolationPolicy;
  } else {
    scopeHosts = drainingHostClusterId
      ? allHosts.filter((h) => h.clusterId === drainingHostClusterId)
      : allHosts;
    // Unpooled sites can land on either dedicated hosts or approved shared hosts; per-host eligibility filters both.
    poolIsolationPolicy = "dedicated";
  }

  const eligibleNodes = scopeHosts
    .filter((candidate) =>
      isCandidatePoolEligible(
        candidate,
        site.organizationId,
        poolById,
        activeOrgIdsByHostId.get(candidate.id) ?? [],
      ),
    )
    .map((candidate) => toDrainCandidate(candidate, poolById, activeOrgIdsByHostId, nodeRouter));

  return selectDrainTargetHost({
    drainingHostId,
    sourceFaultDomainId: drainingHostFaultDomainId,
    organizationId: site.organizationId,
    poolIsolationPolicy,
    nodes: eligibleNodes,
  });
}

@Injectable()
export class HostDrainService {
  public constructor(
    @Inject(DATABASE_CLIENT_TOKEN) private readonly dbClient: DatabaseClient,
    @Optional() @Inject(NodeRouterService) private readonly nodeRouter?: NodeRouterService,
    @Optional()
    @Inject(EdgeRouteReconcilerService)
    private readonly edgeRouteReconciler?: EdgeRouteReconcilerService,
    @Optional()
    @Inject(EdgeDnsReconcilerService)
    private readonly edgeDnsReconciler?: EdgeDnsReconcilerService,
  ) {}

  /**
   * Transitions a host into `draining`, excludes it from Edge routing/DNS immediately post-commit,
   * and enqueues a `host.drain` operation to evacuate all hosted sites via `site.move`.
   */
  public async enqueueDrain(
    hostId: string,
    rawInput: unknown,
    actorId: string | null,
    idempotencyKey: string,
    onNew?: (tx: HostingPanelTransaction, opId: string) => Promise<void>,
  ): Promise<HostDrainAcceptedDto> {
    const parsed = DrainHostInputSchema.safeParse(rawInput ?? {});
    if (!parsed.success) {
      throw new ControlPlaneError("VALIDATION_ERROR", "The host drain request is invalid.", {
        details: parsed.error.issues.map((issue) => ({
          field: issue.path.join(".") || "body",
          reason: issue.code,
          message: issue.message,
        })),
      });
    }
    const input = parsed.data;
    const targetHostId = input.targetHostId ?? null;
    const backupTargetId = input.backupTargetId ?? null;
    const expectedRequestHash = computeHostDrainRequestHash(hostId, targetHostId, backupTargetId);
    const db = this.dbClient.db;

    // Replay check MUST happen before live status/tunnel/S3 checks so retries of accepted drains replay cleanly.
    const replay = await this.#findIdempotentDrainReplay(
      db,
      hostId,
      idempotencyKey,
      expectedRequestHash,
    );
    if (replay) {
      return replay;
    }

    const [host] = await db.select().from(hosts).where(eq(hosts.id, hostId)).limit(1);
    if (!host) {
      throw new ControlPlaneError("NOT_FOUND", `Host '${hostId}' not found.`);
    }
    if (host.enrollmentStatus !== "enrolled") {
      throw hostError(
        "VALIDATION_ERROR",
        "hostId",
        "host_not_enrolled",
        "This server is not enrolled and cannot be drained.",
      );
    }
    if (host.status === "offline" || host.status === "provisioning") {
      throw hostError(
        "VALIDATION_ERROR",
        "hostId",
        "host_not_drainable",
        "Only ready, maintenance, or draining servers can be drained.",
      );
    }
    if (targetHostId !== null && targetHostId === hostId) {
      throw hostError(
        "VALIDATION_ERROR",
        "targetHostId",
        "same_host",
        "The target server must be different from the server being drained.",
      );
    }

    const hostedSites = await listHostedSitesForHost(db, hostId);
    if (host.status === "drained" && hostedSites.length === 0) {
      throw hostError(
        "VALIDATION_ERROR",
        "hostId",
        "host_already_drained",
        "This server is already drained.",
      );
    }

    await this.#assertNoActiveActiveSitesOnHost(db, hostId, hostedSites);

    if (hostedSites.length > 0) {
      this.#assertSupportedSiteTypes(hostedSites);
      if (
        host.transportMode === "remote-outbound" &&
        this.nodeRouter &&
        !this.nodeRouter.isTunnelConnected(host.id, "docker-executor")
      ) {
        throw hostError(
          "NODE_TUNNEL_OFFLINE",
          "hostId",
          "node_tunnel_offline",
          "The server being drained is temporarily unreachable. Try again in a moment.",
          { retryable: true },
        );
      }

      await this.#assertS3TargetsAvailable(db, hostedSites, backupTargetId);
      await this.#assertDrainTargetsAvailable(db, host, hostedSites, targetHostId);
    }

    const result = await db.transaction(async (tx) => {
      const t = tx as unknown as HostingPanelDatabase;
      await ensurePlatformOpsOrgTx(tx);

      const [lockedHost] = await tx
        .select()
        .from(hosts)
        .where(eq(hosts.id, hostId))
        .for("update");
      if (!lockedHost) {
        throw new ControlPlaneError("NOT_FOUND", `Host '${hostId}' not found.`);
      }

      // Check idempotent replay AFTER locking the host row and BEFORE status/lock checks.
      const txReplay = await this.#findIdempotentDrainReplay(
        tx,
        hostId,
        idempotencyKey,
        expectedRequestHash,
      );
      if (txReplay) {
        return { replayed: true as const, dto: txReplay };
      }

      if (lockedHost.enrollmentStatus !== "enrolled") {
        throw hostError(
          "VALIDATION_ERROR",
          "hostId",
          "host_not_enrolled",
          "This server is not enrolled and cannot be drained.",
        );
      }
      if (lockedHost.status === "offline" || lockedHost.status === "provisioning") {
        throw hostError(
          "VALIDATION_ERROR",
          "hostId",
          "host_not_drainable",
          "Only ready, maintenance, or draining servers can be drained.",
        );
      }

      const lockedHostedSites = await listHostedSitesForHost(tx, hostId);
      if (lockedHost.status === "drained" && lockedHostedSites.length === 0) {
        throw hostError(
          "VALIDATION_ERROR",
          "hostId",
          "host_already_drained",
          "This server is already drained.",
        );
      }
      if (hostedSites.length === 0 && lockedHostedSites.length > 0) {
        throw hostError(
          "RESOURCE_LOCKED",
          "hostId",
          "host_sites_changed",
          "Sites were placed on this server while preparing the drain. Retry the drain.",
        );
      }
      await this.#assertNoActiveActiveSitesOnHost(tx, hostId, lockedHostedSites);
      this.#assertSupportedSiteTypes(lockedHostedSites);

      const payload: HostDrainOutboxPayload = {
        hostId,
        targetHostId,
        backupTargetId,
        actorId,
      };

      const enqueued = await enqueueOperationTransactional(t, {
        organizationId: PLATFORM_OPS_ORG_ID,
        kind: "host.drain",
        resourceType: "host",
        resourceId: hostId,
        targetHostId: hostId,
        lockKey: `host:${hostId}`,
        idempotencyKey,
        requestHash: expectedRequestHash,
        ...(actorId ? { requestedByUserId: actorId } : {}),
        steps: HOST_DRAIN_STEP_DEFS,
        leaseDurationMs: BACKUP_LEASE_MS,
        outboxPayload: payload as unknown as Record<string, unknown>,
      });

      if (enqueued.idempotentReplay) {
        return {
          replayed: true as const,
          dto: {
            operationId: enqueued.operation.id,
            status: enqueued.operation.status,
            hostId,
            hostedSiteCount: lockedHostedSites.length,
          } satisfies HostDrainAcceptedDto,
        };
      }

      await tx
        .update(hosts)
        .set({ status: "draining", updatedAt: new Date() })
        .where(eq(hosts.id, hostId));

      await appendAuditEvent(t, {
        actorId,
        actorType: actorId ? "user" : "system",
        organizationId: PLATFORM_OPS_ORG_ID,
        action: "host.drain.queued",
        targetType: "host",
        targetId: hostId,
        details: {
          operationId: enqueued.operation.id,
          hostId,
          targetHostId,
          backupTargetId,
          hostedSiteCount: lockedHostedSites.length,
        },
      });

      await onNew?.(tx as unknown as HostingPanelTransaction, enqueued.operation.id);

      return {
        replayed: false as const,
        dto: {
          operationId: enqueued.operation.id,
          status: "queued",
          hostId,
          hostedSiteCount: lockedHostedSites.length,
        } satisfies HostDrainAcceptedDto,
      };
    });

    if (!result.replayed) {
      await this.edgeRouteReconciler?.reconcileHost(hostId).catch(() => undefined);
      await this.edgeDnsReconciler?.reconcileHost(hostId).catch(() => undefined);
    }

    return result.dto;
  }

  /**
   * Returns a `drained` (or idle `draining`) host back to `ready` and triggers best-effort
   * Edge route and DNS reconciliation. Refuses while a host operation holds `host:<hostId>`.
   */
  public async resumeHost(
    hostId: string,
    rawInput: unknown,
    actorId: string | null,
  ): Promise<HostDto> {
    const parsed = ResumeHostInputSchema.safeParse(rawInput ?? {});
    if (!parsed.success) {
      throw new ControlPlaneError("VALIDATION_ERROR", "The host resume request is invalid.", {
        details: parsed.error.issues.map((issue) => ({
          field: issue.path.join(".") || "body",
          reason: issue.code,
          message: issue.message,
        })),
      });
    }

    const updated = await this.dbClient.db.transaction(async (tx) => {
      const t = tx as unknown as HostingPanelDatabase;
      await ensurePlatformOpsOrgTx(tx);

      const [lockedHost] = await tx
        .select()
        .from(hosts)
        .where(eq(hosts.id, hostId))
        .for("update");
      if (!lockedHost) {
        throw new ControlPlaneError("NOT_FOUND", `Host '${hostId}' not found.`);
      }
      if (lockedHost.enrollmentStatus !== "enrolled") {
        throw hostError(
          "VALIDATION_ERROR",
          "hostId",
          "host_not_enrolled",
          "This server is not enrolled and cannot be resumed.",
        );
      }
      if (lockedHost.status !== "drained" && lockedHost.status !== "draining") {
        throw hostError(
          "VALIDATION_ERROR",
          "hostId",
          "host_not_drained",
          "Only drained or draining servers can be resumed.",
        );
      }

      const [activeOp] = await tx
        .select({ id: operations.id })
        .from(operations)
        .where(
          and(
            eq(operations.lockKey, `host:${hostId}`),
            inArray(operations.status, [...ACTIVE_OPERATION_LOCK_STATUSES]),
          ),
        )
        .limit(1);
      if (activeOp) {
        throw hostError(
          "RESOURCE_LOCKED",
          "hostId",
          "host_locked",
          "Cannot resume this server while a drain or host operation is still active.",
        );
      }

      const previousStatus: HostStatus = lockedHost.status;
      const [resumedHost] = await tx
        .update(hosts)
        .set({ status: "ready", updatedAt: new Date() })
        .where(eq(hosts.id, hostId))
        .returning();

      await appendAuditEvent(t, {
        actorId,
        actorType: actorId ? "user" : "system",
        organizationId: PLATFORM_OPS_ORG_ID,
        action: "host.resumed",
        targetType: "host",
        targetId: hostId,
        details: { previousStatus },
      });

      const [fdRow] = resumedHost!.faultDomainId
        ? await tx
            .select({ name: faultDomains.name })
            .from(faultDomains)
            .where(eq(faultDomains.id, resumedHost!.faultDomainId))
            .limit(1)
        : [undefined];
      const [clusterRow] = resumedHost!.clusterId
        ? await tx
            .select({ name: clusters.name })
            .from(clusters)
            .where(eq(clusters.id, resumedHost!.clusterId))
            .limit(1)
        : [undefined];

      return mapHostToDto(
        resumedHost!,
        fdRow?.name ?? null,
        this.nodeRouter?.isTunnelConnected(resumedHost!.id) ?? false,
        clusterRow?.name ?? null,
      );
    });

    await this.edgeRouteReconciler?.reconcileHost(hostId).catch(() => undefined);
    await this.edgeDnsReconciler?.reconcileHost(hostId).catch(() => undefined);

    return updated;
  }

  async #findIdempotentDrainReplay(
    db: DatabaseExecutor,
    hostId: string,
    idempotencyKey: string,
    expectedRequestHash: string,
  ): Promise<HostDrainAcceptedDto | null> {
    const [existingOp] = await db
      .select({
        id: operations.id,
        kind: operations.kind,
        status: operations.status,
        resourceType: operations.resourceType,
        resourceId: operations.resourceId,
        requestHash: operations.requestHash,
      })
      .from(operations)
      .where(
        and(
          eq(operations.organizationId, PLATFORM_OPS_ORG_ID),
          eq(operations.idempotencyKey, idempotencyKey),
        ),
      )
      .limit(1);

    if (!existingOp) return null;

    if (
      existingOp.kind !== "host.drain" ||
      existingOp.resourceType !== "host" ||
      existingOp.resourceId !== hostId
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

    const hostedSites = await listHostedSitesForHost(db, hostId);
    return {
      operationId: existingOp.id,
      status: existingOp.status,
      hostId,
      hostedSiteCount: hostedSites.length,
    };
  }

  async #assertS3TargetsAvailable(
    db: DatabaseExecutor,
    hostedSites: readonly HostedSiteForHostRow[],
    explicitBackupTargetId: string | null,
  ): Promise<void> {
    const enabledS3Rows = await db
      .select({ id: backupTargets.id })
      .from(backupTargets)
      .where(
        and(
          eq(backupTargets.kind, "s3"),
          eq(backupTargets.enabled, true),
          isNull(backupTargets.archivedAt),
        ),
      )
      .orderBy(asc(backupTargets.createdAt), asc(backupTargets.id));
    const enabledS3Ids = new Set(enabledS3Rows.map((row) => row.id));

    if (explicitBackupTargetId !== null) {
      if (!enabledS3Ids.has(explicitBackupTargetId)) {
        throw hostError(
          "VALIDATION_ERROR",
          "backupTargetId",
          "site_move_requires_s3",
          "Draining a server with hosted sites requires an enabled off-node S3 backup target.",
        );
      }
      return;
    }

    const hasSoleS3 = enabledS3Ids.size === 1;
    const allSitesCovered = hostedSites.every(
      (site) =>
        hasSoleS3 ||
        (site.warmFailoverTargetId !== null && enabledS3Ids.has(site.warmFailoverTargetId)),
    );
    if (!allSitesCovered) {
      throw hostError(
        "VALIDATION_ERROR",
        "backupTargetId",
        "site_move_requires_s3",
        "Draining a server with hosted sites requires an enabled off-node S3 backup target.",
      );
    }
  }

  async #assertNoActiveActiveSitesOnHost(
    db: DatabaseExecutor,
    hostId: string,
    hostedSites: readonly HostedSiteForHostRow[],
  ): Promise<void> {
    const hasActiveActiveHostedSite = hostedSites.some((site) => site.haTier === "active-active");
    const [activeReplica] = hasActiveActiveHostedSite
      ? [{ id: "hosted" }]
      : await db
          .select({ id: siteReplicas.id })
          .from(siteReplicas)
          .where(and(eq(siteReplicas.hostId, hostId), not(eq(siteReplicas.status, "fenced"))))
          .limit(1);
    if (hasActiveActiveHostedSite || activeReplica) {
      throw hostError(
        "HOST_POLICY_DENIED",
        "hostId",
        "active_active_site_on_host",
        "Active-active sites on this server must be downgraded or have their replica removed before draining.",
      );
    }
  }

  #assertSupportedSiteTypes(hostedSites: readonly HostedSiteForHostRow[]): void {
    for (const site of hostedSites) {
      if (!findApiSiteType(site.siteType)) {
        throw new ControlPlaneError(
          "NOT_SUPPORTED",
          `Site '${site.slug}' has an unsupported site type and cannot be evacuated.`,
        );
      }
    }
  }

  async #assertDrainTargetsAvailable(
    db: DatabaseExecutor,
    drainingHost: typeof hosts.$inferSelect,
    hostedSites: readonly HostedSiteForHostRow[],
    explicitTargetHostId: string | null,
  ): Promise<void> {
    const [allHosts, allPools, allAllocations] = await Promise.all([
      db.select().from(hosts).orderBy(asc(hosts.name), asc(hosts.id)),
      db.select().from(nodePools),
      db.select().from(hostAllocations),
    ]);
    const poolById = new Map(allPools.map((pool) => [pool.id, pool]));
    const activeOrgIdsByHostId = buildActiveOrgIdsByHostId(allAllocations);
    const simulatedActiveOrgIdsByHostId = new Map<string, Set<string>>();
    for (const [candidateHostId, orgIds] of activeOrgIdsByHostId.entries()) {
      simulatedActiveOrgIdsByHostId.set(candidateHostId, new Set(orgIds));
    }
    const snapshotActiveOrgIds = (): Map<string, readonly string[]> => {
      const snapshot = new Map<string, readonly string[]>();
      for (const [candidateHostId, orgSet] of simulatedActiveOrgIdsByHostId.entries()) {
        snapshot.set(candidateHostId, [...orgSet]);
      }
      return snapshot;
    };
    const recordPlacement = (candidateHostId: string, organizationId: string): void => {
      let orgSet = simulatedActiveOrgIdsByHostId.get(candidateHostId);
      if (!orgSet) {
        orgSet = new Set<string>();
        simulatedActiveOrgIdsByHostId.set(candidateHostId, orgSet);
      }
      orgSet.add(organizationId);
    };

    if (explicitTargetHostId !== null) {
      const explicitTarget = allHosts.find((h) => h.id === explicitTargetHostId);
      if (!explicitTarget) {
        throw hostError(
          "NOT_FOUND",
          "targetHostId",
          "host_not_found",
          "The selected target server was not found.",
        );
      }
      if (
        explicitTarget.enrollmentStatus !== "enrolled" ||
        explicitTarget.status !== "ready" ||
        !explicitTarget.nodeRoles.includes("worker") ||
        !isTunnelConnectedForHost(explicitTarget, this.nodeRouter)
      ) {
        throw hostError(
          "VALIDATION_ERROR",
          "targetHostId",
          "no_drain_target_available",
          "No healthy, connected target worker server is available for drain.",
        );
      }
      if (
        drainingHost.clusterId !== null &&
        explicitTarget.clusterId !== drainingHost.clusterId
      ) {
        throw hostError(
          "HOST_POLICY_DENIED",
          "targetHostId",
          "cross_cluster_move_forbidden",
          "The target server must belong to the same cluster as the server being drained.",
        );
      }

      for (const site of hostedSites) {
        if (site.nodePoolId !== null && explicitTarget.nodePoolId !== site.nodePoolId) {
          throw hostError(
            "HOST_POLICY_DENIED",
            "targetHostId",
            "node_pool_mismatch",
            "The selected target server does not belong to the node pool of every hosted site.",
          );
        }
        const currentSimulated = snapshotActiveOrgIds();
        const explicitPool = explicitTarget.nodePoolId
          ? (poolById.get(explicitTarget.nodePoolId) ?? null)
          : null;
        const poolIsolationPolicy = explicitPool?.isolationPolicy ?? explicitTarget.hostingMode;
        const compatible =
          isCandidatePoolEligible(
            explicitTarget,
            site.organizationId,
            poolById,
            currentSimulated.get(explicitTarget.id) ?? [],
          ) &&
          selectDrainTargetHost({
            drainingHostId: drainingHost.id,
            sourceFaultDomainId: drainingHost.faultDomainId ?? null,
            organizationId: site.organizationId,
            poolIsolationPolicy,
            nodes: [
              toDrainCandidate(explicitTarget, poolById, currentSimulated, this.nodeRouter),
            ],
          }).selected;

        if (!compatible) {
          throw hostError(
            "VALIDATION_ERROR",
            "targetHostId",
            "no_drain_target_available",
            "The selected target server cannot host all sites from this server.",
          );
        }
        recordPlacement(explicitTarget.id, site.organizationId);
      }
      return;
    }

    for (const site of hostedSites) {
      const selected = selectBestDrainTargetHost({
        drainingHostId: drainingHost.id,
        drainingHostClusterId: drainingHost.clusterId ?? null,
        drainingHostFaultDomainId: drainingHost.faultDomainId ?? null,
        site,
        allHosts,
        poolById,
        activeOrgIdsByHostId: snapshotActiveOrgIds(),
        nodeRouter: this.nodeRouter,
      });
      if (!selected.selected) {
        throw hostError(
          "VALIDATION_ERROR",
          "targetHostId",
          "no_drain_target_available",
          "No eligible healthy peer worker server is available to evacuate all hosted sites.",
        );
      }
      recordPlacement(selected.hostId, site.organizationId);
    }
  }
}
