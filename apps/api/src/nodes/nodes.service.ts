import { createHash } from "node:crypto";
import { Inject, Injectable, Optional } from "@nestjs/common";
import {
  ClusterDtoSchema,
  CompleteNodeEnrollmentResponseSchema,
  DeleteHostResultDtoSchema,
  FaultDomainDtoSchema,
  NodeEnrollmentCreatedDtoSchema,
  NodeEnrollmentDtoSchema,
  SharedReadinessReportSchema,
  type ClusterDto,
  type CompleteNodeEnrollmentRequest,
  type CompleteNodeEnrollmentResponse,
  type CreateClusterRequest,
  type CreateFaultDomainRequest,
  type CreateNodeEnrollmentRequest,
  type DeleteHostResultDto,
  type FaultDomainDto,
  type HostDto,
  type HostRemoteCleanupStatus,
  type NodeEnrollmentCreatedDto,
  type NodeEnrollmentDto,
  type SharedReadinessReport,
  type UpdateClusterRequest,
  type UpdateFaultDomainRequest,
  type UpdateHostTopologyRequest,
  type VerifiedIpcContext,
} from "@hosting-panel/contracts";
import {
  appendAuditEvent,
  consumeNodeEnrollmentTransactional,
  createCluster,
  createFaultDomain,
  createNodeEnrollment,
  deleteCluster,
  deleteFaultDomain,
  deleteHostTransactional,
  eq,
  hosts,
  isAuthRateLimited,
  listClustersWithCounts,
  listFaultDomains,
  listNodeEnrollments,
  prepareHostForDecommissionTransactional,
  recordAuthRateLimitHit,
  revokeNodeEnrollment,
  updateCluster,
  updateFaultDomain,
  updateHostTopology,
  type ClusterRecord,
  type ClusterWithCountsRecord,
  type DatabaseClient,
  type FaultDomainRecord,
  type NodeEnrollmentRecord,
} from "@hosting-panel/database";
import type { FastifyRequest } from "fastify";
import {
  ControlPlaneError,
  extractClientIp,
  sanitizePublicErrorMessage,
} from "../common/control-plane.error.js";
import { TlsPublishService } from "../certificates/tls-publish.service.js";
import { EdgeDnsReconcilerService } from "../dns/edge-dns-reconciler.service.js";
import { DATABASE_CLIENT_TOKEN } from "../tokens.js";
import { EdgeRouteReconcilerService } from "../edge/edge-route-reconciler.service.js";
import { NodeRouterService } from "./node-router.service.js";
import { NodeTunnelHubService } from "./node-tunnel-hub.service.js";
import {
  WireguardReconcilerService,
  resolveControlPlaneWireguardEndpoint,
  type ClusterWireguardReconcileSummary,
} from "./wireguard-reconciler.service.js";

const ENROLL_RATE_LIMIT_WINDOW_MS = 60_000;
const ENROLL_RATE_LIMIT_MAX_FAILURES = 20;
const ENROLL_RATE_LIMIT_LOCK_MS = 60_000;

export const MANUAL_WORKER_CLEANUP_COMMAND =
  "if sudo test -x /usr/local/sbin/hp-decommission-worker; then sudo /usr/local/sbin/hp-decommission-worker; elif sudo test -f /etc/hosting-panel/worker-mode; then sudo systemctl disable --now hp-docker-executor hp-host-agent wg-quick@hp-wg0; sudo rm -f /etc/hosting-panel/node.env /etc/hosting-panel/node-ed25519.key /etc/hosting-panel/node-ed25519.pub /etc/hosting-panel/cp-ed25519.pub /etc/hosting-panel/cp-tls-ca.pem /etc/hosting-panel/wg.key /etc/hosting-panel/wg.pub /etc/hosting-panel/wireguard-hp-wg0.conf /etc/hosting-panel/worker-mode /etc/wireguard/hp-wg0.conf; else echo 'Refusing cleanup: /etc/hosting-panel/worker-mode not found (not a worker node).' >&2; exit 1; fi";

function toIsoString(date: Date | string | null | undefined): string {
  if (!date) {
    return new Date().toISOString();
  }
  return date instanceof Date ? date.toISOString() : String(date);
}

export function parseSharedReadinessSnapshot(raw: unknown): SharedReadinessReport | null {
  if (raw === null || raw === undefined) {
    return null;
  }
  const parsed = SharedReadinessReportSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

export function mapHostToDto(
  host: typeof hosts.$inferSelect,
  faultDomainName: string | null = null,
  tunnelConnected: boolean = false,
  clusterName: string | null = null,
): HostDto {
  return {
    id: host.id,
    name: host.name,
    hostname: host.hostname,
    ipv4Address: host.ipv4Address,
    ipv6Address: host.ipv6Address ?? null,
    status: host.status,
    hostingMode: host.hostingMode,
    totalCpuMilli: host.totalCpuMilli,
    totalMemoryBytes: host.totalMemoryBytes,
    totalStorageBytes: host.totalStorageBytes,
    securityReviewed: host.securityReviewed,
    sharedApproved: host.sharedApproved,
    metadata: (host.metadata ?? {}) as Record<string, unknown>,
    createdAt: toIsoString(host.createdAt),
    updatedAt: toIsoString(host.updatedAt),
    ...(host.clusterId ? { clusterId: host.clusterId } : {}),
    clusterName,
    ...(host.faultDomainId ? { faultDomainId: host.faultDomainId } : {}),
    faultDomainName,
    nodeRoles: [...host.nodeRoles],
    transportMode: host.transportMode,
    networkExposure: host.networkExposure,
    privateIpv4: host.privateIpv4 ?? null,
    publicIpv4: host.publicIpv4 ?? null,
    wireguardIp: host.wireguardIp ?? null,
    wireguardEndpoint: host.wireguardEndpoint ?? null,
    enrollmentStatus: host.enrollmentStatus,
    fencingEpoch: Number(host.fencingEpoch),
    tunnelConnected,
    lastHeartbeatAt: host.lastHeartbeatAt ? toIsoString(host.lastHeartbeatAt) : null,
    nodePoolId: host.nodePoolId ?? null,
    sharedReadiness: parseSharedReadinessSnapshot(host.sharedReadinessSnapshot),
    sharedReadinessCheckedAt: host.sharedReadinessCheckedAt
      ? toIsoString(host.sharedReadinessCheckedAt)
      : null,
  };
}

function mapClusterDto(row: ClusterRecord | ClusterWithCountsRecord): ClusterDto {
  const counts =
    "nodeCount" in row
      ? {
          nodeCount: row.nodeCount,
          poolCount: row.poolCount,
          faultDomainCount: row.faultDomainCount,
        }
      : {};
  return ClusterDtoSchema.parse({
    id: row.id,
    name: row.name,
    slug: row.slug,
    description: row.description,
    region: row.region,
    wireguardCidr: row.wireguardCidr,
    wireguardListenPort: row.wireguardListenPort,
    wireguardMtu: row.wireguardMtu,
    defaultNodePoolId: row.defaultNodePoolId,
    ...counts,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  });
}

function mapFaultDomainDto(row: FaultDomainRecord): FaultDomainDto {
  return FaultDomainDtoSchema.parse({
    id: row.id,
    clusterId: row.clusterId,
    name: row.name,
    slug: row.slug,
    providerLabel: row.providerLabel,
    createdAt: row.createdAt.toISOString(),
  });
}

function mapEnrollmentDto(row: NodeEnrollmentRecord): NodeEnrollmentDto {
  return NodeEnrollmentDtoSchema.parse({
    id: row.id,
    clusterId: row.clusterId,
    faultDomainId: row.faultDomainId,
    label: row.label,
    intendedRoles: [...row.intendedRoles],
    status: row.status,
    expiresAt: row.expiresAt.toISOString(),
    consumedHostId: row.consumedHostId,
    createdAt: row.createdAt.toISOString(),
    consumedAt: row.consumedAt ? row.consumedAt.toISOString() : null,
  });
}

function enrollIpBucketKey(ip: string | null): string {
  const normalized = ip?.trim() || "unknown";
  const digest = createHash("sha256").update(normalized, "utf8").digest("hex");
  return `enroll:ip:${digest}`;
}

@Injectable()
export class NodesService {
  public constructor(
    @Inject(DATABASE_CLIENT_TOKEN) private readonly dbClient: DatabaseClient,
    @Inject(NodeTunnelHubService) private readonly tunnelHub: NodeTunnelHubService,
    @Optional() @Inject(NodeRouterService) private readonly nodeRouter?: NodeRouterService,
    @Optional()
    @Inject(WireguardReconcilerService)
    private readonly wireguardReconciler?: WireguardReconcilerService,
    @Optional()
    @Inject(EdgeRouteReconcilerService)
    private readonly edgeRouteReconciler?: EdgeRouteReconcilerService,
    @Optional()
    @Inject(TlsPublishService)
    private readonly tlsPublish?: TlsPublishService,
    @Optional()
    @Inject(EdgeDnsReconcilerService)
    private readonly edgeDnsReconciler?: EdgeDnsReconcilerService,
  ) {}

  public async listClusters(): Promise<ClusterDto[]> {
    const rows = await listClustersWithCounts(this.dbClient.db);
    return rows.map(mapClusterDto);
  }

  public async createCluster(input: CreateClusterRequest): Promise<ClusterDto> {
    const created = await createCluster(this.dbClient.db, {
      name: input.name,
      slug: input.slug,
      ...(input.description !== undefined ? { description: input.description } : {}),
      ...(input.region !== undefined ? { region: input.region } : {}),
      ...(input.wireguardCidr !== undefined ? { wireguardCidr: input.wireguardCidr } : {}),
      ...(input.wireguardListenPort !== undefined
        ? { wireguardListenPort: input.wireguardListenPort }
        : {}),
      ...(input.wireguardMtu !== undefined ? { wireguardMtu: input.wireguardMtu } : {}),
    });
    return mapClusterDto(created);
  }

  public async updateCluster(
    clusterId: string,
    input: UpdateClusterRequest,
  ): Promise<ClusterDto> {
    const updated = await updateCluster(this.dbClient.db, clusterId, {
      ...(input.name !== undefined ? { name: input.name } : {}),
      ...(input.description !== undefined ? { description: input.description } : {}),
      ...(input.region !== undefined ? { region: input.region } : {}),
      ...(input.wireguardCidr !== undefined ? { wireguardCidr: input.wireguardCidr } : {}),
      ...(input.wireguardListenPort !== undefined
        ? { wireguardListenPort: input.wireguardListenPort }
        : {}),
      ...(input.wireguardMtu !== undefined ? { wireguardMtu: input.wireguardMtu } : {}),
      ...(input.defaultNodePoolId !== undefined
        ? { defaultNodePoolId: input.defaultNodePoolId }
        : {}),
    });

    if (
      input.wireguardCidr !== undefined ||
      input.wireguardListenPort !== undefined ||
      input.wireguardMtu !== undefined
    ) {
      await this.#reconcileWireguardBestEffort(clusterId, "cluster.update");
    }

    return mapClusterDto(updated);
  }

  public async deleteCluster(clusterId: string): Promise<ClusterDto> {
    const deleted = await deleteCluster(this.dbClient.db, clusterId);
    return mapClusterDto(deleted);
  }

  public async listFaultDomains(clusterId?: string): Promise<FaultDomainDto[]> {
    const rows = await listFaultDomains(this.dbClient.db, clusterId);
    return rows.map(mapFaultDomainDto);
  }

  public async createFaultDomain(input: CreateFaultDomainRequest): Promise<FaultDomainDto> {
    const created = await createFaultDomain(this.dbClient.db, {
      clusterId: input.clusterId,
      name: input.name,
      slug: input.slug,
      providerLabel: input.providerLabel,
    });
    return mapFaultDomainDto(created);
  }

  public async updateFaultDomain(
    faultDomainId: string,
    input: UpdateFaultDomainRequest,
  ): Promise<FaultDomainDto> {
    const updated = await updateFaultDomain(this.dbClient.db, faultDomainId, {
      ...(input.name !== undefined ? { name: input.name } : {}),
      ...(input.providerLabel !== undefined ? { providerLabel: input.providerLabel } : {}),
    });
    return mapFaultDomainDto(updated);
  }

  public async deleteFaultDomain(faultDomainId: string): Promise<FaultDomainDto> {
    const deleted = await deleteFaultDomain(this.dbClient.db, faultDomainId);
    return mapFaultDomainDto(deleted);
  }

  public async listEnrollments(clusterId?: string): Promise<NodeEnrollmentDto[]> {
    const rows = await listNodeEnrollments(this.dbClient.db, clusterId);
    return rows.map(mapEnrollmentDto);
  }

  public async createEnrollment(
    input: CreateNodeEnrollmentRequest,
    createdByUserId: string,
  ): Promise<NodeEnrollmentCreatedDto> {
    const created = await createNodeEnrollment(this.dbClient.db, {
      clusterId: input.clusterId,
      faultDomainId: input.faultDomainId,
      label: input.label,
      intendedRoles: input.intendedRoles,
      ttlMinutes: input.ttlMinutes,
      createdByUserId,
    });

    return NodeEnrollmentCreatedDtoSchema.parse({
      enrollment: mapEnrollmentDto(created.enrollment),
      enrollmentToken: created.enrollmentToken,
    });
  }

  public async revokeEnrollment(enrollmentId: string): Promise<NodeEnrollmentDto> {
    const revoked = await revokeNodeEnrollment(this.dbClient.db, enrollmentId);
    return mapEnrollmentDto(revoked);
  }

  public async assertEnrollmentNotRateLimited(
    req: FastifyRequest,
  ): Promise<{ readonly clientIp: string | null; readonly bucketKey: string }> {
    const clientIp = extractClientIp(req);
    const bucketKey = enrollIpBucketKey(clientIp);
    const limited = await isAuthRateLimited(this.dbClient.db, bucketKey);
    if (limited) {
      throw new ControlPlaneError(
        "RATE_LIMITED",
        "Too many failed node enrollment attempts. Try again later.",
        { retryable: true, retryAfterMs: ENROLL_RATE_LIMIT_LOCK_MS },
      );
    }
    return { clientIp, bucketKey };
  }

  public async recordEnrollmentRateLimitHit(req: FastifyRequest): Promise<void> {
    const bucketKey = enrollIpBucketKey(extractClientIp(req));
    await recordAuthRateLimitHit(this.dbClient.db, {
      bucketKey,
      windowMs: ENROLL_RATE_LIMIT_WINDOW_MS,
      maxHits: ENROLL_RATE_LIMIT_MAX_FAILURES - 1,
      lockMs: ENROLL_RATE_LIMIT_LOCK_MS,
    }).catch(() => undefined);
  }

  public async completeEnrollment(
    input: CompleteNodeEnrollmentRequest,
    req: FastifyRequest,
  ): Promise<CompleteNodeEnrollmentResponse> {
    const { clientIp, bucketKey } = await this.assertEnrollmentNotRateLimited(req);

    let result: Awaited<ReturnType<typeof consumeNodeEnrollmentTransactional>>;
    try {
      result = await consumeNodeEnrollmentTransactional(this.dbClient.db, {
        token: input.token,
        hostname: input.hostname,
        ipv4Address: input.ipv4Address,
        ipv6Address: input.ipv6Address ?? null,
        ...(input.networkExposure !== undefined ? { networkExposure: input.networkExposure } : {}),
        ...(input.privateIpv4 !== undefined ? { privateIpv4: input.privateIpv4 } : {}),
        ...(input.publicIpv4 !== undefined ? { publicIpv4: input.publicIpv4 } : {}),
        ...(input.wireguardEndpoint !== undefined
          ? { wireguardEndpoint: input.wireguardEndpoint }
          : {}),
        wireguardPublicKey: input.wireguardPublicKey,
        ipcEd25519PublicKey: input.ipcEd25519PublicKey,
        totalCpuMilli: input.totalCpuMilli,
        totalMemoryBytes: input.totalMemoryBytes,
        totalStorageBytes: input.totalStorageBytes,
      });
    } catch (err) {
      const code = (err as { code?: unknown } | null)?.code;
      if (code === "NODE_ENROLLMENT_INVALID" || code === "NODE_ENROLLMENT_EXPIRED") {
        await recordAuthRateLimitHit(this.dbClient.db, {
          bucketKey,
          windowMs: ENROLL_RATE_LIMIT_WINDOW_MS,
          maxHits: ENROLL_RATE_LIMIT_MAX_FAILURES - 1,
          lockMs: ENROLL_RATE_LIMIT_LOCK_MS,
        }).catch(() => undefined);
      }
      throw err;
    }

    await appendAuditEvent(this.dbClient.db, {
      actorId: null,
      actorType: "system",
      organizationId: null,
      action: "node.enrollment.complete",
      targetType: "host",
      targetId: result.host.id,
      ipAddress: clientIp,
      details: {
        outcome: "succeeded",
        enrollmentId: result.enrollment.id,
        clusterId: result.cluster.id,
        faultDomainId: result.faultDomain.id,
        networkExposure: result.host.networkExposure,
        wireguardIp: result.host.wireguardIp,
        nodeRoles: result.host.nodeRoles,
      },
    });

    const identity = this.tunnelHub.getControlPlaneIdentity();
    const controlPlaneWireguardEndpoint = await resolveControlPlaneWireguardEndpoint(
      this.dbClient.db,
      result.cluster.wireguardListenPort,
      identity,
    );

    await this.#reconcileWireguardBestEffort(result.cluster.id, "node.enrollment.complete");

    return CompleteNodeEnrollmentResponseSchema.parse({
      nodeId: result.host.id,
      clusterId: result.cluster.id,
      faultDomainId: result.faultDomain.id,
      nodeRoles: result.host.nodeRoles,
      wireguardIp: result.host.wireguardIp!,
      wireguardCidr: result.cluster.wireguardCidr,
      wireguardListenPort: result.cluster.wireguardListenPort,
      wireguardMtu: result.cluster.wireguardMtu,
      controlPlaneWireguardPublicKey: identity.wireguardPublicKey,
      controlPlaneWireguardEndpoint,
      controlPlaneEd25519PublicKey: identity.publicKeyPem,
      controlPlaneKeyId: identity.keyId,
    });
  }

  public async updateHostTopology(
    hostId: string,
    input: UpdateHostTopologyRequest,
  ): Promise<HostDto> {
    const [existing] = await this.dbClient.db
      .select({
        clusterId: hosts.clusterId,
        nodeRoles: hosts.nodeRoles,
        networkExposure: hosts.networkExposure,
      })
      .from(hosts)
      .where(eq(hosts.id, hostId))
      .limit(1);
    const previousClusterId = existing?.clusterId ?? null;

    const updated = await updateHostTopology(this.dbClient.db, hostId, {
      ...(input.clusterId !== undefined ? { clusterId: input.clusterId } : {}),
      ...(input.faultDomainId !== undefined ? { faultDomainId: input.faultDomainId } : {}),
      ...(input.nodeRoles !== undefined ? { nodeRoles: input.nodeRoles } : {}),
      ...(input.networkExposure !== undefined ? { networkExposure: input.networkExposure } : {}),
      ...(input.privateIpv4 !== undefined ? { privateIpv4: input.privateIpv4 } : {}),
      ...(input.publicIpv4 !== undefined ? { publicIpv4: input.publicIpv4 } : {}),
      ...(input.wireguardEndpoint !== undefined
        ? { wireguardEndpoint: input.wireguardEndpoint }
        : {}),
    });

    const wasEligibleEdge =
      existing !== undefined &&
      existing.nodeRoles.includes("edge") &&
      existing.networkExposure !== "nat-outbound";
    const isNowEligibleEdge =
      updated.host.nodeRoles.includes("edge") &&
      updated.host.networkExposure !== "nat-outbound";
    if (wasEligibleEdge && !isNowEligibleEdge) {
      await this.edgeRouteReconciler?.pruneHostEdgeRoutes(hostId).catch(() => undefined);
    }

    const affectedClusterIds = new Set<string>();
    if (previousClusterId) {
      affectedClusterIds.add(previousClusterId);
    }
    if (updated.host.clusterId) {
      affectedClusterIds.add(updated.host.clusterId);
    }
    for (const clusterId of affectedClusterIds) {
      await this.#reconcileWireguardBestEffort(clusterId, "host.topology.update");
    }
    if (!wasEligibleEdge && isNowEligibleEdge) {
      // Newly promoted Edges do not yet have the fleet's persisted TLS certificates.
      await this.tlsPublish
        ?.publishToEdgeFleet(updated.host.clusterId ?? undefined)
        .catch(() => undefined);
    }
    for (const clusterId of affectedClusterIds) {
      await this.#reconcileEdgeRoutesBestEffort(clusterId, "host.topology.update");
      await this.#reconcileEdgeDnsBestEffort(clusterId, "host.topology.update");
    }

    return mapHostToDto(
      updated.host,
      updated.faultDomain?.name ?? null,
      this.nodeRouter?.isTunnelConnected(updated.host.id) ?? false,
      updated.cluster?.name ?? null,
    );
  }

  public async deleteHost(
    hostId: string,
    options: { readonly cleanupRemote: boolean },
  ): Promise<DeleteHostResultDto> {
    await prepareHostForDecommissionTransactional(this.dbClient.db, hostId);

    let remoteCleanupAttempted = false;
    let remoteCleanupStatus: HostRemoteCleanupStatus = "not_requested";
    let remoteCleanupMessage: string | null = null;

    if (options.cleanupRemote) {
      remoteCleanupAttempted = true;
      const hostAgentConnected = this.nodeRouter
        ? this.nodeRouter.isTunnelConnected(hostId, "host-agent")
        : this.tunnelHub.isConnected(hostId, "host-agent");
      if (!this.nodeRouter || !hostAgentConnected) {
        remoteCleanupStatus = "skipped_offline";
        remoteCleanupMessage =
          "Node outbound tunnel is offline; removed from Control Plane only. Run the manual cleanup command on the server.";
      } else {
        try {
          const agent = await this.nodeRouter.getHostAgentForHost(hostId);
          if (typeof agent.decommissionWorkerNode !== "function") {
            remoteCleanupStatus = "failed";
            remoteCleanupMessage =
              "Remote host-agent does not support automated decommissioning. Run the manual cleanup command on the server.";
          } else {
            const res = await agent.decommissionWorkerNode({
              hostId,
              reason: "Host deleted by administrator",
            });
            if (res.accepted) {
              remoteCleanupStatus = "scheduled";
              remoteCleanupMessage =
                res.message || "Worker decommission scheduled on remote node.";
            } else {
              remoteCleanupStatus = "failed";
              remoteCleanupMessage =
                res.message ||
                "Remote host-agent declined decommissioning. Run the manual cleanup command on the server.";
            }
          }
        } catch (err) {
          remoteCleanupStatus = "failed";
          const rawMessage = err instanceof Error ? err.message : "Remote cleanup RPC failed.";
          remoteCleanupMessage = sanitizePublicErrorMessage(rawMessage);
        }
      }
    }

    const deleted = await deleteHostTransactional(this.dbClient.db, hostId);
    this.tunnelHub.disconnectHost(hostId, "Host deleted by administrator");
    this.nodeRouter?.evictHost(hostId);

    let wireguardReconciled = false;
    if (deleted.clusterId) {
      const wgRes = await this.#reconcileWireguardBestEffort(deleted.clusterId, "host.delete");
      wireguardReconciled = Boolean(wgRes && wgRes.applied > 0);
      await this.#reconcileEdgeRoutesBestEffort(deleted.clusterId, "host.delete");
      await this.#reconcileEdgeDnsBestEffort(deleted.clusterId, "host.delete");
    }

    return DeleteHostResultDtoSchema.parse({
      hostId: deleted.id,
      deleted: true,
      remoteCleanupAttempted,
      remoteCleanupStatus,
      remoteCleanupMessage,
      wireguardReconciled,
      manualCleanupCommand: MANUAL_WORKER_CLEANUP_COMMAND,
    });
  }

  async #reconcileWireguardBestEffort(
    clusterId: string,
    trigger: string,
  ): Promise<ClusterWireguardReconcileSummary | null> {
    if (!this.wireguardReconciler) {
      return null;
    }
    try {
      const summary = await this.wireguardReconciler.reconcileCluster(clusterId);
      if (summary.failed > 0) {
        console.warn(
          JSON.stringify({
            component: "hp-api",
            event: "wireguard_reconcile_degraded",
            trigger,
            clusterId,
            attempted: summary.attempted,
            applied: summary.applied,
            skipped: summary.skipped,
            failed: summary.failed,
            failedHosts: summary.results
              .filter((result) => result.status === "failed")
              .map((result) => ({
                hostId: result.hostId,
                message: result.message ? sanitizePublicErrorMessage(result.message) : null,
              })),
          }),
        );
      }
      return summary;
    } catch (err) {
      console.warn(
        JSON.stringify({
          component: "hp-api",
          event: "wireguard_reconcile_degraded",
          trigger,
          clusterId,
          error: sanitizePublicErrorMessage(
            err instanceof Error ? err.message : "WireGuard reconciliation failed",
          ),
        }),
      );
      return null;
    }
  }

  async #reconcileEdgeRoutesBestEffort(clusterId: string, trigger: string): Promise<void> {
    if (!this.edgeRouteReconciler) {
      return;
    }
    try {
      const summary = await this.edgeRouteReconciler.reconcileCluster(clusterId);
      if (summary.failed > 0) {
        console.warn(
          JSON.stringify({
            component: "hp-api",
            event: "edge_routes_reconcile_degraded",
            trigger,
            clusterId,
            edgeCount: summary.edgeCount,
            applied: summary.applied,
            removed: summary.removed,
            skipped: summary.skipped,
            failed: summary.failed,
          }),
        );
      }
    } catch (err) {
      console.warn(
        JSON.stringify({
          component: "hp-api",
          event: "edge_routes_reconcile_degraded",
          trigger,
          clusterId,
          error: sanitizePublicErrorMessage(
            err instanceof Error ? err.message : "Edge route reconciliation failed",
          ),
        }),
      );
    }
  }

  async #reconcileEdgeDnsBestEffort(
    clusterId: string | null | undefined,
    trigger: string,
  ): Promise<void> {
    if (!this.edgeDnsReconciler || !clusterId) {
      return;
    }
    try {
      const summary = await this.edgeDnsReconciler.reconcileCluster(clusterId);
      if (summary.errors > 0) {
        console.warn(
          JSON.stringify({
            component: "hp-api",
            event: "edge_dns_reconcile_degraded",
            trigger,
            clusterId,
            evaluated: summary.evaluated,
            synced: summary.synced,
            skippedUnchanged: summary.skippedUnchanged,
            skippedCooldown: summary.skippedCooldown,
            skippedAllDown: summary.skippedAllDown,
            errors: summary.errors,
          }),
        );
      }
    } catch (err) {
      console.warn(
        JSON.stringify({
          component: "hp-api",
          event: "edge_dns_reconcile_degraded",
          trigger,
          clusterId,
          error: sanitizePublicErrorMessage(
            err instanceof Error ? err.message : "Edge DNS reconciliation failed",
          ),
        }),
      );
    }
  }

  public async authenticateNodeTunnelRequest(
    nodeId: string,
    req: FastifyRequest,
    rawBody?: string | Buffer | Uint8Array | null,
  ): Promise<VerifiedIpcContext> {
    const [host] = await this.dbClient.db
      .select({
        id: hosts.id,
        transportMode: hosts.transportMode,
        enrollmentStatus: hosts.enrollmentStatus,
        ipcEd25519PublicKey: hosts.ipcEd25519PublicKey,
      })
      .from(hosts)
      .where(eq(hosts.id, nodeId))
      .limit(1);

    if (
      !host ||
      host.transportMode !== "remote-outbound" ||
      host.enrollmentStatus !== "enrolled" ||
      !host.ipcEd25519PublicKey
    ) {
      throw new ControlPlaneError(
        "UNAUTHENTICATED",
        "Invalid or unauthorized worker node tunnel credentials.",
      );
    }

    const pathWithQuery = req.raw.url ?? req.url;
    const verified = this.tunnelHub.verifyNodeRequest({
      hostId: nodeId,
      publicKeyPem: host.ipcEd25519PublicKey,
      method: req.method,
      pathWithQuery,
      headers: req.headers,
      body: rawBody ?? null,
    });

    await this.dbClient.db
      .update(hosts)
      .set({ lastHeartbeatAt: new Date() })
      .where(eq(hosts.id, nodeId))
      .catch(() => undefined);

    return verified;
  }
}
