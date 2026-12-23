import { Inject, Injectable, Optional, type OnModuleDestroy } from "@nestjs/common";
import {
  and,
  appStackComponents,
  appStacks,
  eq,
  hostAllocations,
  hosts,
  inArray,
  isNull,
  serviceInstances,
  sites,
  workloadReplicas,
  type DatabaseClient,
} from "@hosting-panel/database";
import type { DockerExecutorPort } from "@hosting-panel/executor-contracts";
import { NodeRouterService } from "../nodes/node-router.service.js";
import {
  ControlPlaneLeaderService,
  loopLeaseTtlMs,
  runWithLeaderIfEnabled,
} from "../runtime/control-plane-leader.service.js";
import { sanitizeContainerIdentifier } from "../runtime/service-spec.js";
import { DATABASE_CLIENT_TOKEN, DOCKER_EXECUTOR_TOKEN } from "../tokens.js";
import {
  DEFAULT_FENCING_LEASE_TTL_MS,
  siteFencingReplicaId,
  siteFencingWorkloadId,
  stackFencingWorkloadId,
} from "./ha-helpers.js";

export { DEFAULT_FENCING_LEASE_TTL_MS };
export const DEFAULT_FENCING_LEASE_RENEW_INTERVAL_MS = 15_000;
const MAX_CONTAINER_NAMES_PER_LEASE = 32;

export interface FencingLeaseReconcileResult {
  readonly renewed: number;
  readonly registered: number;
  readonly fenced: number;
  readonly skipped: number;
}

interface FencingLeaseTarget {
  readonly workloadId: string;
  readonly replicaId: string;
  readonly hostId: string;
  readonly transportMode: string;
  readonly containerNames: readonly string[];
  readonly fencingEpoch: number;
}

function readErrorCode(err: unknown): string | undefined {
  if (typeof err !== "object" || err === null || !("code" in err)) {
    return undefined;
  }
  const raw = (err as { code?: unknown }).code;
  return typeof raw === "string" ? raw : undefined;
}

function isValidContainerName(value: string | null | undefined): value is string {
  if (!value) {
    return false;
  }
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > 256 || /\s/.test(trimmed)) {
    return false;
  }
  for (let i = 0; i < trimmed.length; i += 1) {
    const code = trimmed.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      return false;
    }
  }
  return true;
}

function isValidFencingEpoch(epoch: number): boolean {
  return Number.isSafeInteger(epoch) && epoch >= 1;
}

/**
 * Periodically renews (or registers) local anti-split-brain self-fencing leases on enrolled
 * executor daemons for active `warm-failover` sites and application stacks.
 * Partitioned remote workers are intentionally skipped so their local watchdog self-fences when
 * the lease TTL expires.
 */
@Injectable()
export class FencingLeaseReconcilerService implements OnModuleDestroy {
  #timer: NodeJS.Timeout | null = null;
  #stopped = false;
  #running: Promise<void> | null = null;

  public constructor(
    @Inject(DATABASE_CLIENT_TOKEN) private readonly dbClient: DatabaseClient,
    @Inject(DOCKER_EXECUTOR_TOKEN) private readonly dockerExecutor: DockerExecutorPort,
    @Optional() @Inject(NodeRouterService) private readonly nodeRouter?: NodeRouterService,
    @Optional() @Inject(ControlPlaneLeaderService) private readonly leader?: ControlPlaneLeaderService,
  ) {}

  /** Starts the leader-elected background renewal loop when configured with a positive interval. */
  public startBackgroundLoop(
    intervalMs: number = DEFAULT_FENCING_LEASE_RENEW_INTERVAL_MS,
  ): void {
    if (this.#stopped || this.#timer !== null || !Number.isFinite(intervalMs) || intervalMs <= 0) {
      return;
    }

    const ttlMs = loopLeaseTtlMs(intervalMs);
    const run = (): void => {
      if (this.#stopped || this.#running !== null) {
        return;
      }
      this.#running = runWithLeaderIfEnabled(
        this.leader,
        "loop:fencing-lease-reconciler",
        ttlMs,
        (signal) => (this.#stopped ? undefined : this.tick(undefined, signal)),
      )
        .then(() => undefined)
        .catch((err: unknown) => {
          if (this.#stopped) {
            return;
          }
          console.warn(
            JSON.stringify({
              event: "fencing_lease_reconcile_tick_failed",
              code: readErrorCode(err) ?? "INTERNAL_ERROR",
            }),
          );
        })
        .finally(() => {
          this.#running = null;
        });
    };

    run();
    this.#timer = setInterval(run, intervalMs);
    this.#timer.unref();
  }

  /** Stops the background loop and waits for any in-flight tick to settle. */
  public async stop(): Promise<void> {
    this.#stopped = true;
    if (this.#timer !== null) {
      clearInterval(this.#timer);
      this.#timer = null;
    }
    await this.#running;
  }

  public async onModuleDestroy(): Promise<void> {
    await this.stop();
  }

  /** Reconciles fencing leases for all active `warm-failover` sites and app stack replicas. */
  public async tick(
    leaseTtlMs: number = DEFAULT_FENCING_LEASE_TTL_MS,
    signal?: AbortSignal,
  ): Promise<FencingLeaseReconcileResult> {
    if (this.#stopped || signal?.aborted) {
      return { renewed: 0, registered: 0, fenced: 0, skipped: 0 };
    }

    const targets = await this.#loadTargets();
    let renewed = 0;
    let registered = 0;
    let fenced = 0;
    let skipped = 0;

    for (const target of targets) {
      if (this.#stopped || signal?.aborted) {
        break;
      }

      if (target.containerNames.length === 0 || !isValidFencingEpoch(target.fencingEpoch)) {
        skipped += 1;
        continue;
      }

      if (
        target.transportMode === "remote-outbound" &&
        this.nodeRouter &&
        !this.nodeRouter.isTunnelConnected(target.hostId, "docker-executor")
      ) {
        skipped += 1;
        continue;
      }

      let executor: DockerExecutorPort;
      try {
        executor = this.nodeRouter
          ? (await this.nodeRouter.resolveHostExecutor(target.hostId)).executor
          : this.dockerExecutor;
      } catch {
        skipped += 1;
        continue;
      }

      if (signal?.aborted) break;
      if (!executor.renewFencingLease || !executor.registerFencingLease) {
        skipped += 1;
        continue;
      }

      try {
        const renewResult = await executor.renewFencingLease({
          workloadId: target.workloadId,
          fencingEpoch: target.fencingEpoch,
          leaseTtlMs,
        });
        if (renewResult.fenced) {
          fenced += 1;
          console.warn(
            JSON.stringify({
              event: "fencing_lease_workload_fenced",
              workloadId: target.workloadId,
              hostId: target.hostId,
              fencingEpoch: target.fencingEpoch,
              reason: renewResult.reason,
            }),
          );
        } else {
          renewed += 1;
        }
      } catch (err: unknown) {
        const code = readErrorCode(err);
        if (signal?.aborted) break;
        if (code === "NOT_FOUND") {
          try {
            await executor.registerFencingLease({
              workloadId: target.workloadId,
              replicaId: target.replicaId,
              containerNames: [...target.containerNames],
              fencingEpoch: target.fencingEpoch,
              leaseTtlMs,
            });
            registered += 1;
          } catch (regErr: unknown) {
            if (readErrorCode(regErr) === "STALE_FENCING_EPOCH") {
              fenced += 1;
              console.warn(
                JSON.stringify({
                  event: "fencing_lease_stale_epoch",
                  workloadId: target.workloadId,
                  hostId: target.hostId,
                  fencingEpoch: target.fencingEpoch,
                  code: "STALE_FENCING_EPOCH",
                }),
              );
            } else {
              skipped += 1;
            }
          }
          continue;
        }

        if (code === "STALE_FENCING_EPOCH") {
          fenced += 1;
          console.warn(
            JSON.stringify({
              event: "fencing_lease_stale_epoch",
              workloadId: target.workloadId,
              hostId: target.hostId,
              fencingEpoch: target.fencingEpoch,
              code: "STALE_FENCING_EPOCH",
            }),
          );
          continue;
        }

        skipped += 1;
      }
    }

    return { renewed, registered, fenced, skipped };
  }

  async #loadTargets(): Promise<FencingLeaseTarget[]> {
    const db = this.dbClient.db;

    const siteRows = await db
      .select({
        siteId: sites.id,
        fencingEpoch: sites.fencingEpoch,
        hostId: hosts.id,
        transportMode: hosts.transportMode,
        serviceInstanceId: serviceInstances.id,
      })
      .from(sites)
      .innerJoin(hostAllocations, eq(sites.hostAllocationId, hostAllocations.id))
      .innerJoin(hosts, eq(hostAllocations.hostId, hosts.id))
      .innerJoin(
        serviceInstances,
        and(eq(serviceInstances.siteId, sites.id), eq(serviceInstances.desiredStatus, "running")),
      )
      .where(
        and(
          eq(sites.haTier, "warm-failover"),
          inArray(sites.status, ["ready", "degraded"]),
          eq(hosts.enrollmentStatus, "enrolled"),
          inArray(hosts.status, ["ready", "draining"]),
        ),
      )
      .orderBy(sites.id, serviceInstances.id);

    const sitesById = new Map<
      string,
      {
        hostId: string;
        transportMode: string;
        fencingEpoch: number;
        serviceInstanceIds: Set<string>;
      }
    >();

    for (const row of siteRows) {
      let entry = sitesById.get(row.siteId);
      if (!entry) {
        entry = {
          hostId: row.hostId,
          transportMode: row.transportMode,
          fencingEpoch: Number(row.fencingEpoch),
          serviceInstanceIds: new Set<string>(),
        };
        sitesById.set(row.siteId, entry);
      }
      entry.serviceInstanceIds.add(row.serviceInstanceId);
    }

    const targets: FencingLeaseTarget[] = [];
    for (const [siteId, entry] of sitesById) {
      // Standardize on canonical hp_svc_<id> names rather than volatile docker container IDs so recreated containers remain fenceable.
      const containerNames = [...entry.serviceInstanceIds]
        .map((serviceInstanceId) => sanitizeContainerIdentifier(serviceInstanceId))
        .slice(0, MAX_CONTAINER_NAMES_PER_LEASE);
      targets.push({
        workloadId: siteFencingWorkloadId(siteId),
        replicaId: siteFencingReplicaId(siteId, entry.hostId),
        hostId: entry.hostId,
        transportMode: entry.transportMode,
        containerNames,
        fencingEpoch: entry.fencingEpoch,
      });
    }

    const replicaRows = await db
      .select({
        replicaId: workloadReplicas.id,
        stackId: workloadReplicas.stackId,
        replicaFencingEpoch: workloadReplicas.fencingEpoch,
        stackFencingEpoch: appStacks.fencingEpoch,
        hostId: hosts.id,
        transportMode: hosts.transportMode,
      })
      .from(workloadReplicas)
      .innerJoin(appStacks, eq(workloadReplicas.stackId, appStacks.id))
      .innerJoin(hosts, eq(workloadReplicas.hostId, hosts.id))
      .where(
        and(
          eq(workloadReplicas.status, "running"),
          inArray(workloadReplicas.role, ["primary", "active"]),
          eq(appStacks.haTier, "warm-failover"),
          isNull(appStacks.deletedAt),
          eq(hosts.enrollmentStatus, "enrolled"),
          inArray(hosts.status, ["ready", "draining"]),
        ),
      )
      .orderBy(workloadReplicas.stackId, workloadReplicas.id);

    if (replicaRows.length > 0) {
      const stackIds = [...new Set(replicaRows.map((row) => row.stackId))];
      const componentRows = await db
        .select({
          stackId: appStackComponents.stackId,
          componentKey: appStackComponents.componentKey,
        })
        .from(appStackComponents)
        .where(inArray(appStackComponents.stackId, stackIds));

      const containerNamesByStackId = new Map<string, string[]>();
      for (const comp of componentRows) {
        const name = `hp_app_${comp.stackId}_${comp.componentKey}`;
        if (!isValidContainerName(name)) {
          continue;
        }
        const existing = containerNamesByStackId.get(comp.stackId);
        if (existing) {
          if (existing.length < MAX_CONTAINER_NAMES_PER_LEASE && !existing.includes(name)) {
            existing.push(name);
          }
        } else {
          containerNamesByStackId.set(comp.stackId, [name]);
        }
      }

      for (const row of replicaRows) {
        const containerNames = containerNamesByStackId.get(row.stackId);
        if (!containerNames || containerNames.length === 0) {
          continue;
        }
        targets.push({
          workloadId: stackFencingWorkloadId(row.stackId),
          replicaId: `stack:${row.stackId}:${row.replicaId}`,
          hostId: row.hostId,
          transportMode: row.transportMode,
          containerNames,
          fencingEpoch: Math.max(Number(row.stackFencingEpoch), Number(row.replicaFencingEpoch)),
        });
      }
    }

    return targets;
  }
}
