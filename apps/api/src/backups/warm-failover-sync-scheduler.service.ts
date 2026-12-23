import { Inject, Injectable, Optional, type OnModuleDestroy } from "@nestjs/common";
import { WARM_SYNC_IDEMPOTENCY_KEY_PREFIX, isBackupAvailable } from "@hosting-panel/contracts";
import {
  ACTIVE_OPERATION_LOCK_STATUSES,
  and,
  eq,
  getBackupTargetRow,
  inArray,
  listSitesDueForWarmFailoverSync,
  operations,
  siteBackups,
  sql,
  type DatabaseClient,
  type SiteDueForWarmFailoverSyncRow,
} from "@hosting-panel/database";
import { NodeRouterService } from "../nodes/node-router.service.js";
import {
  ControlPlaneLeaderService,
  loopLeaseTtlMs,
  runWithLeaderIfEnabled,
} from "../runtime/control-plane-leader.service.js";
import { OutboxWorkerService } from "../runtime/outbox-worker.service.js";
import {
  CONTROL_PLANE_CONFIG_TOKEN,
  DATABASE_CLIENT_TOKEN,
  type ControlPlaneRuntimeConfig,
} from "../tokens.js";
import { SiteBackupsService } from "./site-backups.service.js";

export const DEFAULT_WARM_FAILOVER_SYNC_TICK_MS = 60_000;
export const MAX_WARM_SYNCS_PER_TICK = 2;

function hasErrorCode(err: unknown, code: string): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    "code" in err &&
    (err as { code?: unknown }).code === code
  );
}

function isTargetNotConfiguredError(err: unknown): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    "code" in err &&
    "message" in err &&
    (err as { code?: unknown }).code === "VALIDATION_ERROR" &&
    (err as { message?: unknown }).message === "not_configured"
  );
}

/**
 * Periodically enqueues incremental `warm_sync` backups for `warm-failover` sites onto their
 * designated off-node S3 backup target, capped to avoid stampeding the backup lane.
 */
@Injectable()
export class WarmFailoverSyncSchedulerService implements OnModuleDestroy {
  #timer: NodeJS.Timeout | null = null;
  #stopped = false;
  #running: Promise<void> | null = null;

  public constructor(
    @Inject(DATABASE_CLIENT_TOKEN) private readonly dbClient: DatabaseClient,
    @Inject(OutboxWorkerService) private readonly outboxWorker: OutboxWorkerService,
    @Optional() @Inject(NodeRouterService) private readonly nodeRouter?: NodeRouterService,
    @Optional() @Inject(ControlPlaneLeaderService) private readonly leader?: ControlPlaneLeaderService,
    @Optional() @Inject(CONTROL_PLANE_CONFIG_TOKEN) private readonly config?: ControlPlaneRuntimeConfig,
  ) {}

  /** Starts the leader-elected background polling loop when configured with a positive interval. */
  public startBackgroundLoop(intervalMs: number = DEFAULT_WARM_FAILOVER_SYNC_TICK_MS): void {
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
        "loop:warm-failover-sync",
        ttlMs,
        () => (this.#stopped ? undefined : this.tick()),
      )
        .then(() => undefined)
        .catch((err: unknown) => {
          if (this.#stopped) {
            return;
          }
          const rawCode =
            typeof err === "object" && err !== null && "code" in err
              ? (err as { code?: unknown }).code
              : undefined;
          console.warn(
            JSON.stringify({
              event: "warm_failover_sync_tick_failed",
              code: typeof rawCode === "string" ? rawCode : "INTERNAL_ERROR",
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

  /** Stops the background loop and awaits any in-flight tick. */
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

  /** Page past unavailable sites without loading the entire backlog. */
  async *#dueSites(now: Date): AsyncGenerator<SiteDueForWarmFailoverSyncRow> {
    const pageSize = MAX_WARM_SYNCS_PER_TICK * 4;
    let after: SiteDueForWarmFailoverSyncRow | undefined;
    while (!this.#stopped) {
      const page = await listSitesDueForWarmFailoverSync(this.dbClient.db, now, pageSize, after);
      yield* page;
      if (page.length < pageSize) return;
      after = page.at(-1);
    }
  }

  /** Enqueues due `warm_sync` backups up to `MAX_WARM_SYNCS_PER_TICK` active/enqueued slots. */
  public async tick(now: Date = new Date()): Promise<{ enqueued: number; skipped: number }> {
    if (this.#stopped || (this.config && !isBackupAvailable(this.config.runtimeBackend))) {
      return { enqueued: 0, skipped: 0 };
    }

    const [activeRow] = await this.dbClient.db
      .select({ count: sql<number>`count(*)::int` })
      .from(operations)
      .innerJoin(siteBackups, eq(siteBackups.operationId, operations.id))
      .where(
        and(
          eq(operations.kind, "site.backups.create"),
          eq(siteBackups.kind, "warm_sync"),
          inArray(operations.status, [...ACTIVE_OPERATION_LOCK_STATUSES]),
        ),
      );
    const activeWarmSyncs = Number(activeRow?.count ?? 0);
    if (activeWarmSyncs >= MAX_WARM_SYNCS_PER_TICK) {
      return { enqueued: 0, skipped: 0 };
    }

    const remainingSlots = MAX_WARM_SYNCS_PER_TICK - activeWarmSyncs;
    let enqueued = 0;
    let skipped = 0;
    for await (const candidate of this.#dueSites(now)) {
      if (this.#stopped) {
        break;
      }
      if (candidate.hostStatus !== "ready") {
        skipped += 1;
        continue;
      }
      if (
        candidate.hostTransportMode === "remote-outbound" &&
        this.nodeRouter &&
        !this.nodeRouter.isTunnelConnected(candidate.hostId, "docker-executor")
      ) {
        skipped += 1;
        continue;
      }

      const target = await getBackupTargetRow(this.dbClient.db, candidate.warmFailoverTargetId);
      const targetUsable =
        target !== null &&
        target.kind === "s3" &&
        target.enabled &&
        target.archivedAt === null &&
        (!target.legacySettings || Object.keys(target.config).length > 0);
      if (!targetUsable) {
        skipped += 1;
        continue;
      }

      const intervalMs = candidate.warmFailoverIntervalMinutes * 60_000;
      const intervalBucket = Math.floor(now.getTime() / intervalMs);
      const key = `${WARM_SYNC_IDEMPOTENCY_KEY_PREFIX}${candidate.siteId}:${String(candidate.warmFailoverIntervalMinutes)}:${String(intervalBucket)}`;

      try {
        const result = await this.dbClient.db.transaction((tx) =>
          SiteBackupsService.enqueueBackupTx(
            tx,
            {
              id: candidate.siteId,
              organizationId: candidate.organizationId,
              status: candidate.status,
            },
            {
              kind: "warm_sync",
              idempotencyKey: key,
              explicitTargetIds: [candidate.warmFailoverTargetId],
              targetHostId: candidate.hostId,
            },
          ),
        );
        if (result.idempotentReplay) {
          skipped += 1;
        } else {
          enqueued += 1;
          if (enqueued >= remainingSlots) break;
        }
      } catch (err: unknown) {
        if (hasErrorCode(err, "RESOURCE_LOCKED") || isTargetNotConfiguredError(err)) {
          skipped += 1;
          continue;
        }
        if (hasErrorCode(err, "IDEMPOTENCY_CONFLICT")) {
          // Log only the stable code so the idempotency key is never emitted.
          console.warn(
            JSON.stringify({
              event: "warm_failover_sync_not_queued",
              code: "IDEMPOTENCY_CONFLICT",
            }),
          );
          skipped += 1;
          continue;
        }
        throw err;
      }
    }

    if (enqueued > 0) {
      this.outboxWorker.triggerAsync();
    }
    return { enqueued, skipped };
  }
}
