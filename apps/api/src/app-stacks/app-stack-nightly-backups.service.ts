import { resolveCopy } from "../backups/owner-archives.js";
import { resolveDispatchTarget } from "../backups/cloud-connections.js";
import { TenantBackupKeysService } from "../ha/tenant-backup-keys.service.js";
import { isAmbiguousError, normalizeBackupProblem } from "../backups/site-backups-applier.js";
import { dueSlots, scheduledTargets, type TargetSlot } from "../backups/target-schedule.js";
import { Inject, Injectable, Optional } from "@nestjs/common";
import {
  CloudBackupTargetSchema, type BackupJobStatus,
  APP_AUDIT_ACTIONS,
  appStackScheduledBackupSkip,
  isBackupAvailable,
  isLocalBackupTarget,
  type AppStackBackupSkipReason,
} from "@hosting-panel/contracts";
import {
  AppStackBackupRepositoryError,
  AppStackRepositoryError,
  appStackBackups, appStackBackupCopies, appStacks, operations, claimBackupTransfer, completeBackupTransfer,
  settleAppStackBackupAggregate, settleAppStackBackupCopy,
  backupTargets, recordTargetTest, sql,
  eq,
  appStackNightlyBackupKey,
  appendAuditEvent,
  enqueueAppStackBackupTransactional,
  getAppStackLockHolder,
  getAppStackTargetIds,
  getNightlyRunState,
  hasActiveAppStackBackupOperation,
  hasAppStackNightlySummary,
  listAppStackVolumes,
  listDueAppStackBackupSchedules,
  lockAppStackBackupSchedule,
  lockNightlyRunState,
  markAppStackBackupSchedule,
  resolveAppStackBackupTargets,
  tallyAppStackNightlyRun,
  type DatabaseClient,
  type DueAppStackBackup,
  type HostingPanelDatabase,
} from "@hosting-panel/database";
import type { DockerExecutorPort } from "@hosting-panel/executor-contracts";
import { canonicalRequestHash } from "../common/request-hash.js";
import { NodeRouterService, type ResolvedSiteExecutor } from "../nodes/node-router.service.js";
import { CONTROL_PLANE_CONFIG_TOKEN, DATABASE_CLIENT_TOKEN, DOCKER_EXECUTOR_TOKEN, type ControlPlaneRuntimeConfig } from "../tokens.js";
import { appStackBackupsAvailable } from "./app-stack-backup-runtime.js";

/** The record of the applications' night, apart from the sites' `backups.nightly_run`, which keeps its four keys. */
const NIGHT_SUMMARY_ACTION = "backups.app_nightly_run";

type Targets = Awaited<ReturnType<typeof resolveAppStackBackupTargets>>;

/** What happened to one application on this pass. */
type Dealt =
  /** A backup is queued: the next application waits for it. */
  | "queued"
  /** The night is over for this application, one way or the other (or it is gone): ask for the next. */
  | "closed"
  /** Held for now (the clean-up has it, or the default has no destination yet): it is asked again on a later pass of the same run day. */
  | "later"
  /** Nothing can be saved on this pass: the destination is busy answering someone else. */
  | "stop";

function hasCode(err: unknown, code: string): boolean {
  return typeof err === "object" && err !== null && "code" in err && (err as { code?: unknown }).code === code;
}

/**
 * The applications' part of the night (ADR-0038 K12). It starts when the sites' run is over, for the day that run was
 * for, and saves the applications whose switch is on one after another: the next is queued only when no backup or
 * restore of an application is waiting or running on the host. It never stops an application it will not save: the
 * status, the data and the room at the destination are checked first, and the reason of a skip is kept on the
 * application's own row.
 */
@Injectable()
export class AppStackNightlyBackupsService {
  /** The run day whose record this process has settled, so the passes of the rest of the day do not look again. */
  #summarisedOn: string | null = null;

  public constructor(
    @Inject(DATABASE_CLIENT_TOKEN) private readonly dbClient: DatabaseClient,
    @Inject(CONTROL_PLANE_CONFIG_TOKEN) private readonly config: ControlPlaneRuntimeConfig,
    @Inject(DOCKER_EXECUTOR_TOKEN) private readonly executor: DockerExecutorPort,
    @Optional() @Inject(NodeRouterService) private readonly nodeRouter?: NodeRouterService,
    @Optional() @Inject(TenantBackupKeysService) private readonly keys?: TenantBackupKeysService,
  ) {}

  /** One pass. True when a backup was queued, so the caller wakes the worker. */
  public async run(now = new Date()): Promise<boolean> {
    const db = this.dbClient.db;
    if (!isBackupAvailable(this.config.runtimeBackend)) return false;
    if (!this.nodeRouter && !appStackBackupsAvailable(this.executor, this.config.runtimeBackend)) return false;
    await this.#deliver(now);
    await this.#probe(now);
    const state = await getNightlyRunState(db);
    // The sites come first: a run that is still going, or none yet, leaves the applications for a later pass.
    if (!state || state.nightlyRunStartedAt !== null) return false;
    if (state.lastNightlyRunOn === null) return this.#custom(now);
    const runDay = state.lastNightlyRunOn;

    let after: string | null = null;
    let waiting = false;
    for (;;) {
      // One at a time: the application the last pass queued is saved before the next one is stopped.
      if (await hasActiveAppStackBackupOperation(db)) return false;
      const [due] = await listDueAppStackBackupSchedules(db, { runDay, after, limit: 1 });
      if (!due) break;
      after = due.stackId;
      const dealt = await this.#deal(due, runDay);
      if (dealt === "queued") return true;
      if (dealt === "stop") return false;
      if (dealt === "later") waiting = true;
    }
    if (!waiting) await this.#summarise(runDay);
    return this.#custom(now);
  }

  /** Refresh at most one stale cloud probe per pass. */
  async #probe(now: Date) {
    const db = this.dbClient.db;
    const cutoff = new Date(now.getTime() - 6 * 3_600_000);
    const [target] = await db.select({ id: backupTargets.id, organizationId: backupTargets.organizationId }).from(backupTargets)
      .where(sql`kind='cloud' AND enabled AND archived_at IS NULL AND (last_test_at IS NULL OR last_test_at < ${cutoff.toISOString()})`)
      .orderBy(sql`last_test_at NULLS FIRST`).limit(1);
    if (!target) return;
    try {
      const dispatch = await resolveDispatchTarget(db, this.config.secretsMasterKey, target.id, target.organizationId ?? undefined);
      if (!dispatch) throw new Error();
      const answer = await this.executor.backups({ action: "test", target: dispatch });
      await recordTargetTest(db, target.id, {
        at: now, outcome: answer.outcome, problem: answer.problem,
        availableBytes: answer.availableBytes ?? null, totalBytes: answer.totalBytes ?? null,
      });
    } catch (error) {
      if (!hasCode(error, "RESOURCE_LOCKED")) {
        await recordTargetTest(db, target.id, { at: now, outcome: "failed", problem: "unreachable" });
      }
    }
  }

  /** Sends only the encrypted stage, pinned to its original worker, tenant and key version. */
  async #deliver(now: Date) {
    const db = this.dbClient.db;
    const claim = await claimBackupTransfer(db, "stack", now);
    if (!claim) return;
    const [row] = await db.select({
      copy: appStackBackupCopies, backup: appStackBackups, hostId: operations.targetHostId,
      owner: appStacks.organizationId, deleted: appStacks.deletedAt,
      targetOwner: backupTargets.organizationId, enabled: backupTargets.enabled, archived: backupTargets.archivedAt,
    }).from(appStackBackupCopies)
      .innerJoin(appStackBackups, eq(appStackBackups.id, appStackBackupCopies.backupId))
      .innerJoin(appStacks, eq(appStacks.id, appStackBackups.stackId))
      .innerJoin(operations, eq(operations.id, appStackBackups.operationId))
      .innerJoin(backupTargets, eq(backupTargets.id, appStackBackupCopies.targetId))
      .where(eq(appStackBackupCopies.id, claim.copyId));
    if (!row) {
      await completeBackupTransfer(db, claim, "interrupted", now);
      return;
    }
    const { copy, backup, hostId } = row;
    let sent = claim.poll;
    const send = async (): Promise<BackupJobStatus | null> => {
      if (copy.status !== "running" || !copy.jobId || (hostId && !this.nodeRouter)) return null;
      const executor = hostId ? await this.nodeRouter!.getExecutorForHost(hostId) : this.executor;
      if (claim.poll) return executor.backups({ action: "status", jobId: claim.jobId });
      if (!row.enabled || row.archived || row.deleted || row.owner !== backup.organizationId ||
        (row.targetOwner && row.targetOwner !== backup.organizationId)) return null;
      const dispatch = await resolveCopy(db, this.config.secretsMasterKey, copy.targetId, copy.id, backup.organizationId, true);
      const target = CloudBackupTargetSchema.safeParse(dispatch?.target);
      if (!target.success) return null;
      const organizationId = backup.organizationId;
      const keyVersion = copy.backupKeyVersion;
      if (keyVersion !== null && (!this.keys || copy.backupKeyOrganizationId !== organizationId)) return null;
      const key = keyVersion !== null ? await this.keys!.resolveDecryptedTenantBackupKeyByVersion(organizationId, keyVersion) : null;
      sent = true;
      return executor.backups({
        action: "stackStart", jobId: claim.jobId, stackId: backup.stackId, organizationId,
        volumeKeys: backup.volumeKeys, target: target.data, ownerArchive: dispatch?.ownerArchive,
        ...(key && keyVersion !== null ? { backupKeyOverride: key.backupKey, repoKeyScope: { organizationId, keyVersion } } : {}),
        transfer: { action: "send", sourceJobId: copy.jobId, snapshotId: claim.snapshotId },
      });
    };
    let job;
    try {
      job = await send();
    } catch (error) {
      if (claim.poll || (sent && isAmbiguousError(error))) return;
      job = sent && hasCode(error, "RESOURCE_LOCKED")
        ? { state: "failed" as const, failure: "repository_locked" as const }
        : null;
    }
    // The next claim polls after the 30-second dispatch grace period.
    if (job?.state === "running" || (job?.state === "unknown" && !claim.poll)) return;
    const snapshot = job?.state === "succeeded" ? job.snapshot : null;
    const problem = snapshot ? null : job?.state === "failed" ? normalizeBackupProblem(job.failure) : "interrupted";
    await db.transaction(async (tx) => {
      if (await completeBackupTransfer(tx, claim, problem, now) !== "settle") return;
      await settleAppStackBackupCopy(tx, copy.id, snapshot
        ? { status: "succeeded", snapshotId: snapshot.snapshotId, sizeBytes: snapshot.totalBytes }
        : { status: "failed", problem });
      await settleAppStackBackupAggregate(tx, backup.id);
    });
  }

  /** The application switch still gates a target with its own calendar. */
  async #custom(now: Date): Promise<boolean> {
    const db = this.dbClient.db;
    for (const slot of await dueSlots(db, now, "appProgress")) {
      const [due] = await listDueAppStackBackupSchedules(db, { runDay: null, after: slot.after, limit: 1 });
      if (due && !appStackScheduledBackupSkip(due.status)) {
        const targets = await scheduledTargets(db, await resolveAppStackBackupTargets(db, due.stackId), slot);
        if (targets.length) {
          if (await hasActiveAppStackBackupOperation(db)) return false;
          const resolved = this.nodeRouter
            ? await this.nodeRouter.getExecutorForAppStack(due.stackId, { requireAvailable: false })
            : { hostId: null, isRemote: false, executor: this.executor };
          if (!appStackBackupsAvailable(resolved.executor, this.config.runtimeBackend)) return false;
          const room = await this.#room(targets, resolved);
          if (room === "busy") return false;
          if (room === "ok") {
            const result = await this.queue(due, slot.day, slot, now);
            if (result === "queued") return true;
            if (result === "stop") return false;
          }
        }
      }
      await db.transaction(async (tx) => {
        await lockNightlyRunState(tx);
        const current = (await dueSlots(tx, now, "appProgress")).find((s) => s.targetId === slot.targetId);
        if (current?.day === slot.day && current.after === slot.after) {
          await tx.update(backupTargets).set({ appProgress: { day: slot.day, after: due?.stackId ?? null } })
            .where(eq(backupTargets.id, slot.targetId));
        }
      });
    }
    return false;
  }

  async #deal(due: DueAppStackBackup, runDay: string): Promise<Dealt> {
    const status = appStackScheduledBackupSkip(due.status);
    if (status !== null) return this.#close(due, runDay, status);
    const volumes = await listAppStackVolumes(this.dbClient.db, { organizationId: due.organizationId, stackId: due.stackId });
    if (!volumes.some((volume) => volume.status === "present")) return this.#close(due, runDay, "no_data");
    // Whoever holds the application is read before the destination is asked: the question runs restic, and the answer
    // would be of no use to an application that cannot be saved now.
    const held = await this.#held(due, runDay);
    if (held !== null) return held;
    // Each application is saved where its own destinations say (ADR-0038 K14), so they are read one application at a time.
    const effective = await resolveAppStackBackupTargets(this.dbClient.db, due.stackId);
    if (effective.length === 0) return this.#noDestination(due, runDay);
    const targets = await scheduledTargets(this.dbClient.db, effective);
    if (!targets.length) return "closed";
    let resolved: ResolvedSiteExecutor;
    try {
      resolved = this.nodeRouter
        ? await this.nodeRouter.getExecutorForAppStack(due.stackId, { requireAvailable: false })
        : { hostId: null, isRemote: false, executor: this.executor };
    } catch {
      return "later";
    }
    if (!appStackBackupsAvailable(resolved.executor, this.config.runtimeBackend)) {
      return "later";
    }
    // A destination that would refuse the copy for lack of room is found out before the application is stopped for it.
    const room = await this.#room(targets, resolved);
    if (room === "busy") return "stop";
    if (room === "no_space") return this.#close(due, runDay, "no_space");
    return this.queue(due, runDay);
  }

  /**
   * Queues the backup of one application. Not a `#` method, so the test can run two of them at the same moment: the
   * transaction takes the lock of the sites' run state, so two API processes never queue an application each, and asks
   * again inside it whether a backup or a restore is waiting. It also reads the switch again, under the lock of the
   * switch's row (the switch route locks the same one): the list of the due applications and the question to the
   * destination were answered some time ago, and a customer who turned the switch off since is not stopped for a backup
   * (#407). The order of the locks is the run state, the switch's row, the application's row.
   */
  private async queue(due: DueAppStackBackup, runDay: string, slot?: TargetSlot, now = new Date()): Promise<Dealt> {
    const db = this.dbClient.db;
    const key = appStackNightlyBackupKey(due.stackId, runDay) + (slot ? ":" + slot.targetId : "");
    let queuedNow = false;
    let raced = false;
    try {
      await db.transaction(async (raw) => {
        const tx = raw as unknown as HostingPanelDatabase;
        await lockNightlyRunState(tx);
        // Switched off since the pass listed it, or already dealt with for this day by another process: nothing is queued,
        // the application is not touched, and the pass goes on to the next one.
        if (slot) {
          const current = (await dueSlots(tx, now, "appProgress")).find((s) => s.targetId === slot.targetId);
          if (current?.day !== slot.day || current.after !== slot.after) return;
        }
        const switchNow = await lockAppStackBackupSchedule(tx, due.stackId);
        if (switchNow === null || !switchNow.enabled || (!slot && switchNow.lastRunOn === runDay)) return;
        const selected = await scheduledTargets(tx, await resolveAppStackBackupTargets(tx, due.stackId), slot);
        if (!selected.length) return;
        // Another process queued one since this pass looked: this application waits for the next pass.
        if (await hasActiveAppStackBackupOperation(tx)) {
          raced = true;
          return;
        }
        const written = await enqueueAppStackBackupTransactional(tx, {
          organizationId: due.organizationId,
          stackId: due.stackId,
          kind: "stack.backup",
          sourceBackupId: null,
          // No user: the customer's hourly limit does not count the night's backup.
          requestedByUserId: null,
          idempotencyKey: key,
          requestHash: canonicalRequestHash({
            route: APP_AUDIT_ACTIONS.backupScheduled,
            organizationId: due.organizationId,
            stackId: due.stackId,
            body: { runDay },
          }),
          limited: false,
          backupKind: "scheduled",
          scheduledTargetIds: selected.map((t) => t.targetId),
        });
        if (slot) {
          await tx.update(backupTargets).set({ appProgress: { day: runDay, after: due.stackId } })
            .where(eq(backupTargets.id, slot.targetId));
        } else await markAppStackBackupSchedule(tx, { stackId: due.stackId, runDay, skip: null });
        // The answer of the key a mark that was lost still finds: the backup exists already, and says nothing new.
        if (written.idempotentReplay) return;
        // Ids of the panel's own rows only: no destination, path or snapshot.
        await appendAuditEvent(tx, {
          actorId: null,
          actorType: "system",
          organizationId: due.organizationId,
          action: APP_AUDIT_ACTIONS.backupScheduled,
          targetType: "app_stack",
          targetId: due.stackId,
          details: { operationId: written.operation.id, backupId: written.backup.id, status: written.stack.status },
        });
        queuedNow = true;
      });
    } catch (err) {
      if (slot && (err instanceof AppStackBackupRepositoryError || err instanceof AppStackRepositoryError || hasCode(err, "RESOURCE_LOCKED"))) return "closed";
      if (slot) throw err;
      return this.#refused(due, runDay, err);
    }
    if (raced) return "stop";
    return queuedNow ? "queued" : "closed";
  }

  /**
   * Null when nothing holds the application. Otherwise what the pass does with it: the platform's own clean-up and the
   * administrator's download of a backup (#61) are brief and ask nobody, so the application waits for them; anything
   * else is an operation of the customer's.
   */
  async #held(due: DueAppStackBackup, runDay: string): Promise<Dealt | null> {
    const holder = await getAppStackLockHolder(this.dbClient.db, due.stackId);
    if (holder === null) return null;
    if (holder.kind === "stack.prune" || holder.kind === "stack.download") return "later";
    return this.#close(due, runDay, "operation_in_progress");
  }

  /**
   * What a refusal at the last moment means: the application changed, the clean-up has it, or something else holds it.
   * An error that is none of these never stops the phase: that application is closed for the night as `queue_failed`, one
   * line says which and with what code, and the pass goes on to the next one.
   */
  async #refused(due: DueAppStackBackup, runDay: string, err: unknown): Promise<Dealt> {
    if (hasCode(err, "RESOURCE_LOCKED")) {
      // The lock was taken between the look and the insert: whoever has it now says what the application waits for.
      return (await this.#held(due, runDay)) ?? "later";
    }
    if (err instanceof AppStackRepositoryError) {
      if (err.code === "NOT_FOUND") return "closed";
      if (err.code === "INVALID_TRANSITION") {
        return this.#close(due, runDay, (err.status === undefined ? null : appStackScheduledBackupSkip(err.status)) ?? "operation_in_progress");
      }
    }
    if (err instanceof AppStackBackupRepositoryError) {
      if (err.code === "NO_DATA") return this.#close(due, runDay, "no_data");
      if (err.code === "NO_DESTINATION") return this.#noDestination(due, runDay);
    }
    return this.#failed(due, runDay, err);
  }

  /**
   * None of the destinations this application would be saved to can be used. When its administrator chose them, that is
   * recorded (the alert tells the administrator) and the default is never used instead; with no choice, the default has
   * no destination at all, which is the whole server's to fix: nothing is recorded and the night waits for one.
   */
  async #noDestination(due: DueAppStackBackup, runDay: string): Promise<Dealt> {
    if ((await getAppStackTargetIds(this.dbClient.db, due.stackId)) !== null) return this.#close(due, runDay, "no_destination");
    return "later";
  }

  /** One application's backup could not be queued, for a reason this phase does not know: it is closed, and the rest go on. */
  async #failed(due: DueAppStackBackup, runDay: string, err: unknown): Promise<Dealt> {
    // The id of the panel's own row and the code of the error: never the message, which may carry what a driver saw.
    const code = typeof err === "object" && err !== null && "code" in err && typeof (err as { code?: unknown }).code === "string" ? (err as { code: string }).code : "INTERNAL_ERROR";
    console.warn(JSON.stringify({ event: "app_nightly_backup_queue_failed", stackId: due.stackId, code }));
    return this.#close(due, runDay, "queue_failed");
  }

  async #close(due: DueAppStackBackup, runDay: string, skip: AppStackBackupSkipReason): Promise<Dealt> {
    await markAppStackBackupSchedule(this.dbClient.db, { stackId: due.stackId, runDay, skip });
    return "closed";
  }

  /**
   * Asks each destination the question the backup itself would meet first: the local guard's check of the room, or the
   * destination's own test. Only a lack of room skips the night; any other answer, and any other error, is the backup's
   * to settle (and to say). The answers are not stored: the administrator's own test of a destination keeps its record.
   * A test already running on the executor is left to finish: the pass waits.
   */
  async #room(targets: Targets, resolved: ResolvedSiteExecutor): Promise<"ok" | "no_space" | "busy"> {
    const noSpace: boolean[] = [];
    for (const target of targets) {
      const dispatch = await resolveDispatchTarget(this.dbClient.db, this.config.secretsMasterKey, target.targetId);
      if (dispatch === null || (resolved.isRemote && isLocalBackupTarget(dispatch))) {
        noSpace.push(false);
        continue;
      }
      try {
        const answer = await resolved.executor.backups({
          action: "test",
          target: dispatch,
          ...(resolved.isRemote ? { probeOnly: true } : {}),
        });
        noSpace.push(answer.outcome === "failed" && answer.problem === "no_space");
      } catch (err) {
        if (hasCode(err, "RESOURCE_LOCKED")) return "busy";
        noSpace.push(false);
      }
    }
    const refused = targets.some((target, index) => target.required && noSpace[index] === true) || noSpace.every(Boolean);
    return refused ? "no_space" : "ok";
  }

  /**
   * Every application of the night is dealt with: one record says how many were queued, how many skipped and why. It is
   * read and written under the lock of the sites' run state, so two API processes that finish the night together write
   * one record: the one that comes second finds it (#407).
   */
  async #summarise(runDay: string): Promise<void> {
    if (this.#summarisedOn === runDay) return;
    await this.dbClient.db.transaction(async (raw) => {
      const tx = raw as unknown as HostingPanelDatabase;
      await lockNightlyRunState(tx);
      if (await hasAppStackNightlySummary(tx, runDay)) return;
      const tally = await tallyAppStackNightlyRun(tx, runDay);
      if (tally.queued + tally.skipped === 0) return;
      await appendAuditEvent(tx, {
        actorId: null,
        actorType: "system",
        organizationId: null,
        action: NIGHT_SUMMARY_ACTION,
        targetType: "backups",
        targetId: null,
        details: { date: runDay, queued: tally.queued, skipped: tally.skipped, reasons: tally.reasons },
      });
    });
    this.#summarisedOn = runDay;
  }
}
