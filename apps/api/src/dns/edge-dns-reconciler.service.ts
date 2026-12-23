import { Inject, Injectable, Logger, Optional, type OnModuleDestroy } from "@nestjs/common";
import {
  EdgeDnsFailoverStatusDtoSchema,
  LIVE_DNS_FAILOVER_PROVIDERS,
  type DnsFailoverRecordDto,
  type EdgeDnsAutoSyncEventDto,
  type EdgeDnsFailoverStatusDto,
} from "@hosting-panel/contracts";
import {
  eq,
  hosts,
  listDnsFailoverRecords,
  type DatabaseClient,
} from "@hosting-panel/database";
import { sanitizePublicErrorMessage } from "../common/control-plane.error.js";
import {
  ControlPlaneLeaderService,
  loopLeaseTtlMs,
  runWithLeaderIfEnabled,
} from "../runtime/control-plane-leader.service.js";
import { DATABASE_CLIENT_TOKEN } from "../tokens.js";
import { DNS_SYNC_SKIPPED_ALL_DOWN, EdgeDnsFailoverService } from "./edge-dns-failover.service.js";

export const DEFAULT_EDGE_DNS_RECONCILE_INTERVAL_MS = 20_000;
export const DEFAULT_EDGE_DNS_MIN_SYNC_INTERVAL_MS = 10_000;
export const EDGE_DNS_RECONCILER_OPTIONS_TOKEN = Symbol.for(
  "hosting-panel.api.edgeDnsReconcilerOptions",
);

const LEADER_LEASE_KEY = "loop:edge-dns-reconciler";
const MAX_RECENT_EVENTS = 20;
const MIN_STALE_RECORD_TRACKING_MS = 3_600_000;

export interface EdgeDnsReconcilerOptions {
  readonly minSyncIntervalMs?: number;
  readonly nowMs?: () => number;
}

export interface EdgeDnsReconcileSummary {
  readonly evaluated: number;
  readonly synced: number;
  readonly skippedUnchanged: number;
  readonly skippedCooldown: number;
  readonly skippedAllDown: number;
  readonly errors: number;
}

function emptySummary(): EdgeDnsReconcileSummary {
  return {
    evaluated: 0,
    synced: 0,
    skippedUnchanged: 0,
    skippedCooldown: 0,
    skippedAllDown: 0,
    errors: 0,
  };
}

function sortedUnique(ips: readonly string[]): string[] {
  return [...new Set(ips)].sort();
}

function arraysEqual(left: readonly string[], right: readonly string[]): boolean {
  if (left.length !== right.length) {
    return false;
  }
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) {
      return false;
    }
  }
  return true;
}

/**
 * Leader-elected background reconciler that synchronizes Edge DNS failover records when healthy
 * Edge IPs change, with anti-flapping cooldown and fail-open protection when all edges appear down.
 */
@Injectable()
export class EdgeDnsReconcilerService implements OnModuleDestroy {
  readonly #logger = new Logger(EdgeDnsReconcilerService.name);
  readonly #activeOperations = new Set<Promise<unknown>>();
  readonly #clusterLocks = new Map<string, Promise<unknown>>();
  readonly #lastRecordSyncAt = new Map<string, number>();
  #timer: NodeJS.Timeout | null = null;
  #stopped = false;
  #activeTick: Promise<unknown> | null = null;
  #intervalMs: number | null = null;
  #lastReconcileAt: string | null = null;
  #lastAutoSyncAt: string | null = null;
  #lastAutoSyncError: string | null = null;
  #recentEvents: EdgeDnsAutoSyncEventDto[] = [];

  public constructor(
    @Inject(DATABASE_CLIENT_TOKEN) private readonly dbClient: DatabaseClient,
    @Inject(EdgeDnsFailoverService) private readonly edgeDnsFailover: EdgeDnsFailoverService,
    @Optional()
    @Inject(ControlPlaneLeaderService)
    private readonly leader?: ControlPlaneLeaderService,
    @Optional()
    @Inject(EDGE_DNS_RECONCILER_OPTIONS_TOKEN)
    private readonly options?: EdgeDnsReconcilerOptions,
  ) {}

  public startBackgroundLoop(intervalMs: number = DEFAULT_EDGE_DNS_RECONCILE_INTERVAL_MS): void {
    if (this.#timer !== null || !Number.isFinite(intervalMs) || intervalMs <= 0) {
      return;
    }
    this.#stopped = false;
    this.#intervalMs = intervalMs;
    this.#timer = setInterval(() => {
      if (this.#stopped || this.#activeTick !== null) {
        return;
      }
      const run = this.reconcileAllClusters()
        .catch((err: unknown) => {
          const raw = err instanceof Error ? err.message : "Edge DNS reconciliation failed.";
          this.#logger.warn(
            `edge-dns-reconciler loop failed: ${sanitizePublicErrorMessage(raw).slice(0, 300)}`,
          );
        })
        .finally(() => {
          if (this.#activeTick === run) {
            this.#activeTick = null;
          }
        });
      this.#activeTick = run;
    }, intervalMs);
    this.#timer.unref();
  }

  public stopBackgroundLoop(): void {
    this.#stopped = true;
    if (this.#timer !== null) {
      clearInterval(this.#timer);
      this.#timer = null;
    }
    this.#intervalMs = null;
  }

  public async stop(): Promise<void> {
    this.#stopped = true;
    this.stopBackgroundLoop();
    // Drain active background ticks, top-level reconcile calls, and queued cluster locks until none remain.
    while (
      this.#activeTick !== null ||
      this.#activeOperations.size > 0 ||
      this.#clusterLocks.size > 0
    ) {
      const pending: Promise<unknown>[] = [
        ...this.#activeOperations,
        ...this.#clusterLocks.values(),
      ];
      if (this.#activeTick !== null) {
        pending.push(this.#activeTick);
      }
      await Promise.allSettled(pending);
    }
  }

  public onModuleDestroy(): Promise<void> {
    return this.stop();
  }

  public async reconcileAllClusters(): Promise<EdgeDnsReconcileSummary> {
    if (this.#stopped) {
      return emptySummary();
    }
    return this.#trackOperation(async () => {
      let summary = emptySummary();
      await runWithLeaderIfEnabled(
        this.leader,
        LEADER_LEASE_KEY,
        loopLeaseTtlMs(this.#effectiveIntervalMs()),
        async () => {
          if (this.#stopped) {
            return;
          }
          const records = await listDnsFailoverRecords(this.dbClient.db);
          const clusterIds = [...new Set(records.map((record) => record.clusterId))];
          const totals = {
            evaluated: 0,
            synced: 0,
            skippedUnchanged: 0,
            skippedCooldown: 0,
            skippedAllDown: 0,
            errors: 0,
          };
          for (const clusterId of clusterIds) {
            if (this.#stopped) {
              break;
            }
            const clusterSummary = await this.#runSerializedForCluster(
              clusterId,
              () => this.#reconcileClusterUnlocked(clusterId),
              emptySummary(),
            );
            totals.evaluated += clusterSummary.evaluated;
            totals.synced += clusterSummary.synced;
            totals.skippedUnchanged += clusterSummary.skippedUnchanged;
            totals.skippedCooldown += clusterSummary.skippedCooldown;
            totals.skippedAllDown += clusterSummary.skippedAllDown;
            totals.errors += clusterSummary.errors;
          }
          const now = this.#nowMs();
          this.#pruneLastRecordSyncAt(now);
          if (totals.errors === 0 && totals.synced > 0) {
            this.#lastAutoSyncError = null;
          }
          this.#lastReconcileAt = new Date(now).toISOString();
          summary = totals;
        },
      );
      return summary;
    });
  }

  public async reconcileCluster(clusterId: string): Promise<EdgeDnsReconcileSummary> {
    if (this.#stopped) {
      return emptySummary();
    }
    return this.#trackOperation(async () => {
      let summary = emptySummary();
      await runWithLeaderIfEnabled(
        this.leader,
        LEADER_LEASE_KEY,
        loopLeaseTtlMs(this.#effectiveIntervalMs()),
        async () => {
          if (this.#stopped) {
            return;
          }
          summary = await this.#runSerializedForCluster(
            clusterId,
            () => this.#reconcileClusterUnlocked(clusterId),
            emptySummary(),
          );
          if (summary.errors === 0 && summary.synced > 0) {
            this.#lastAutoSyncError = null;
          }
          this.#lastReconcileAt = new Date(this.#nowMs()).toISOString();
        },
      );
      return summary;
    });
  }

  public async reconcileHost(hostId: string): Promise<EdgeDnsReconcileSummary> {
    if (this.#stopped) {
      return emptySummary();
    }
    return this.#trackOperation(async () => {
      const [host] = await this.dbClient.db
        .select({ clusterId: hosts.clusterId })
        .from(hosts)
        .where(eq(hosts.id, hostId))
        .limit(1);
      if (!host?.clusterId || this.#stopped) {
        return emptySummary();
      }
      return this.reconcileCluster(host.clusterId);
    });
  }

  public async getStatus(): Promise<EdgeDnsFailoverStatusDto> {
    const adapterStatus = await this.edgeDnsFailover.getAdapterStatus();
    return EdgeDnsFailoverStatusDtoSchema.parse({
      adapterMode: adapterStatus.adapterMode,
      provider: adapterStatus.provider,
      supportedProviders: [...LIVE_DNS_FAILOVER_PROVIDERS],
      liveSyncReady: adapterStatus.liveSyncReady,
      autoSyncEnabled: this.#timer !== null,
      intervalMs:
        this.#timer !== null && this.#intervalMs !== null
          ? Math.max(1, Math.round(this.#intervalMs))
          : null,
      lastReconcileAt: this.#lastReconcileAt,
      lastAutoSyncAt: this.#lastAutoSyncAt,
      lastAutoSyncError: this.#lastAutoSyncError,
      recentEvents: this.#recentEvents,
    });
  }

  async #reconcileClusterUnlocked(clusterId: string): Promise<EdgeDnsReconcileSummary> {
    const evaluatedRecords = await this.edgeDnsFailover.evaluateClusterRecords(clusterId);
    const { providerUpdatedAt } = await this.edgeDnsFailover.getAdapterStatus();
    const minSyncIntervalMs =
      this.options?.minSyncIntervalMs ?? DEFAULT_EDGE_DNS_MIN_SYNC_INTERVAL_MS;
    const totals = {
      evaluated: 0,
      synced: 0,
      skippedUnchanged: 0,
      skippedCooldown: 0,
      skippedAllDown: 0,
      errors: 0,
    };

    for (const { record, plan } of evaluatedRecords) {
      if (this.#stopped) {
        break;
      }
      totals.evaluated += 1;
      const now = this.#nowMs();
      const previousIps = sortedUnique(record.activeIps);
      const plannedIps = sortedUnique(plan.activeIps);

      // Preserve live DNS A records when all target edges appear down so a control-plane blip cannot blackhole traffic.
      const skipAllDown = () => {
        totals.skippedAllDown += 1;
        const latestForRecord = this.#recentEvents.find((evt) => evt.recordId === record.id);
        if (latestForRecord?.outcome !== "skipped-all-down") {
          this.#recordEvent({
            timestamp: new Date(now).toISOString(),
            recordId: record.id,
            hostname: record.hostname,
            outcome: "skipped-all-down",
            previousIps,
            activeIps: previousIps,
            error: null,
          });
          this.#logger.warn(
            `Skipping Edge DNS sync for '${record.hostname}' (${record.id}): all target edges appear down; preserving existing A records.`,
          );
        }
      };
      if (plannedIps.length === 0 && previousIps.length > 0) {
        skipAllDown();
        continue;
      }

      const ipsChanged = !arraysEqual(previousIps, plannedIps);
      const needsSync =
        ipsChanged ||
        (plannedIps.length > 0 &&
          (record.lastSyncedAt === null ||
            record.lastError !== null ||
            (providerUpdatedAt !== undefined && record.lastSyncedAt < providerUpdatedAt)));
      if (!needsSync) {
        totals.skippedUnchanged += 1;
        continue;
      }

      const lastAttempt = this.#lastRecordSyncAt.get(record.id);
      if (lastAttempt !== undefined && now - lastAttempt < minSyncIntervalMs) {
        totals.skippedCooldown += 1;
        continue;
      }

      this.#lastRecordSyncAt.set(record.id, now);
      let updated: DnsFailoverRecordDto;
      try {
        updated = await this.edgeDnsFailover.syncRecord(record.id);
      } catch (err) {
        const raw = err instanceof Error ? err.message : "Edge DNS sync failed.";
        const safeError = sanitizePublicErrorMessage(raw).slice(0, 500) || "Edge DNS sync failed.";
        totals.errors += 1;
        this.#lastAutoSyncError = safeError;
        this.#recordEvent({
          timestamp: new Date(this.#nowMs()).toISOString(),
          recordId: record.id,
          hostname: record.hostname,
          outcome: "error",
          previousIps,
          activeIps: previousIps,
          error: safeError,
        });
        continue;
      }

      if (updated.lastError === DNS_SYNC_SKIPPED_ALL_DOWN) {
        this.#lastRecordSyncAt.delete(record.id);
        skipAllDown();
      } else if (updated.lastError) {
        totals.errors += 1;
        this.#lastAutoSyncError = updated.lastError;
        this.#recordEvent({
          timestamp: new Date(this.#nowMs()).toISOString(),
          recordId: record.id,
          hostname: record.hostname,
          outcome: "error",
          previousIps,
          activeIps: sortedUnique(updated.activeIps),
          error: updated.lastError,
        });
      } else {
        const syncTimestamp = new Date(this.#nowMs()).toISOString();
        totals.synced += 1;
        this.#lastAutoSyncAt = syncTimestamp;
        // Clearing #lastAutoSyncError happens at the top-level pass boundary so a later success never masks an earlier error.
        this.#recordEvent({
          timestamp: syncTimestamp,
          recordId: record.id,
          hostname: record.hostname,
          outcome: "synced",
          previousIps,
          activeIps: sortedUnique(updated.activeIps),
          error: null,
        });
      }
    }

    this.#pruneLastRecordSyncAt(this.#nowMs());

    return totals;
  }

  #pruneLastRecordSyncAt(now: number): void {
    const minSyncIntervalMs =
      this.options?.minSyncIntervalMs ?? DEFAULT_EDGE_DNS_MIN_SYNC_INTERVAL_MS;
    const staleAfterMs = Math.max(minSyncIntervalMs * 10, MIN_STALE_RECORD_TRACKING_MS);
    for (const [recordId, attemptMs] of this.#lastRecordSyncAt.entries()) {
      if (now - attemptMs > staleAfterMs) {
        this.#lastRecordSyncAt.delete(recordId);
      }
    }
  }

  async #trackOperation<T>(op: () => Promise<T>): Promise<T> {
    const promise = op();
    this.#activeOperations.add(promise);
    try {
      return await promise;
    } finally {
      this.#activeOperations.delete(promise);
    }
  }

  #recordEvent(event: EdgeDnsAutoSyncEventDto): void {
    this.#recentEvents = [event, ...this.#recentEvents].slice(0, MAX_RECENT_EVENTS);
  }

  #effectiveIntervalMs(): number {
    return this.#intervalMs ?? DEFAULT_EDGE_DNS_RECONCILE_INTERVAL_MS;
  }

  #nowMs(): number {
    return this.options?.nowMs ? this.options.nowMs() : Date.now();
  }

  async #runSerializedForCluster<T>(
    clusterId: string,
    work: () => Promise<T>,
    whenStopped: T,
  ): Promise<T> {
    const previous = this.#clusterLocks.get(clusterId) ?? Promise.resolve();
    const run = previous.then(
      () => (this.#stopped ? whenStopped : work()),
      () => (this.#stopped ? whenStopped : work()),
    );
    const tail = run.then(
      () => undefined,
      () => undefined,
    );
    this.#clusterLocks.set(clusterId, tail);
    try {
      return await run;
    } finally {
      if (this.#clusterLocks.get(clusterId) === tail) {
        this.#clusterLocks.delete(clusterId);
      }
    }
  }
}
