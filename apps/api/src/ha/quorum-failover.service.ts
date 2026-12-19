import { randomUUID } from "node:crypto";
import { Inject, Injectable, Optional } from "@nestjs/common";
import {
  NodeFailoverDecisionDtoSchema,
  RecordObserverReportRequestSchema,
  WorkloadReplicaDtoSchema,
  type NodeFailoverDecisionDto,
  type ObserverHostStatus,
  type RecordObserverReportRequest,
  type WorkloadReplicaDto,
  type WorkloadReplicaStatus,
} from "@hosting-panel/contracts";
import {
  and,
  appStackRevisions,
  appStacks,
  eq,
  fenceHostReplicasAndBumpEpoch,
  findHostById,
  findNodePoolById,
  hosts,
  inArray,
  isNull,
  listNodeObserverReportsForTarget,
  listPoolCandidateNodes,
  managedServices,
  rotateManagedServiceCredentials,
  toWorkloadReplicaDto,
  upsertNodeObserverReport,
  workloadManagedServiceBindings,
  workloadReplicas,
  type DatabaseClient,
  type DatabaseExecutor,
} from "@hosting-panel/database";
import {
  DEFAULT_QUORUM_GRACE_WINDOW_MS,
  evaluateQuorumNodeFailure,
  scheduleWorkloadReplicas,
  type SchedulerCandidateNode,
  type ScheduleWorkloadReplicasResult,
} from "@hosting-panel/policy-engine";
import { ControlPlaneError } from "../common/control-plane.error.js";
import { EdgeDnsReconcilerService } from "../dns/edge-dns-reconciler.service.js";
import { EdgeRouteReconcilerService } from "../edge/edge-route-reconciler.service.js";
import {
  CONTROL_PLANE_CONFIG_TOKEN,
  DATABASE_CLIENT_TOKEN,
  type ControlPlaneRuntimeConfig,
} from "../tokens.js";
import {
  generateManagedServiceCredentials,
  recordHaAuditEvent,
  rethrowAsControlPlaneError,
  type AuditRequestContext,
} from "./ha-helpers.js";

const DEFAULT_FAILOVER_CPU_MILLI = 250;
const DEFAULT_FAILOVER_MEMORY_BYTES = 256 * 1024 * 1024;
const DEFAULT_FAILOVER_STORAGE_BYTES = 0;
const ACTIVE_REPLICA_STATUSES: readonly WorkloadReplicaStatus[] = [
  "provisioning",
  "running",
  "degraded",
];

export interface RecordObserverReportInput extends RecordObserverReportRequest {
  readonly now?: Date;
}

export interface NodeObserverReportDto {
  readonly targetHostId: string;
  readonly observerHostId: string;
  readonly observerFaultDomainId: string;
  readonly observedStatus: ObserverHostStatus;
  readonly firstObservedAt: string;
  readonly lastObservedAt: string;
}

export interface EvaluateNodeFailoverInput {
  readonly targetHostId: string;
  readonly actorUserId?: string | null;
  readonly graceWindowMs?: number;
  readonly now?: Date;
  readonly requestContext?: AuditRequestContext;
}

function buildFallbackCandidatesFromHosts(
  hostRows: ReadonlyArray<typeof hosts.$inferSelect>,
): SchedulerCandidateNode[] {
  return hostRows.map((host) => ({
    hostId: host.id,
    faultDomainId: host.faultDomainId ?? null,
    status: host.status,
    enrollmentStatus: host.enrollmentStatus,
    nodeRoles: [...host.nodeRoles],
    sharedReadinessReady: host.sharedReadinessSnapshot?.ready === true,
    freeCpuMilli: Math.max(0, host.totalCpuMilli),
    freeMemoryBytes: Math.max(0, Number(host.totalMemoryBytes) || 0),
    freeStorageBytes: Math.max(0, Number(host.totalStorageBytes) || 0),
  }));
}

async function resolveFailoverCandidates(
  tx: DatabaseExecutor,
  nodePoolId: string | null,
  clusterId: string | null,
): Promise<{
  readonly poolIsolationPolicy: "dedicated" | "shared";
  readonly candidates: SchedulerCandidateNode[];
}> {
  if (nodePoolId !== null) {
    const pool = await findNodePoolById(tx, nodePoolId);
    if (pool) {
      const candidates = await listPoolCandidateNodes(tx, pool.id);
      return {
        poolIsolationPolicy: pool.isolationPolicy,
        candidates,
      };
    }
  }

  const hostRows = await tx
    .select()
    .from(hosts)
    .where(clusterId ? eq(hosts.clusterId, clusterId) : undefined);

  return {
    poolIsolationPolicy: "dedicated",
    candidates: buildFallbackCandidatesFromHosts(hostRows),
  };
}

@Injectable()
export class QuorumFailoverService {
  public constructor(
    @Inject(DATABASE_CLIENT_TOKEN) private readonly dbClient: DatabaseClient,
    @Inject(CONTROL_PLANE_CONFIG_TOKEN) private readonly config: ControlPlaneRuntimeConfig,
    @Optional() @Inject(EdgeRouteReconcilerService) private readonly edgeRouteReconciler?: EdgeRouteReconcilerService,
    @Optional() @Inject(EdgeDnsReconcilerService) private readonly edgeDnsReconciler?: EdgeDnsReconcilerService,
  ) {}

  public async recordObserverReport(
    input: RecordObserverReportInput,
  ): Promise<NodeObserverReportDto> {
    const parsed = RecordObserverReportRequestSchema.parse({
      targetHostId: input.targetHostId,
      observerHostId: input.observerHostId,
      observerFaultDomainId: input.observerFaultDomainId,
      observedStatus: input.observedStatus,
    });

    if (parsed.observerHostId === parsed.targetHostId) {
      throw new ControlPlaneError(
        "VALIDATION_ERROR",
        "Self-reports are rejected: observerHostId must differ from targetHostId.",
      );
    }

    const [observerRecord, targetRecord] = await Promise.all([
      findHostById(this.dbClient.db, parsed.observerHostId),
      findHostById(this.dbClient.db, parsed.targetHostId),
    ]);

    if (!targetRecord) {
      throw new ControlPlaneError("NOT_FOUND", `Host '${parsed.targetHostId}' not found.`);
    }
    if (!observerRecord) {
      throw new ControlPlaneError("NOT_FOUND", `Host '${parsed.observerHostId}' not found.`);
    }

    const observerHost = observerRecord.host;
    const targetHost = targetRecord.host;

    if (observerHost.enrollmentStatus !== "enrolled" || observerHost.status !== "ready") {
      throw new ControlPlaneError(
        "VALIDATION_ERROR",
        "Observer host must be enrolled and ready to submit quorum reports.",
      );
    }

    if (
      observerHost.clusterId === null ||
      targetHost.clusterId === null ||
      observerHost.clusterId !== targetHost.clusterId
    ) {
      throw new ControlPlaneError(
        "VALIDATION_ERROR",
        "Observer host must belong to the same cluster as target host.",
      );
    }

    if (observerHost.faultDomainId !== parsed.observerFaultDomainId) {
      throw new ControlPlaneError(
        "VALIDATION_ERROR",
        "observerFaultDomainId does not match the observer host's fault domain.",
      );
    }

    try {
      const saved = await upsertNodeObserverReport(this.dbClient.db, {
        targetHostId: parsed.targetHostId,
        observerHostId: parsed.observerHostId,
        observerFaultDomainId: parsed.observerFaultDomainId,
        observedStatus: parsed.observedStatus,
        observedAt: input.now,
      });

      return {
        targetHostId: saved.targetHostId,
        observerHostId: saved.observerHostId,
        observerFaultDomainId: saved.observerFaultDomainId,
        observedStatus: saved.observedStatus,
        firstObservedAt: saved.firstObservedAt.toISOString(),
        lastObservedAt: saved.lastObservedAt.toISOString(),
      };
    } catch (err) {
      rethrowAsControlPlaneError(err);
    }
  }

  public async evaluateAndExecuteNodeFailover(
    input: EvaluateNodeFailoverInput,
  ): Promise<NodeFailoverDecisionDto> {
    const graceWindowMs = input.graceWindowMs ?? DEFAULT_QUORUM_GRACE_WINDOW_MS;
    const nowDate = input.now ?? new Date();
    if (Number.isNaN(nowDate.getTime())) {
      throw new ControlPlaneError("VALIDATION_ERROR", "Invalid evaluation timestamp.");
    }

    const [targetHost] = await this.dbClient.db
      .select()
      .from(hosts)
      .where(eq(hosts.id, input.targetHostId))
      .limit(1);

    if (!targetHost) {
      throw new ControlPlaneError("NOT_FOUND", `Host '${input.targetHostId}' not found.`);
    }

    const reports = await listNodeObserverReportsForTarget(this.dbClient.db, input.targetHostId);
    const evaluation = evaluateQuorumNodeFailure({
      targetHostId: input.targetHostId,
      reports: reports.map((report) => ({
        targetHostId: report.targetHostId,
        observerHostId: report.observerHostId,
        observerFaultDomainId: report.observerFaultDomainId,
        observedStatus: report.observedStatus,
        firstObservedAtMs: report.firstObservedAt.getTime(),
        lastObservedAtMs: report.lastObservedAt.getTime(),
      })),
      graceWindowMs,
      nowMs: nowDate.getTime(),
    });

    if (!evaluation.confirmedOffline) {
      return NodeFailoverDecisionDtoSchema.parse({
        targetHostId: input.targetHostId,
        confirmedOffline: false,
        distinctObserverFaultDomains: evaluation.distinctObserverFaultDomains,
        graceWindowElapsed: evaluation.graceWindowElapsed,
        fencedWorkloads: 0,
        rotatedManagedServices: 0,
        promotedReplicas: [],
        reason: evaluation.reason,
      });
    }

    try {
      const decision = await this.dbClient.db.transaction(async (tx) => {
        const [lockedHost] = await tx
          .select()
          .from(hosts)
          .where(eq(hosts.id, input.targetHostId))
          .limit(1)
          .for("update");

        if (!lockedHost) {
          throw new ControlPlaneError("NOT_FOUND", `Host '${input.targetHostId}' not found.`);
        }

        await tx
          .update(hosts)
          .set({ status: "offline", updatedAt: nowDate })
          .where(eq(hosts.id, lockedHost.id));

        const fenced = await fenceHostReplicasAndBumpEpoch(tx, {
          hostId: lockedHost.id,
          now: nowDate,
        });

        let rotatedManagedServices = 0;
        if (fenced.affectedStackIds.length > 0) {
          const bindingRows = await tx
            .select({
              managedServiceId: workloadManagedServiceBindings.managedServiceId,
            })
            .from(workloadManagedServiceBindings)
            .where(inArray(workloadManagedServiceBindings.stackId, [...fenced.affectedStackIds]));

          const serviceIdsToRotate = [
            ...new Set(bindingRows.map((row) => row.managedServiceId)),
          ].sort();

          if (serviceIdsToRotate.length > 0) {
            const serviceRows = await tx
              .select({
                id: managedServices.id,
                kind: managedServices.kind,
                name: managedServices.name,
              })
              .from(managedServices)
              .where(inArray(managedServices.id, serviceIdsToRotate));

            const serviceMetaById = new Map(serviceRows.map((row) => [row.id, row]));
            for (const serviceId of serviceIdsToRotate) {
              const meta = serviceMetaById.get(serviceId);
              if (!meta) continue;
              const newCredentials = generateManagedServiceCredentials(meta.kind, meta.name);
              await rotateManagedServiceCredentials(tx, {
                id: meta.id,
                masterKey: this.config.secretsMasterKey,
                newCredentials,
              });
              rotatedManagedServices += 1;
            }
          }
        }

        const promotedReplicas: WorkloadReplicaDto[] = [];

        for (const updatedStack of fenced.updatedStacks) {
          const [stack] = await tx
            .select()
            .from(appStacks)
            .where(and(eq(appStacks.id, updatedStack.stackId), isNull(appStacks.deletedAt)))
            .limit(1);

          if (!stack) continue;

          const existingReplicas = await tx
            .select()
            .from(workloadReplicas)
            .where(eq(workloadReplicas.stackId, stack.id));

          let nextReplicaIndex =
            existingReplicas.reduce((maxIdx, r) => Math.max(maxIdx, Number(r.replicaIndex)), -1) + 1;

          const survivingActive = existingReplicas.filter((r) =>
            ACTIVE_REPLICA_STATUSES.includes(r.status),
          );
          const nonFencedHostIds = new Set(
            existingReplicas.filter((r) => r.status !== "fenced").map((r) => r.hostId),
          );

          if (survivingActive.length > 0) {
            await tx
              .update(workloadReplicas)
              .set({ fencingEpoch: updatedStack.fencingEpoch, updatedAt: nowDate })
              .where(
                inArray(
                  workloadReplicas.id,
                  survivingActive.map((r) => r.id),
                ),
              );
          }

          if (stack.haTier !== "warm-failover" && stack.haTier !== "active-active") {
            continue;
          }

          const fencedForStackCount = fenced.fencedReplicas.filter(
            (r) => r.stackId === stack.id,
          ).length;
          if (fencedForStackCount <= 0) {
            continue;
          }

          let perReplicaCpuMilli = DEFAULT_FAILOVER_CPU_MILLI;
          let perReplicaMemoryBytes = DEFAULT_FAILOVER_MEMORY_BYTES;
          const revisionId = stack.desiredRevisionId ?? stack.appliedRevisionId;
          if (revisionId) {
            const [rev] = await tx
              .select({
                cpuMilli: appStackRevisions.cpuMilli,
                memoryBytes: appStackRevisions.memoryBytes,
              })
              .from(appStackRevisions)
              .where(eq(appStackRevisions.id, revisionId))
              .limit(1);
            if (rev) {
              if (rev.cpuMilli > 0) perReplicaCpuMilli = rev.cpuMilli;
              if (rev.memoryBytes > 0) perReplicaMemoryBytes = rev.memoryBytes;
            }
          }

          const { poolIsolationPolicy, candidates } = await resolveFailoverCandidates(
            tx,
            stack.nodePoolId,
            lockedHost.clusterId,
          );

          const healthyCandidates = candidates.filter((c) => c.hostId !== lockedHost.id);
          const otherFdUnusedCandidates = healthyCandidates.filter(
            (c) =>
              !nonFencedHostIds.has(c.hostId) &&
              (lockedHost.faultDomainId === null || c.faultDomainId !== lockedHost.faultDomainId),
          );
          const anyFdUnusedCandidates = healthyCandidates.filter(
            (c) => !nonFencedHostIds.has(c.hostId),
          );

          const scheduleAttempt = (
            poolNodes: readonly SchedulerCandidateNode[],
            requireDistinctNodes: boolean,
          ): ScheduleWorkloadReplicasResult =>
            scheduleWorkloadReplicas({
              poolIsolationPolicy,
              nodes: poolNodes,
              request: {
                replicas: fencedForStackCount,
                perReplicaCpuMilli,
                perReplicaMemoryBytes,
                perReplicaStorageBytes: DEFAULT_FAILOVER_STORAGE_BYTES,
                requireDistinctFaultDomains: false,
                requireDistinctNodes,
              },
            });

          let scheduleResult = scheduleAttempt(otherFdUnusedCandidates, true);
          if (!scheduleResult.scheduled) {
            scheduleResult = scheduleAttempt(anyFdUnusedCandidates, true);
          }
          if (!scheduleResult.scheduled && stack.haTier !== "active-active") {
            scheduleResult = scheduleAttempt(healthyCandidates, false);
          }

          if (!scheduleResult.scheduled || scheduleResult.placements.length === 0) {
            continue;
          }

          const chosenHostIds = [...new Set(scheduleResult.placements.map((p) => p.hostId))];
          const chosenHostRows = await tx
            .select({
              id: hosts.id,
              hostname: hosts.hostname,
              faultDomainId: hosts.faultDomainId,
              wireguardIp: hosts.wireguardIp,
            })
            .from(hosts)
            .where(inArray(hosts.id, chosenHostIds));
          const hostById = new Map(chosenHostRows.map((h) => [h.id, h]));

          const replacementRole: "primary" | "active" =
            stack.haTier === "warm-failover" ? "primary" : "active";
          const valuesToInsert = scheduleResult.placements.map((placement) => {
            const target = hostById.get(placement.hostId);
            const replicaIndex = nextReplicaIndex;
            nextReplicaIndex += 1;
            return {
              id: `wrep_${randomUUID().replace(/-/g, "")}`,
              stackId: stack.id,
              organizationId: stack.organizationId,
              hostId: placement.hostId,
              replicaIndex,
              role: replacementRole,
              status: "running" as const,
              fencingEpoch: updatedStack.fencingEpoch,
              wireguardIp: target?.wireguardIp ?? null,
              publishedPort: null,
              leaseExpiresAt: null,
              lastSeenAt: nowDate,
              createdAt: nowDate,
              updatedAt: nowDate,
            };
          });

          const inserted = await tx
            .insert(workloadReplicas)
            .values(valuesToInsert)
            .returning();

          for (const row of inserted) {
            const hostMeta = hostById.get(row.hostId);
            promotedReplicas.push(
              WorkloadReplicaDtoSchema.parse(
                toWorkloadReplicaDto({
                  ...row,
                  hostname: hostMeta?.hostname,
                  faultDomainId: hostMeta?.faultDomainId ?? null,
                }),
              ),
            );
          }
        }

        await recordHaAuditEvent(tx, {
          actorUserId: input.actorUserId,
          organizationId: null,
          action: "ha.node.failover",
          targetType: "host",
          targetId: lockedHost.id,
          requestContext: input.requestContext,
          details: {
            distinctObserverFaultDomains: evaluation.distinctObserverFaultDomains,
            graceWindowElapsed: evaluation.graceWindowElapsed,
            fencedWorkloads: fenced.affectedStackIds.length,
            fencedReplicaCount: fenced.fencedReplicaCount,
            rotatedManagedServices,
            promotedReplicaIds: promotedReplicas.map((r) => r.id),
            affectedStackIds: [...fenced.affectedStackIds],
          },
        });

        return NodeFailoverDecisionDtoSchema.parse({
          targetHostId: lockedHost.id,
          confirmedOffline: true,
          distinctObserverFaultDomains: evaluation.distinctObserverFaultDomains,
          graceWindowElapsed: evaluation.graceWindowElapsed,
          fencedWorkloads: fenced.affectedStackIds.length,
          rotatedManagedServices,
          promotedReplicas,
          reason: evaluation.reason,
        });
      });

      // Reconcile edge routes and DNS failover after the transaction commits so reconcilers observe the offline host and promoted replicas.
      await this.edgeRouteReconciler?.reconcileHost(decision.targetHostId).catch(() => undefined);
      await this.edgeDnsReconciler?.reconcileHost(decision.targetHostId).catch(() => undefined);
      return decision;
    } catch (err) {
      rethrowAsControlPlaneError(err);
    }
  }
}
