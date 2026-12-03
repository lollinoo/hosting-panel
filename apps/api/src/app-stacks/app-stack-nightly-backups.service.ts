import { Inject, Injectable } from "@nestjs/common";
import { APP_AUDIT_ACTIONS, appStackScheduledBackupSkip, type AppStackBackupSkipReason } from "@hosting-panel/contracts";
import {
  AppStackBackupRepositoryError,
  AppStackRepositoryError,
  anyUsableTarget,
  appStackNightlyBackupKey,
  appendAuditEvent,
  enqueueAppStackBackupTransactional,
  getAppStackLockHolder,
  getNightlyRunState,
  hasActiveAppStackBackupOperation,
  hasAppStackNightlySummary,
  listAppStackVolumes,
  listDueAppStackBackupSchedules,
  markAppStackBackupSchedule,
  resolveAppStackBackupTargets,
  resolveDispatchTarget,
  tallyAppStackNightlyRun,
  type DatabaseClient,
  type DueAppStackBackup,
  type HostingPanelDatabase,
} from "@hosting-panel/database";
import type { DockerExecutorPort } from "@hosting-panel/executor-contracts";
import { canonicalRequestHash } from "../common/request-hash.js";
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
  /** Held for now (the clean-up has it): it is asked again on a later pass of the same run day. */
  | "later"
  /** Nothing can be saved on this pass: no destination, or the destination is busy answering someone else. */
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
  ) {}

  /** One pass. True when a backup was queued, so the caller wakes the worker. */
  public async run(): Promise<boolean> {
    const db = this.dbClient.db;
    if (!appStackBackupsAvailable(this.executor, this.config.runtimeBackend)) return false;
    const state = await getNightlyRunState(db);
    // The sites come first: a run that is still going, or none yet, leaves the applications for a later pass.
    if (!state || state.nightlyRunStartedAt !== null || state.lastNightlyRunOn === null) return false;
    const runDay = state.lastNightlyRunOn;
    if (!(await anyUsableTarget(db))) return false;
    const targets = await resolveAppStackBackupTargets(db);
    if (targets.length === 0) return false;

    let after: string | null = null;
    let waiting = false;
    for (;;) {
      // One at a time: the application the last pass queued is saved before the next one is stopped.
      if (await hasActiveAppStackBackupOperation(db)) return false;
      const [due] = await listDueAppStackBackupSchedules(db, { runDay, after, limit: 1 });
      if (!due) break;
      after = due.stackId;
      const dealt = await this.#deal(due, runDay, targets);
      if (dealt === "queued") return true;
      if (dealt === "stop") return false;
      if (dealt === "later") waiting = true;
    }
    if (!waiting) await this.#summarise(runDay);
    return false;
  }

  async #deal(due: DueAppStackBackup, runDay: string, targets: Targets): Promise<Dealt> {
    const status = appStackScheduledBackupSkip(due.status);
    if (status !== null) return this.#close(due, runDay, status);
    const volumes = await listAppStackVolumes(this.dbClient.db, { organizationId: due.organizationId, stackId: due.stackId });
    if (!volumes.some((volume) => volume.status === "present")) return this.#close(due, runDay, "no_data");
    // A destination that would refuse the copy for lack of room is found out before the application is stopped for it.
    const room = await this.#room(targets);
    if (room === "busy") return "stop";
    if (room === "no_space") return this.#close(due, runDay, "no_space");
    return this.#queue(due, runDay);
  }

  async #queue(due: DueAppStackBackup, runDay: string): Promise<Dealt> {
    const db = this.dbClient.db;
    const key = appStackNightlyBackupKey(due.stackId, runDay);
    let queuedNow = false;
    try {
      await db.transaction(async (raw) => {
        const tx = raw as unknown as HostingPanelDatabase;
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
        });
        await markAppStackBackupSchedule(tx, { stackId: due.stackId, runDay, skip: null });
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
      return this.#refused(due, runDay, err);
    }
    return queuedNow ? "queued" : "closed";
  }

  /** What a refusal at the last moment means: the application changed, the clean-up has it, or something else holds it. */
  async #refused(due: DueAppStackBackup, runDay: string, err: unknown): Promise<Dealt> {
    if (hasCode(err, "RESOURCE_LOCKED")) {
      const holder = await getAppStackLockHolder(this.dbClient.db, due.stackId);
      // The platform's own clean-up is brief and asks nobody: the application waits for it. Anything else is an
      // operation of the customer's.
      if (holder === null || holder.kind === "stack.prune") return "later";
      return this.#close(due, runDay, "operation_in_progress");
    }
    if (err instanceof AppStackRepositoryError) {
      if (err.code === "NOT_FOUND") return "closed";
      if (err.code === "INVALID_TRANSITION") {
        return this.#close(due, runDay, (err.status === undefined ? null : appStackScheduledBackupSkip(err.status)) ?? "operation_in_progress");
      }
    }
    if (err instanceof AppStackBackupRepositoryError) {
      if (err.code === "NO_DATA") return this.#close(due, runDay, "no_data");
      if (err.code === "NO_DESTINATION") return "stop";
    }
    throw err;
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
  async #room(targets: Targets): Promise<"ok" | "no_space" | "busy"> {
    const noSpace: boolean[] = [];
    for (const target of targets) {
      const dispatch = await resolveDispatchTarget(this.dbClient.db, this.config.secretsMasterKey, target.targetId);
      if (dispatch === null) {
        noSpace.push(false);
        continue;
      }
      try {
        const answer = await this.executor.backups({ action: "test", target: dispatch });
        noSpace.push(answer.outcome === "failed" && answer.problem === "no_space");
      } catch (err) {
        if (hasCode(err, "RESOURCE_LOCKED")) return "busy";
        noSpace.push(false);
      }
    }
    const refused = targets.some((target, index) => target.required && noSpace[index] === true) || noSpace.every(Boolean);
    return refused ? "no_space" : "ok";
  }

  /** Every application of the night is dealt with: one record says how many were queued, how many skipped and why. */
  async #summarise(runDay: string): Promise<void> {
    if (this.#summarisedOn === runDay) return;
    const db = this.dbClient.db;
    const tally = await tallyAppStackNightlyRun(db, runDay);
    if (tally.queued + tally.skipped > 0 && !(await hasAppStackNightlySummary(db, runDay))) {
      await appendAuditEvent(db, {
        actorId: null,
        actorType: "system",
        organizationId: null,
        action: NIGHT_SUMMARY_ACTION,
        targetType: "backups",
        targetId: null,
        details: { date: runDay, queued: tally.queued, skipped: tally.skipped, reasons: tally.reasons },
      });
    }
    this.#summarisedOn = runDay;
  }
}
