import { dueSlots, scheduledTargets, type TargetSlot } from "./target-schedule.js";
import { Inject, Injectable, Optional } from "@nestjs/common";
import { PLATFORM_OPS_ORG_ID, isBackupAvailable } from "@hosting-panel/contracts";
import {
  ACTIVE_OPERATION_LOCK_STATUSES,
  and,
  anyUsableTarget,
  appendAuditEvent,
  asc,
  backupTargets,
  resolveEffectiveTargets,
  insertPanelBackupCopies,
  countNightlyRunResults,
  desc,
  enqueueOperationTransactional,
  eq,
  type EffectiveTarget,
  findNextNightlySite,
  finishNightlyRun,
  inArray,
  insertSiteBackup,
  isNotNull,
  listOrphanSiteIdsWithBackupsBefore,
  lockNightlyRunState,
  lt,
  not,
  operations,
  organizations,
  platformInstallations,
  resolvePanelTargets,
  siteBackups,
  sites,
  sql,
  startNightlyRun,
  type DatabaseClient,
  type DatabaseExecutor,
  type HostingPanelDatabase,
} from "@hosting-panel/database";
import { enqueueAppStackPrune, listAppStackPruneCandidates } from "../app-stacks/app-stack-backup-retention.js";
import { AppStackNightlyBackupsService } from "../app-stacks/app-stack-nightly-backups.service.js";
import {
  ControlPlaneLeaderService,
  loopLeaseTtlMs,
  runWithLeaderIfEnabled,
} from "../runtime/control-plane-leader.service.js";
import { BACKUP_OPERATION_KINDS, OutboxWorkerService } from "../runtime/outbox-worker.service.js";
import {
  CONTROL_PLANE_CONFIG_TOKEN,
  DATABASE_CLIENT_TOKEN,
  type ControlPlaneRuntimeConfig,
} from "../tokens.js";
import { WARM_SYNC_RETENTION_MS } from "./backup-retention.js";
import { PANEL_BACKUP_STEPS } from "./panel-backup-applier.js";
import { BACKUP_LEASE_MS } from "./site-backups-applier.js";
import { SITE_BACKUP_PRUNE_STEPS, SiteBackupsService } from "./site-backups.service.js";

const PLATFORM_OPS_ORG_SLUG = "platform-ops";
const MS_PER_DAY = 86_400_000;

function isResourceLockedError(err: unknown): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    "code" in err &&
    (err as { code?: unknown }).code === "RESOURCE_LOCKED"
  );
}

/** The key names another request of the same organisation: the repository refuses it, and its message carries the key. */
function isIdempotencyConflictError(err: unknown): boolean {
  return typeof err === "object" && err !== null && "code" in err && (err as { code?: unknown }).code === "IDEMPOTENCY_CONFLICT";
}

/**
 * Schedules nightly UTC site backups one site at a time, then queues orphan prunes, the clean-up of application backups
 * and the panel copy. Once the sites' run is over, the applications that have their switch on are saved, one after
 * another, over the ticks that follow (ADR-0038 K12).
 */
@Injectable()
export class BackupSchedulerService {
  #timer: NodeJS.Timeout | null = null;
  #stopped = false;
  #running: Promise<void> | null = null;
  #inFlightTicks = 0;
  /** The UTC day on which this scheduler listed the applications with no usable destination; later ticks of the day skip it. */
  #applicationsListedOn: string | null = null;

  public constructor(
    @Inject(DATABASE_CLIENT_TOKEN) private readonly dbClient: DatabaseClient,
    @Inject(CONTROL_PLANE_CONFIG_TOKEN) private readonly config: ControlPlaneRuntimeConfig,
    @Inject(OutboxWorkerService) private readonly outboxWorker: OutboxWorkerService,
    @Inject(AppStackNightlyBackupsService) private readonly applicationNights: AppStackNightlyBackupsService,
    @Optional() @Inject(ControlPlaneLeaderService) private readonly leader?: ControlPlaneLeaderService,
  ) {}

  /** Starts the polling timer when configured with a positive interval. */
  public startBackgroundLoop(
    intervalMs: number | null | undefined = this.config.backupScheduleIntervalMs,
  ): void {
    if (this.#stopped || this.#timer || !intervalMs || intervalMs <= 0) {
      return;
    }

    const ttlMs = loopLeaseTtlMs(intervalMs);
    const run = (): void => {
      if (this.#stopped || this.#running || this.#inFlightTicks > 0) {
        return;
      }
      this.#running = runWithLeaderIfEnabled(
        this.leader,
        "loop:backup-scheduler",
        ttlMs,
        () => (this.#stopped ? undefined : this.tick()),
      )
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
              event: "backup_scheduler_tick_failed",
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

  /** Stops the background polling loop and awaits any tick currently in progress. */
  public async stop(): Promise<void> {
    this.#stopped = true;
    if (this.#timer !== null) {
      clearInterval(this.#timer);
      this.#timer = null;
    }
    await this.#running;
  }

  /** Evaluates the current UTC schedule and queues at most one nightly site backup or finishes the run. */
  public async tick(now: Date = new Date()): Promise<void> {
    if (!isBackupAvailable(this.config.runtimeBackend)) {
      return;
    }

    const today = now.toISOString().slice(0, 10);
    const hourUtc = now.getUTCHours();

    this.#inFlightTicks += 1;
    let shouldTriggerOutbox: boolean;
    let applicationsListed = false;
    let nightsQueued = false;
    let nightsFailure: unknown = null;
    try {
      shouldTriggerOutbox = await this.dbClient.db.transaction(async (tx) => {
        // No enabled, non-archived target (including private destinations) → no run for the sites: no run state, no rows, no audit.
        // The applications still get their clean-up, which needs no destination to close the rows left open.
        if (!(await anyUsableTarget(tx, "scheduler"))) {
          const cleanUp = await this.#cleanUpApplicationsOnly(tx, now, today, hourUtc);
          applicationsListed = cleanUp.listed;
          return cleanUp.queued;
        }
        // Lock the default_site policy row (it carries the run state) for the full tick so concurrent ticks never interleave.
        const locked = await lockNightlyRunState(tx);
        if (!locked) {
          return false;
        }

        let runState = locked;
        if (runState.nightlyRunStartedAt === null) {
          const started = await startNightlyRun(tx, today, hourUtc, now);
          if (!started) {
            // A nightly run already queues the panel after the sites and captures their new keys.
            if (this.config.panelDump) {
              const { revision, pending } = await panelKeyCoverage(tx);
              if (pending.length && await this.#enqueuePanelBackup(tx, `keys-${revision}-${Math.floor(now.getTime() / 1800000)}`, undefined, pending)) {
                return true;
              }
            }
            return this.#runCustom(tx, now);
          }
          runState = started;
        }

        const runStartedAt = runState.nightlyRunStartedAt!;

        const [activeRow] = await tx
          .select({ count: sql<number>`count(*)::int` })
          .from(operations)
          .where(
            and(
              inArray(operations.kind, BACKUP_OPERATION_KINDS),
              inArray(operations.status, ACTIVE_OPERATION_LOCK_STATUSES),
            ),
          );
        if ((activeRow?.count ?? 0) > 0) {
          return false;
        }

        const rowStartedAt = now.getTime() < runStartedAt.getTime() ? runStartedAt : now;
        while (true) {
          const site = await findNextNightlySite(tx, runStartedAt);
          if (!site) {
            break;
          }
          try {
            // Nested savepoint isolates lock/unique errors so a busy site never aborts the tick tx.
            await tx.transaction(async (sp) => {
              const enqueued = await SiteBackupsService.enqueueBackupTx(sp, site, {
                kind: "nightly",
                scheduledTargets: await scheduledTargets(sp, await resolveEffectiveTargets(sp, site.id)),
              });
              // Align startedAt with tick clock so synthetic/adjusted ticks stay >= nightlyRunStartedAt.
              await sp
                .update(siteBackups)
                .set({ startedAt: rowStartedAt })
                .where(eq(siteBackups.id, enqueued.backupId));
            });
            return true;
          } catch (err: unknown) {
            if (isResourceLockedError(err)) {
              await insertSiteBackup(tx, {
                siteId: site.id,
                kind: "nightly",
                status: "failed",
                operationId: null,
                problem: "site_busy",
                startedAt: rowStartedAt,
              });
            } else {
              throw err;
            }
          }
        }

        // Include archived targets with surviving copies. The pruner applies each destination's own cutoff.
        const [shortest] = await tx.select({ days: sql<number | null>`min(${backupTargets.retentionDays})` }).from(backupTargets);
        const days = Math.min(shortest?.days ?? runState.retentionDays, runState.retentionDays);
        const cutoff = new Date(now.getTime() - days * MS_PER_DAY);
        const warmCutoff = new Date(now.getTime() - WARM_SYNC_RETENTION_MS);
        const orphanSiteIds = await listOrphanSiteIdsWithBackupsBefore(tx, cutoff);
        const warmSyncOrphanSiteIds = await listOrphanSiteIdsWithWarmSyncBackups(tx);
        const expiredWarmSyncLiveSiteIds = await listLiveSiteIdsWithExpiredWarmSync(tx, warmCutoff);
        const siteIdsToPrune = [
          ...new Set([...orphanSiteIds, ...warmSyncOrphanSiteIds, ...expiredWarmSyncLiveSiteIds]),
        ].sort();
        let pruned = 0;
        if (siteIdsToPrune.length > 0) {
          await ensurePlatformOpsOrg(tx);
          for (const siteIdToPrune of siteIdsToPrune) {
            try {
              await tx.transaction(async (sp) => {
                const [lastHostOp] = await sp
                  .select({ targetHostId: operations.targetHostId })
                  .from(operations)
                  .where(
                    and(
                      eq(operations.resourceId, siteIdToPrune),
                      isNotNull(operations.targetHostId),
                    ),
                  )
                  .orderBy(desc(operations.submittedAt), desc(operations.id))
                  .limit(1);
                const lastTargetHostId = lastHostOp?.targetHostId ?? null;
                await enqueueOperationTransactional(sp as unknown as HostingPanelDatabase, {
                  organizationId: PLATFORM_OPS_ORG_ID,
                  kind: "site.backups.prune",
                  resourceType: "site",
                  resourceId: siteIdToPrune,
                  ...(lastTargetHostId ? { targetHostId: lastTargetHostId } : {}),
                  lockKey: `site:${siteIdToPrune}`,
                  leaseDurationMs: BACKUP_LEASE_MS,
                  steps: SITE_BACKUP_PRUNE_STEPS,
                  outboxPayload: { siteId: siteIdToPrune },
                });
              });
              pruned += 1;
            } catch (err: unknown) {
              if (!isResourceLockedError(err)) {
                throw err;
              }
            }
          }
        }

        // A busy application is asked again the next night. The key is the run's own day, like the audit row's and the
        // panel copy's, so a run that ends after midnight does not take the key of the night that follows.
        const applicationsQueued = await enqueueAppStackPrunes(tx, now, runState.lastNightlyRunOn ?? today);

        const counts = await countNightlyRunResults(tx, runStartedAt);
        await appendAuditEvent(tx as unknown as HostingPanelDatabase, {
          actorId: null,
          actorType: "system",
          organizationId: null,
          action: "backups.nightly_run",
          targetType: "backups",
          targetId: null,
          details: {
            date: runState.lastNightlyRunOn ?? today,
            enqueued: counts.enqueued,
            busy: counts.busy,
            pruned,
          },
        });
        const panelQueued = await this.#enqueuePanelBackup(tx, runState.lastNightlyRunOn ?? today);
        await finishNightlyRun(tx);

        return pruned > 0 || applicationsQueued > 0 || panelQueued;
      });
      // After the commit, in transactions of its own: the sites' run is done, or has not begun. A failure here must not
      // keep the outbox from the work this tick has queued, so it is raised once the worker is awake.
      try {
        nightsQueued = await this.applicationNights.run(now);
      } catch (err: unknown) {
        nightsFailure = err;
      }
    } finally {
      this.#inFlightTicks -= 1;
    }
    // After the commit: a transaction that rolls back leaves the day unlisted, so the next tick lists again.
    if (applicationsListed) {
      this.#applicationsListedOn = today;
    }

    if (shouldTriggerOutbox || nightsQueued) {
      this.outboxWorker.triggerAsync();
    }
    if (nightsFailure !== null) {
      throw nightsFailure;
    }
  }

  /**
   * The night's work on a server with no usable destination: the applications' clean-up from the schedule hour on, and
   * no run state of the sites. The applications are listed once a UTC day (`listed`; the caller keeps the day once the
   * transaction has committed), so the tick every few seconds costs one query for the rest of the day.
   */
  async #cleanUpApplicationsOnly(
    tx: DatabaseExecutor,
    now: Date,
    today: string,
    hourUtc: number,
  ): Promise<{ listed: boolean; queued: boolean }> {
    if (this.#applicationsListedOn === today) {
      return { listed: false, queued: false };
    }
    // The lock of the nightly run, so concurrent ticks never interleave; it is not written.
    const locked = await lockNightlyRunState(tx);
    if (!locked || hourUtc < locked.scheduleHourUtc) {
      return { listed: false, queued: false };
    }
    // A busy application is asked again the next night.
    return { listed: true, queued: (await enqueueAppStackPrunes(tx, now, today)) > 0 };
  }

  /** Custom passes use the same policy lock and worker budget as inherited runs. */
  async #runCustom(tx: DatabaseExecutor, now: Date): Promise<boolean> {
    const slots = await dueSlots(tx, now, "siteProgress");
    if (!slots.length) return false;
    const [active] = await tx.select({ id: operations.id }).from(operations)
      .where(and(inArray(operations.kind, BACKUP_OPERATION_KINDS), inArray(operations.status, ACTIVE_OPERATION_LOCK_STATUSES)))
      .limit(1);
    if (active) return false;
    for (const slot of slots) {
      const site = await findNextNightlySite(tx, now, slot);
      const siteProgress = { day: slot.day, after: site?.id ?? null };
      if (site) {
        const targets = await scheduledTargets(tx, await resolveEffectiveTargets(tx, site.id), slot);
        if (targets.length) {
          try {
            await tx.transaction(async (sp) => {
              await SiteBackupsService.enqueueBackupTx(sp, site, { kind: "nightly", scheduledTargets: targets });
            });
          } catch (err) {
            if (!isResourceLockedError(err)) throw err;
            return false;
          }
        }
      }
      const queued = site ? false : await this.#enqueuePanelBackup(tx, slot.day, slot);
      await tx.update(backupTargets).set({ siteProgress }).where(eq(backupTargets.id, slot.targetId));
      if (site || queued) return true;
    }
    return false;
  }

  /**
   * Queues tonight's panel copy after the sites (only when the panel policy names a usable target); a busy lock never
   * fails the run, and neither does a key another request already took (#354): that fails the panel copy of the night
   * alone, and the run is finished like any other.
   */
  async #enqueuePanelBackup(tx: DatabaseExecutor, date: string, slot?: TargetSlot, pending?: EffectiveTarget[]): Promise<boolean> {
    if (!this.config.panelDump) return false;
    const targets = pending ?? await scheduledTargets(tx, await resolvePanelTargets(tx), slot);
    if (!targets.length) {
      return false;
    }
    await ensurePlatformOpsOrg(tx);
    try {
      const queued = await enqueueOperationTransactional(tx as unknown as HostingPanelDatabase, {
        organizationId: PLATFORM_OPS_ORG_ID,
        kind: "panel.backups.create",
        resourceType: "host",
        resourceId: "panel",
        idempotencyKey: `panel-backup:${date}${slot ? ":" + slot.targetId : ""}`,
        lockKey: "panel:db",
        leaseDurationMs: BACKUP_LEASE_MS,
        steps: PANEL_BACKUP_STEPS,
        outboxPayload: {},
      });
      if (pending && queued.idempotentReplay) return false;
      if (!queued.idempotentReplay) {
        if (slot || pending) await insertPanelBackupCopies(tx, queued.operation.id, targets);
        await appendAuditEvent(tx as unknown as HostingPanelDatabase, {
          actorId: null,
          actorType: "system",
          organizationId: null,
          action: "panel.backups.create",
          targetType: "backups",
          targetId: null,
          details: { operationId: queued.operation.id },
        });
      }
      return true;
    } catch (err: unknown) {
      if (isResourceLockedError(err)) {
        return false;
      }
      if (isIdempotencyConflictError(err)) {
        // The code only: the error's message carries the key. The enqueue ran in a savepoint of its own, so the tick's
        // transaction is intact and the run still finishes.
        console.warn(JSON.stringify({ event: "panel_backup_not_queued", code: "IDEMPOTENCY_CONFLICT" }));
        return false;
      }
      throw err;
    }
  }
}

/**
 * Lists distinct deleted site IDs that still have any non-running warm_sync backup row,
 * so warm_sync cleanup does not wait for the standard nightly retentionDays window.
 */
async function listOrphanSiteIdsWithWarmSyncBackups(tx: DatabaseExecutor): Promise<string[]> {
  const rows = await tx
    .selectDistinct({ siteId: siteBackups.siteId })
    .from(siteBackups)
    .where(
      and(
        eq(siteBackups.kind, "warm_sync"),
        not(eq(siteBackups.status, "running")),
        sql`not exists (select 1 from ${sites} where ${sites.id} = ${siteBackups.siteId})`,
      ),
    )
    .orderBy(asc(siteBackups.siteId));
  return rows.map((row) => row.siteId);
}

/**
 * Lists distinct live site IDs that have at least one non-running warm_sync backup older than
 * warmCutoff that is not that site's newest succeeded warm_sync row (matching selectExpired).
 */
async function listLiveSiteIdsWithExpiredWarmSync(
  tx: DatabaseExecutor,
  warmCutoff: Date,
): Promise<string[]> {
  const rows = await tx
    .selectDistinct({ siteId: siteBackups.siteId })
    .from(siteBackups)
    .innerJoin(sites, eq(sites.id, siteBackups.siteId))
    .where(
      and(
        eq(siteBackups.kind, "warm_sync"),
        not(eq(siteBackups.status, "running")),
        lt(siteBackups.startedAt, warmCutoff),
        sql`${siteBackups.id} IS DISTINCT FROM (
          SELECT sb_latest.id
          FROM site_backups AS sb_latest
          WHERE sb_latest.site_id = ${siteBackups.siteId}
            AND sb_latest.kind = 'warm_sync'
            AND sb_latest.status = 'succeeded'
          ORDER BY sb_latest.started_at DESC, sb_latest.id DESC
          LIMIT 1
        )`,
      ),
    )
    .orderBy(asc(siteBackups.siteId));
  return rows.map((row) => row.siteId);
}

/**
 * Applications: backups past the retention rule go, and rows an interrupted action left open are closed (ADR-0038 K7).
 * One request per application and UTC day, whichever path of the tick asks, so a destination gained or lost during
 * the night never gives an application two. Returns how many were queued.
 */
async function enqueueAppStackPrunes(tx: DatabaseExecutor, now: Date, today: string): Promise<number> {
  let queued = 0;
  const applications = await listAppStackPruneCandidates(tx, now);
  if (applications.length > 0) {
    await ensurePlatformOpsOrg(tx);
    for (const stackId of applications) {
      if (await enqueueAppStackPrune(tx, stackId, `app-prune:${stackId}:${today}`)) {
        queued += 1;
      }
    }
  }
  return queued;
}

/** Creates the platform operations organization once an installation exists. */
export async function ensurePlatformOpsOrg(tx: DatabaseExecutor): Promise<void> {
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

/** Only a completed copy queued after the latest key change counts. */
export async function panelKeyCoverage(db: DatabaseExecutor) {
  const result = await db.execute(sql`SELECT key_revision FROM backup_policies WHERE scope = 'panel'`);
  const revision = Number(result.rows[0]?.key_revision ?? 0);
  const pending: EffectiveTarget[] = [];
  if (!revision) return { revision, pending, covered: true };
  const targets = await resolvePanelTargets(db);
  for (const target of targets) {
    const copies = await db.execute(sql`SELECT 1 FROM panel_backup_copies WHERE target_id = ${target.targetId}
      AND key_revision = ${revision} AND status = 'succeeded' LIMIT 1`);
    if (!copies.rows.length) pending.push(target);
  }
  return { revision, pending, covered: targets.length > 0 && pending.length === 0 };
}
