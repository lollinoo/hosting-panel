import { Inject, Injectable, Optional } from "@nestjs/common";
import {
  ERROR_CODES,
  NodePoolDtoSchema,
  PLATFORM_OPS_ORG_ID,
  PoolAllocationDtoSchema,
  SHARED_READINESS_GATE_KEYS,
  SchedulePreviewResponseSchema,
  SharedReadinessReportWireSchema,
  type CreateNodePoolRequest,
  type CreatePoolAllocationRequest,
  type ErrorCode,
  type ErrorDetail,
  type HostDto,
  type NodePoolDto,
  type PoolAllocationDto,
  type SchedulePreviewRequest,
  type SchedulePreviewResponse,
  type SharedReadinessGateKey,
  type SharedReadinessReport,
} from "@hosting-panel/contracts";
import {
  and,
  assignHostToNodePool,
  clusters,
  createNodePool,
  createPoolAllocation,
  eq,
  faultDomains,
  findNodePoolById,
  hostAllocations,
  hosts,
  inArray,
  listNodePools,
  listPoolAllocations,
  listPoolCandidateNodes,
  nodePools,
  poolAllocations,
  updateHostSharedReadiness,
  type DatabaseClient,
  type NodePoolRecord,
  type PoolAllocationRecord,
} from "@hosting-panel/database";
import type { HostAgentPort } from "@hosting-panel/host-agent-contracts";
import { scheduleWorkloadReplicas } from "@hosting-panel/policy-engine";
import { ControlPlaneError } from "../common/control-plane.error.js";
import { mapHostToDto, parseSharedReadinessSnapshot } from "../controllers/hosts.controller.js";
import { DATABASE_CLIENT_TOKEN, HOST_AGENT_TOKEN } from "../tokens.js";
import { NodeRouterService } from "./node-router.service.js";

const ERROR_CODE_SET: ReadonlySet<string> = new Set(ERROR_CODES);

function mapNodePoolDto(row: NodePoolRecord): NodePoolDto {
  return NodePoolDtoSchema.parse({
    id: row.id,
    clusterId: row.clusterId,
    name: row.name,
    slug: row.slug,
    isolationPolicy: row.isolationPolicy,
    dedicatedOrganizationId: row.dedicatedOrganizationId,
    allowCustomCompose: row.allowCustomCompose,
    status: row.status,
    nodeCount: row.nodeCount,
    sharedReadyNodeCount: row.sharedReadyNodeCount,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  });
}

function mapPoolAllocationDto(row: PoolAllocationRecord): PoolAllocationDto {
  return PoolAllocationDtoSchema.parse({
    id: row.id,
    organizationId: row.organizationId,
    nodePoolId: row.nodePoolId,
    status: row.status,
    maxWorkloads: row.maxWorkloads,
    maxReplicas: row.maxReplicas,
    maxCpuMilli: row.maxCpuMilli,
    maxMemoryBytes: row.maxMemoryBytes,
    maxStorageBytes: row.maxStorageBytes,
    usedWorkloads: row.usedWorkloads,
    usedReplicas: row.usedReplicas,
    usedCpuMilli: row.usedCpuMilli,
    usedMemoryBytes: row.usedMemoryBytes,
    usedStorageBytes: row.usedStorageBytes,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  });
}

@Injectable()
export class NodePoolsService {
  public constructor(
    @Inject(DATABASE_CLIENT_TOKEN) private readonly dbClient: DatabaseClient,
    @Inject(HOST_AGENT_TOKEN) private readonly hostAgent: HostAgentPort,
    @Optional() @Inject(NodeRouterService) private readonly nodeRouter?: NodeRouterService,
  ) {}

  public async listPools(clusterId?: string): Promise<NodePoolDto[]> {
    const rows = await listNodePools(this.dbClient.db, clusterId);
    return rows.map(mapNodePoolDto);
  }

  public async createPool(input: CreateNodePoolRequest): Promise<NodePoolDto> {
    const created = await createNodePool(this.dbClient.db, {
      clusterId: input.clusterId,
      name: input.name,
      slug: input.slug,
      isolationPolicy: input.isolationPolicy,
      dedicatedOrganizationId: input.dedicatedOrganizationId,
      allowCustomCompose: input.allowCustomCompose,
    });
    return mapNodePoolDto(created);
  }

  public async assignNodeToPool(poolId: string, hostId: string): Promise<HostDto> {
    const [pool] = await this.dbClient.db
      .select()
      .from(nodePools)
      .where(eq(nodePools.id, poolId))
      .limit(1);
    if (!pool) {
      const msg = `Node pool '${poolId}' not found.`;
      throw new ControlPlaneError("NOT_FOUND", msg, {
        details: [{ field: "poolId", reason: "node_pool_not_found", message: msg }],
      });
    }

    const [host] = await this.dbClient.db
      .select()
      .from(hosts)
      .where(eq(hosts.id, hostId))
      .limit(1);
    if (!host) {
      const msg = `Host '${hostId}' not found.`;
      throw new ControlPlaneError("NOT_FOUND", msg, {
        details: [{ field: "hostId", reason: "host_not_found", message: msg }],
      });
    }

    if (host.clusterId && host.clusterId !== pool.clusterId) {
      const clusterRows = await this.dbClient.db
        .select({ id: clusters.id, name: clusters.name })
        .from(clusters)
        .where(inArray(clusters.id, [host.clusterId, pool.clusterId]));
      const clusterNameById = new Map(clusterRows.map((c) => [c.id, c.name]));
      const hostClusterName = clusterNameById.get(host.clusterId) ?? host.clusterId;
      const poolClusterName = clusterNameById.get(pool.clusterId) ?? pool.clusterId;
      const hostLabel = host.name || host.hostname || host.id;
      const poolLabel = pool.name || pool.id;
      const msg = `Host '${hostLabel}' belongs to cluster '${hostClusterName}' and cannot join pool '${poolLabel}' in cluster '${poolClusterName}'.`;
      throw new ControlPlaneError("VALIDATION_ERROR", msg, {
        details: [{ field: "hostId", reason: "cluster_mismatch", message: msg }],
      });
    }

    if (pool.status !== "active") {
      const msg = `Cannot assign host to node pool '${pool.name || pool.id}' with status '${pool.status}'.`;
      throw new ControlPlaneError("HOST_POLICY_DENIED", msg, {
        details: [{ field: "poolId", reason: "pool_not_active", message: msg }],
      });
    }

    let sharedReadiness = parseSharedReadinessSnapshot(host.sharedReadinessSnapshot);
    if (host.enrollmentStatus !== "revoked") {
      const hostAgent = await this.#resolveHostAgentSafe(host.id);
      if (hostAgent?.isRuntimeAvailable && typeof hostAgent.getSharedReadiness === "function") {
        try {
          const probed = SharedReadinessReportWireSchema.parse(
            await hostAgent.getSharedReadiness(),
          );
          await updateHostSharedReadiness(this.dbClient.db, {
            hostId: host.id,
            snapshot: probed,
          });
          sharedReadiness = probed;
        } catch {
          if (pool.isolationPolicy === "shared") {
            throw new ControlPlaneError(
              "SHARED_MODE_GATED",
              "Shared mode gated: live shared-readiness probe failed while host-agent runtime is available.",
              {
                details: [
                  {
                    field: "sharedReadiness",
                    message:
                      "Live shared-readiness probe failed while host-agent runtime is available; cannot fall back to cached readiness snapshot.",
                    reason: "SHARED_READINESS_PROBE_FAILED",
                  },
                ],
              },
            );
          }
        }
      }
    }

    let updated: typeof hosts.$inferSelect;
    try {
      updated = await assignHostToNodePool(this.dbClient.db, {
        hostId: host.id,
        nodePoolId: pool.id,
      });
    } catch (err) {
      if (err instanceof ControlPlaneError) {
        throw err;
      }
      const repoErr = err as {
        code?: ErrorCode;
        message?: string;
        details?: readonly ErrorDetail[];
        failedGates?: readonly SharedReadinessGateKey[];
      } | null;
      if (repoErr && typeof repoErr.code === "string" && ERROR_CODE_SET.has(repoErr.code)) {
        const message = repoErr.message || `Error code: ${repoErr.code}`;
        const details: ErrorDetail[] = repoErr.details ? [...repoErr.details] : [];
        if (repoErr.code === "SHARED_MODE_GATED") {
          const gatesToReport =
            repoErr.failedGates && repoErr.failedGates.length > 0
              ? repoErr.failedGates
              : SHARED_READINESS_GATE_KEYS;
          for (const gateKey of gatesToReport) {
            const gate = sharedReadiness?.gates?.[gateKey];
            details.push({
              field: gateKey,
              message: gate
                ? gate.remediation
                  ? `${gate.detail} (${gate.remediation})`
                  : gate.detail
                : "Shared-readiness gate has not been verified by host-agent.",
              reason: gate ? "SHARED_READINESS_GATE_FAILED" : "SHARED_READINESS_UNPROBED",
            });
          }
        } else if (details.length === 0) {
          if (repoErr.code === "HOST_POLICY_DENIED") {
            const isPoolStatus = message.toLowerCase().includes("node pool status");
            details.push({
              field: isPoolStatus ? "poolId" : "hostId",
              reason: isPoolStatus ? "pool_not_active" : "host_policy_denied",
              message,
            });
          } else if (repoErr.code === "DEDICATED_HOST_OCCUPIED") {
            details.push({
              field: "hostId",
              reason: "dedicated_host_occupied",
              message,
            });
          }
        }

        throw new ControlPlaneError(repoErr.code, message, { details });
      }
      throw err;
    }

    let faultDomainName: string | null = null;
    if (updated.faultDomainId) {
      const [fd] = await this.dbClient.db
        .select({ name: faultDomains.name })
        .from(faultDomains)
        .where(eq(faultDomains.id, updated.faultDomainId))
        .limit(1);
      faultDomainName = fd?.name ?? null;
    }

    let clusterName: string | null = null;
    if (updated.clusterId) {
      const [cluster] = await this.dbClient.db
        .select({ name: clusters.name })
        .from(clusters)
        .where(eq(clusters.id, updated.clusterId))
        .limit(1);
      clusterName = cluster?.name ?? null;
    }

    return mapHostToDto(
      updated,
      faultDomainName,
      this.nodeRouter?.isTunnelConnected(updated.id) ?? false,
      clusterName,
    );
  }

  public async listAllocations(poolId: string): Promise<PoolAllocationDto[]> {
    const pool = await findNodePoolById(this.dbClient.db, poolId);
    if (!pool) {
      const msg = `Node pool '${poolId}' not found.`;
      throw new ControlPlaneError("NOT_FOUND", msg, {
        details: [{ field: "poolId", reason: "node_pool_not_found", message: msg }],
      });
    }
    const rows = await listPoolAllocations(this.dbClient.db, { nodePoolId: poolId });
    return rows.map(mapPoolAllocationDto);
  }

  public async createAllocation(
    poolId: string,
    input: CreatePoolAllocationRequest,
  ): Promise<PoolAllocationDto> {
    const created = await this.dbClient.db.transaction(async (tx) => {
      const [pool] = await tx
        .select()
        .from(nodePools)
        .where(eq(nodePools.id, poolId))
        .limit(1)
        .for("update");
      if (!pool) {
        const msg = `Node pool '${poolId}' not found.`;
        throw new ControlPlaneError("NOT_FOUND", msg, {
          details: [{ field: "poolId", reason: "node_pool_not_found", message: msg }],
        });
      }
      if (pool.status !== "active") {
        const msg = `Cannot create allocation on node pool '${pool.id}' with status '${pool.status}'.`;
        throw new ControlPlaneError("HOST_POLICY_DENIED", msg, {
          details: [{ field: "poolId", reason: "pool_not_active", message: msg }],
        });
      }

      if (pool.isolationPolicy === "dedicated" && input.organizationId !== PLATFORM_OPS_ORG_ID) {
        if (pool.dedicatedOrganizationId && pool.dedicatedOrganizationId !== input.organizationId) {
          throw new ControlPlaneError(
            "DEDICATED_HOST_OCCUPIED",
            `Dedicated node pool '${pool.id}' is already bound to organization '${pool.dedicatedOrganizationId}'.`,
          );
        }

        const existingPoolAllocs = await tx
          .select({ organizationId: poolAllocations.organizationId })
          .from(poolAllocations)
          .where(
            and(
              eq(poolAllocations.nodePoolId, poolId),
              inArray(poolAllocations.status, ["active", "suspended"]),
            ),
          );
        const otherPoolOrg = existingPoolAllocs.find(
          (row) =>
            row.organizationId !== PLATFORM_OPS_ORG_ID &&
            row.organizationId !== input.organizationId,
        );
        if (otherPoolOrg) {
          throw new ControlPlaneError(
            "DEDICATED_HOST_OCCUPIED",
            `Dedicated node pool '${pool.id}' is already occupied by organization '${otherPoolOrg.organizationId}'.`,
          );
        }

        const poolHosts = await tx
          .select({ id: hosts.id })
          .from(hosts)
          .where(eq(hosts.nodePoolId, poolId));
        const poolHostIds = poolHosts.map((row) => row.id);
        if (poolHostIds.length > 0) {
          const existingHostAllocs = await tx
            .select({ organizationId: hostAllocations.organizationId })
            .from(hostAllocations)
            .where(
              and(
                inArray(hostAllocations.hostId, poolHostIds),
                inArray(hostAllocations.status, ["pending", "active", "suspended"]),
              ),
            );
          const otherHostOrg = existingHostAllocs.find(
            (row) =>
              row.organizationId !== PLATFORM_OPS_ORG_ID &&
              row.organizationId !== input.organizationId,
          );
          if (otherHostOrg) {
            throw new ControlPlaneError(
              "DEDICATED_HOST_OCCUPIED",
              `Dedicated node pool '${pool.id}' contains a host already allocated to organization '${otherHostOrg.organizationId}'.`,
            );
          }
        }
      }

      return createPoolAllocation(tx, {
        organizationId: input.organizationId,
        nodePoolId: poolId,
        maxWorkloads: input.maxWorkloads,
        maxReplicas: input.maxReplicas,
        maxCpuMilli: input.maxCpuMilli,
        maxMemoryBytes: input.maxMemoryBytes,
        maxStorageBytes: input.maxStorageBytes,
      });
    });

    return mapPoolAllocationDto(created);
  }

  public async previewSchedule(
    poolId: string,
    request: SchedulePreviewRequest,
  ): Promise<SchedulePreviewResponse> {
    const pool = await findNodePoolById(this.dbClient.db, poolId);
    if (!pool) {
      const msg = `Node pool '${poolId}' not found.`;
      throw new ControlPlaneError("NOT_FOUND", msg, {
        details: [{ field: "poolId", reason: "node_pool_not_found", message: msg }],
      });
    }

    const candidates = await listPoolCandidateNodes(this.dbClient.db, poolId);
    const result = scheduleWorkloadReplicas({
      poolIsolationPolicy: pool.isolationPolicy,
      nodes: candidates,
      request,
    });

    return SchedulePreviewResponseSchema.parse(result);
  }

  public async probeHostSharedReadiness(hostId: string): Promise<SharedReadinessReport> {
    const [host] = await this.dbClient.db
      .select()
      .from(hosts)
      .where(eq(hosts.id, hostId))
      .limit(1);
    if (!host) {
      const msg = `Host '${hostId}' not found.`;
      throw new ControlPlaneError("NOT_FOUND", msg, {
        details: [{ field: "hostId", reason: "host_not_found", message: msg }],
      });
    }

    const hostAgent = this.nodeRouter
      ? await this.nodeRouter.getHostAgentForHost(hostId)
      : this.hostAgent;

    if (!hostAgent.isRuntimeAvailable) {
      if (host.transportMode === "remote-outbound") {
        throw new ControlPlaneError(
          "NODE_TUNNEL_OFFLINE",
          `Outbound tunnel for host '${hostId}' (host-agent) is offline.`,
          { retryable: true },
        );
      }
      throw new ControlPlaneError(
        "NOT_SUPPORTED",
        "Host agent runtime execution is not available on this host.",
      );
    }

    if (typeof hostAgent.getSharedReadiness !== "function") {
      throw new ControlPlaneError(
        "NOT_SUPPORTED",
        "Host shared-readiness probe is not available on this runtime.",
      );
    }

    const report = SharedReadinessReportWireSchema.parse(await hostAgent.getSharedReadiness());
    await updateHostSharedReadiness(this.dbClient.db, {
      hostId: host.id,
      snapshot: report,
    });
    return report;
  }

  async #resolveHostAgentSafe(hostId: string): Promise<HostAgentPort | null> {
    if (!this.nodeRouter) {
      return this.hostAgent;
    }
    return this.nodeRouter.getHostAgentForHost(hostId).catch(() => null);
  }
}
