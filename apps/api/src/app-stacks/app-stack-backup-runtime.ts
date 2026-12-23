import { archiveObject, resolveCopy } from "../backups/owner-archives.js";
import { resolveDispatchTarget } from "../backups/cloud-connections.js";
import {
  APP_STACK_BACKUP_OPERATION_KINDS,
  BACKUP_COPY_JOB_ID_PATTERN,
  BACKUP_PROBLEMS,
  isBackupAvailable,
  appStackCanCopyLive,
  type ApprovedStackPlan,
  type AppStackBackupOperationKind,
  type AppStackBackupStepKey,
  type BackupJobStatus,
  type BackupProblem,
  type BackupRepoKeyScope,
  type ErrorCode,
  type RuntimeBackend,
} from "@hosting-panel/contracts";
import {
  and,
  beginBackupStage, finishBackupStage, hasBackupStage,
  appStacks,
  deleteAppStackBackupCopies,
  deleteAppStackBackupsWithoutCopies,
  enqueueAppStackResumeTransactional,
  eq,
  failRunningAppStackBackupCopies,
  getAppStack,
  getAppStackBackupByArchiveOperation,
  getAppStackBackupByOperation,
  getAppStackIncompleteDataMark,
  appStackRecoverySource,
  purgeExpiredAppStackSecrets,
  getAppStackRestoreSource,
  isNull,
  listAppStackBackupCopies,
  listAppStackBackupsForRetention,
  operationSteps,
  releaseAppStackArchive,
  renewOperationLease,
  setAppStackBackupCopyKeyMetadata,
  settleAppStackArchive,
  settleAppStackBackupAggregate,
  settleAppStackBackupCopy,
  settleAppStackBackupStopTransactional,
  settleAppStackRestore,
  settleOperation,
  transitionAppStackTransactional,
  updateOperationStepTransactional,
  type AppStackBackupCopyRow,
  type AppStackBackupCopySettlement,
  type AppStackBackupRow,
  type DispatchTarget,
  type HostingPanelDatabase,
  type operations,
} from "@hosting-panel/database";
import { BACKUP_DUMP_TIMEOUT_MS, BACKUP_RESTORE_FETCH_TIMEOUT_MS, PULL_TIMEOUT_MS } from "@hosting-panel/docker-executor";
import { isStackExecutor, type DockerExecutorPort, type StackExecutorPort } from "@hosting-panel/executor-contracts";
import { extractKnownErrorCode, normalizeBackupProblem } from "../backups/site-backups-applier.js";
import { ControlPlaneError } from "../common/control-plane.error.js";
import {
  closeUnconfirmedOperation,
  type RecoveryGiveUp,
  type RecoveryOutcome,
  type RecoveryReadBound,
} from "../runtime/recovery-read-bound.js";
import { isAmbiguousFailure } from "../runtime/site-provisioner.js";
import { discardAppStackArchive } from "./app-stack-archive-discard.js";
import { appStackBackupRetentionDays, expiredStackCopies } from "./app-stack-backup-retention.js";
import { readAppStackStatus } from "./app-stack-health-commands.js";
import { appStackStopOrder, readAppStackPlan, resolveAppStackExecutor, type AppStackRuntimeDeps } from "./app-stack-runtime.js";
import {
  APP_STACK_FAILURE,
  APP_STACK_STEP_FAILED_TEXT,
  APP_STACK_STEP_LEASE_MS,
  APP_STACK_STEP_RUNNING_TEXT,
  APP_STACK_STEP_SKIPPED_TEXT,
  APP_STACK_UNCERTAIN_TEXT,
  type ObservedAppStack,
} from "./app-stack-runtime-policy.js";
import { parkAppStackOperationUnknown } from "./app-stack-settle.js";

// Backup, restore and nightly clean-up of an application (ADR-0038). The three kinds run in worker lanes of their own
// under the application's lock. Every outcome is written by one settleOperation transaction: steps, copies, the
// restore mark, the application's status and, when the application has to start again, the operation that starts it.

type OperationRow = typeof operations.$inferSelect;

export const APP_STACK_BACKUP_POLL_MS = 5_000;
/** Status reads that keep failing for this long leave the outcome to recovery. */
export const APP_STACK_BACKUP_POLL_GIVE_UP_MS = 120_000;
const HOUR_MS = 3_600_000;
export const APP_STACK_BACKUP_POLL_DEADLINE_MS = 6 * HOUR_MS;
/**
 * How long a restore is followed (issue #253). The executor writes each volume back in a container of its own, each
 * under BACKUP_RESTORE_FETCH_TIMEOUT_MS, and every source it opens pulls the tool image first. The second source is
 * read only when the first one did not open, which may take the first volume's container its whole limit: one more
 * fetch. The sum plus one hour is rounded up to a whole hour, and never under the wait of the other jobs.
 */
export function appStackRestorePollDeadlineMs(volumeCount: number, hasFallback: boolean): number {
  const fetches = volumeCount + (hasFallback ? 1 : 0);
  const pulls = hasFallback ? 2 : 1;
  const limits = fetches * BACKUP_RESTORE_FETCH_TIMEOUT_MS + pulls * PULL_TIMEOUT_MS + HOUR_MS;
  return Math.max(APP_STACK_BACKUP_POLL_DEADLINE_MS, Math.ceil(limits / HOUR_MS) * HOUR_MS);
}
const FORGET_BATCH = 100;
/** Job ids of one clean-up: `<op>-forget`, then `<op>-forget-t2` … `-t9`; the rest waits for the next night. */
const FORGET_JOBS_PER_PASS = 9;

export const APP_STACK_BACKUP_STEP_DONE_TEXT: Readonly<Record<AppStackBackupStepKey, string>> = {
  validate: "Request checked",
  unpublish: "Web addresses withdrawn",
  stop: "Components stopped",
  copy: "Backup saved",
  prepare: "Archive prepared",
  restore: "Data restored",
  expire: "Old backups removed",
  settle: "Done",
};
export const APP_STACK_BACKUP_STEP_NOT_NEEDED_TEXT = "The application was already stopped";
export const APP_STACK_BACKUP_FAILED_TEXT: Readonly<Record<AppStackBackupOperationKind, string>> = {
  "stack.backup": "The backup did not finish.",
  "stack.restore": "The restore did not finish.",
  "stack.prune": "Old backups could not be removed.",
  "stack.download": "The archive could not be prepared.",
};

/** How a restore ends on the backup it read: what settleAppStackRestore writes besides the operation it belongs to. */
export type AppStackRestoreEnd = Omit<Parameters<typeof settleAppStackRestore>[1], "operationId">;

/** True when the job that writes the data back may have been sent: its step is marked as started before it is sent. */
export async function appStackRestoreWasSent(db: HostingPanelDatabase, operationId: string): Promise<boolean> {
  const [step] = await db
    .select({ status: operationSteps.status })
    .from(operationSteps)
    .where(and(eq(operationSteps.operationId, operationId), eq(operationSteps.key, "restore")));
  return step !== undefined && step.status !== "pending" && step.status !== "skipped";
}

/**
 * How a restore ends for the data, from what its job answered (`applied`, null when nothing was read) and whether the job
 * was sent: a job that ended and says it touched no volume leaves the data as they were; any other end after a send may
 * have written, and marks them as half written.
 */
export function appStackRestoreEnd(applied: BackupJobStatus | null, sent: boolean): AppStackRestoreEnd {
  const restored = applied?.state === "succeeded";
  const wroteNothing = applied?.state === "failed" && applied.wroteNothing === true;
  return {
    status: restored ? "succeeded" : "failed",
    problem: restored ? null : applied?.state === "failed" ? normalizeBackupProblem(applied.failure) : "interrupted",
    mayHaveWritten: sent && !wroteNothing,
  };
}

/**
 * The resource side of closing a backup or a restore whose outcome nobody read (issues #183 and #201), inside the
 * caller's transaction: the copies still running fail as interrupted (as for a job the executor no longer knows) and the
 * backup settles from its copies; a restore ends as `restore` says, which also marks the data as half written when it
 * may have written; an application whose stop was never confirmed is left `unknown`, to be checked. Nothing starts
 * the application. The worker's give-up and the break-glass unlock both close with this.
 */
export async function writeAppStackBackupUnconfirmed(
  tx: HostingPanelDatabase,
  op: OperationRow,
  backupId: string | null,
  restore: AppStackRestoreEnd | null,
): Promise<void> {
  if (backupId !== null) {
    await failRunningAppStackBackupCopies(tx, backupId, "interrupted");
    await settleAppStackBackupAggregate(tx, backupId);
  }
  if (restore !== null) await settleAppStackRestore(tx, { operationId: op.id, ...restore });
  // Stopped for certain stays stopped; a stop never confirmed is to be checked.
  const scope = { organizationId: op.organizationId, stackId: op.resourceId };
  const current = await getAppStack(tx, scope);
  if (current?.status === "stopping") await transitionAppStackTransactional(tx, { ...scope, to: "unknown" });
}

/**
 * The same for a download (#61): the archive fails as interrupted, as for a job the executor no longer knows, so nobody is
 * offered a file that may not exist. The application is not touched: a download never changed it. The worker's give-up
 * and the break-glass unlock both close with this.
 */
export async function writeStackDownloadUnconfirmed(tx: HostingPanelDatabase, operationId: string): Promise<void> {
  await settleAppStackArchive(tx, operationId, { status: "failed", readyUntil: null, problem: "interrupted" });
}

export function isAppStackBackupKind(kind: string): kind is AppStackBackupOperationKind {
  return (APP_STACK_BACKUP_OPERATION_KINDS as readonly string[]).includes(kind);
}

/** Application backups work where applications run and site backups are available (ADR-0038 K10). */
export function appStackBackupsAvailable(executor: DockerExecutorPort, runtimeBackend: RuntimeBackend): boolean {
  return isStackExecutor(executor) && executor.isRuntimeAvailable && isBackupAvailable(runtimeBackend);
}

const OPEN_STEP = new Set(["pending", "running", "unknown"]);

/** A step that ended for certain without doing its work. */
class BackupStepFailure extends Error {
  public constructor(
    public readonly problem: BackupProblem,
    public readonly code: ErrorCode = "INTERNAL_ERROR",
  ) {
    super(problem);
  }
}

const REMOTE_HOST_UNAVAILABLE_MESSAGE =
  "The server hosting this resource is temporarily unavailable. Try again in a moment.";

function remoteTunnelOfflineError(): ControlPlaneError {
  return new ControlPlaneError("NODE_TUNNEL_OFFLINE", REMOTE_HOST_UNAVAILABLE_MESSAGE, {
    retryable: true,
  });
}

interface Ctx {
  readonly op: OperationRow;
  readonly kind: AppStackBackupOperationKind;
  executor: DockerExecutorPort;
  isRemote: boolean;
  livePlan?: ApprovedStackPlan;
  current: AppStackBackupStepKey;
}

interface TransientTenantBackupKey {
  readonly backupKeyOverride?: string;
  readonly repoKeyScope?: BackupRepoKeyScope;
}

/** What a failing backup or restore needs to settle, filled as the steps go. */
interface Progress {
  backup: AppStackBackupRow | null;
  /** This operation withdrew the web addresses. */
  unpublished: boolean;
  /** The job that writes the data back was sent: the data may have changed. */
  applying: boolean;
}

interface Settlement {
  readonly outcome: "succeeded" | "failed";
  readonly code?: ErrorCode;
  /** Outcome failed: the step that failed; null = every step that had started. */
  readonly failedStep?: AppStackBackupStepKey | null;
  /** Writes of the same transaction, before the operation ends. */
  readonly write?: (tx: HostingPanelDatabase) => Promise<void>;
  /** Queue the operation that starts the application again, once this one has ended. */
  readonly resume: boolean;
  /** Recovery gave up its reads (issue #183): the operation is closed as not confirmed instead. */
  readonly unconfirmed?: RecoveryGiveUp;
}

function asProblem(value: string | null): BackupProblem {
  return value !== null && (BACKUP_PROBLEMS as readonly string[]).includes(value) ? (value as BackupProblem) : "other";
}

/** A request the executor refused before it did anything. */
function refusalProblem(err: unknown): BackupProblem {
  const code = extractKnownErrorCode(err);
  if (code === "RESOURCE_LOCKED") return "site_busy";
  if (code === "NODE_TUNNEL_OFFLINE") return "unreachable";
  if (code === "NOT_FOUND" || code === "HOST_POLICY_DENIED") return "files_unreadable";
  return "other";
}

/** A job that says it ended well without a snapshot saved nothing that can be restored. */
function copyOutcome(job: BackupJobStatus): AppStackBackupCopySettlement {
  if (job.state === "succeeded" && job.snapshot) {
    return { status: "succeeded", snapshotId: job.snapshot.snapshotId, sizeBytes: job.snapshot.totalBytes };
  }
  if (job.state === "failed") return { status: "failed", problem: normalizeBackupProblem(job.failure) };
  return { status: "failed", problem: job.state === "succeeded" ? "other" : "interrupted" };
}

/** When the executor drops the archive a job made; null when its answer carries no date that reads. */
function archiveReadyUntil(job: BackupJobStatus): Date | null {
  const at = job.archive?.expiresAt ? new Date(job.archive.expiresAt) : null;
  return at !== null && !Number.isNaN(at.getTime()) ? at : null;
}

const ambiguous = () => new ControlPlaneError("OPERATION_AMBIGUOUS", APP_STACK_UNCERTAIN_TEXT);

/** The repository's refusal of a key another request of the organisation already holds (its message carries the key). */
function isIdempotencyConflict(err: unknown): boolean {
  return typeof err === "object" && err !== null && (err as { code?: unknown }).code === "IDEMPOTENCY_CONFLICT";
}

export class AppStackBackupRuntime {
  readonly #deps: AppStackRuntimeDeps;

  public constructor(deps: AppStackRuntimeDeps) {
    this.#deps = deps;
  }

  /** Worker dispatch for every APP_STACK_BACKUP_OPERATION_KINDS kind. Throws to fail. */
  public async apply(op: OperationRow): Promise<void> {
    const ctx: Ctx = {
      op,
      kind: op.kind as AppStackBackupOperationKind,
      executor: this.#deps.executor,
      isRemote: false,
      current: "validate",
    };
    const st: Progress = { backup: null, unpublished: false, applying: false };
    try {
      const resolved = await resolveAppStackExecutor(this.#deps, op.resourceId, op.targetHostId, {
        requireAvailable: false,
      });
      ctx.executor = resolved.executor;
      ctx.isRemote = resolved.isRemote;
      if (ctx.kind === "stack.prune") await this.#prune(ctx);
      else if (ctx.kind === "stack.download") await this.#download(ctx);
      else await this.#run(ctx, st);
    } catch (err) {
      if (isAmbiguousFailure(err)) {
        await this.#park(ctx);
        throw ambiguous();
      }
      const errCode = extractKnownErrorCode(err);
      const failure =
        err instanceof BackupStepFailure
          ? err
          : errCode === "NODE_TUNNEL_OFFLINE"
            ? new BackupStepFailure("unreachable", "NODE_TUNNEL_OFFLINE")
            : new BackupStepFailure(refusalProblem(err));
      try {
        await this.#fail(ctx, st, failure);
      } catch {
        // Whether the close was written is not known: recovery reads the jobs and the containers and settles it.
        await this.#park(ctx);
        throw ambiguous();
      }
      if (failure.code === "NODE_TUNNEL_OFFLINE") {
        throw remoteTunnelOfflineError();
      }
      throw new ControlPlaneError(failure.code, APP_STACK_BACKUP_FAILED_TEXT[ctx.kind]);
    }
  }

  /**
   * Settles an `unknown` operation from reads only: the state of its jobs and one read of the application. No job is
   * started or repeated; a job the executor no longer knows is closed as interrupted. `reads` bounds a read that keeps
   * failing (issue #183): past it the operation is closed as not confirmed, its rows as for a job no longer known.
   */
  public async recover(op: OperationRow, reads?: RecoveryReadBound): Promise<RecoveryOutcome> {
    const { db } = this.#deps;
    const kind = op.kind as AppStackBackupOperationKind;
    const ctx: Ctx = {
      op,
      kind,
      executor: this.#deps.executor,
      isRemote: false,
      current: "settle",
    };
    const interrupted = { outcome: "failed", code: "OPERATION_INTERRUPTED", failedStep: null } as const;
    if (kind === "stack.prune") {
      // The next night removes what this one left.
      await this.#settle(ctx, { ...interrupted, resume: false });
      return "settled";
    }
    let resolveErr: unknown = null;
    try {
      const resolved = await resolveAppStackExecutor(this.#deps, op.resourceId, op.targetHostId, {
        requireAvailable: false,
      });
      ctx.executor = resolved.executor;
      ctx.isRemote = resolved.isRemote;
    } catch (err) {
      resolveErr = err;
    }
    if (kind === "stack.download") return this.#recoverDownload(ctx, reads, resolveErr);
    const scope = { organizationId: op.organizationId, stackId: op.resourceId };
    const backup = await getAppStackBackupByOperation(db, op.id);

    // The restore job was sent only after its step was marked as started.
    let sent = false;
    let applied: BackupJobStatus | null = null;
    if (kind === "stack.restore") sent = await appStackRestoreWasSent(db, op.id);
    // A job that ended and says it touched no volume: the data are as they were before the restore.
    const wroteNothing = () => applied?.state === "failed" && applied.wroteNothing === true;
    const restoreEnd = (): AppStackRestoreEnd | null => (kind === "stack.restore" ? appStackRestoreEnd(applied, sent) : null);
    const settleRestore = async (tx: HostingPanelDatabase) => {
      const end = restoreEnd();
      if (end !== null) await settleAppStackRestore(tx, { operationId: op.id, ...end });
    };
    /** A read that failed: pending, unless reads that keep failing have used up the bound. */
    const unread = async (err: unknown): Promise<RecoveryOutcome> => {
      const giveUp = reads?.failed(op.id, err) ?? null;
      if (giveUp === null) return "pending";
      const closed = await this.#settle(ctx, {
        outcome: "failed",
        failedStep: null,
        // A job may still run: nothing starts the application (ADR-0038); starting it is the customer's choice.
        resume: false,
        unconfirmed: giveUp,
        write: (tx) => writeAppStackBackupUnconfirmed(tx, op, backup?.id ?? null, restoreEnd()),
      });
      return closed ? "unconfirmed" : "pending";
    };

    if (resolveErr !== null) return unread(resolveErr);
    if (ctx.isRemote && !ctx.executor.isRuntimeAvailable) {
      return unread(remoteTunnelOfflineError());
    }

    if (backup) {
      for (const copy of (await listAppStackBackupCopies(db, [backup.id])).get(backup.id) ?? []) {
        if (copy.status !== "running") continue;
        if (copy.jobId === null) {
          await settleAppStackBackupCopy(db, copy.id, { status: "failed", problem: "interrupted" });
          continue;
        }
        const read = await this.#read(ctx, copy.jobId);
        if ("err" in read) return unread(read.err);
        // Every read that answers starts the count again, also one that a job ended before a later read fails.
        reads?.answered(op.id);
        if (read.job.state === "running") return "pending";
        if (await hasBackupStage(db, copy.id)) {
          const snapshot = read.job.state === "succeeded" ? read.job.snapshot?.snapshotId : null;
          await finishBackupStage(db, copy.id, snapshot ?? null);
          if (snapshot) continue;
        }
        await settleAppStackBackupCopy(db, copy.id, copyOutcome(read.job));
      }
    }
    if (sent) {
      const read = await this.#read(ctx, `${op.id}-apply`);
      if ("err" in read) return unread(read.err);
      reads?.answered(op.id);
      if (read.job.state === "running") return "pending";
      applied = read.job;
    }

    const stack = await getAppStack(db, scope);
    let observed: { active: boolean; published: boolean } | null = null;
    if (stack && (stack.status === "stopping" || stack.status === "unknown")) {
      const port = this.#port(ctx);
      if (!port) {
        if (ctx.isRemote && !ctx.executor.isRuntimeAvailable) {
          return unread(remoteTunnelOfflineError());
        }
        // This server runs no application backups, so the containers cannot be read, now or on a later pass: closed as
        // interrupted rather than holding the lock for ever. Nothing starts the application; it stays to be checked.
        await this.#settle(ctx, {
          ...interrupted,
          resume: false,
          write: async (tx) => {
            if (backup) await settleAppStackBackupAggregate(tx, backup.id);
            await settleRestore(tx);
            const current = await getAppStack(tx, scope);
            if (current?.status === "stopping") await transitionAppStackTransactional(tx, { ...scope, to: "unknown" });
          },
        });
        return "settled";
      }
      let read: ObservedAppStack;
      try {
        // What runs and what is published, no health is judged: no command of a health check goes with this read.
        read = await readAppStackStatus(this.#deps, port, scope, null);
      } catch (err) {
        await parkAppStackOperationUnknown(db, op, null);
        return unread(err);
      }
      reads?.answered(op.id);
      // The executor is still changing the application, so what was read may be half done: the operation stays parked
      // and a later pass judges what the change left (as the recovery of the other actions does).
      if (read.changing === true) return "pending";
      observed = {
        active: read.components.some((c) => c.state === "running" || c.state === "restarting"),
        published: read.routes.published,
      };
    }

    const aggregate = backup ? await settleAppStackBackupAggregate(db, backup.id) : null;
    const saved = aggregate === "succeeded" || aggregate === "partial" || (aggregate === "running" && kind === "stack.backup");
    const restored = applied?.state === "succeeded";
    const stoppedState = observed;
    await this.#settle(ctx, {
      ...((kind === "stack.backup" ? saved : restored) ? ({ outcome: "succeeded" } as const) : interrupted),
      // Data that a restore may have half written stays as it is, with the application stopped.
      resume: backup !== null && backup.resumeAfter && (kind === "stack.backup" || !sent || restored || wroteNothing()),
      write: async (tx) => {
        await settleRestore(tx);
        if (stoppedState) {
          await settleAppStackBackupStopTransactional(tx, {
            ...scope,
            to: stoppedState.active ? "degraded" : "stopped",
            routesWithdrawn: !stoppedState.published,
          });
        }
      },
    });
    return "settled";
  }

  /**
   * Neither downloads nor live copies change the application. Park only operations that may have done so.
   */
  async #park(ctx: Ctx): Promise<void> {
    if (ctx.kind === "stack.download" || ctx.livePlan) return;
    await parkAppStackOperationUnknown(this.#deps.db, ctx.op, null);
  }

  /**
   * Settles a download from one read of its job, by the operation's id: ended well, the archive is ready; ended badly or
   * not known any more, it failed; still running, it waits, up to the time a poll is allowed. A job that cannot be read
   * for the whole bound closes the operation as not confirmed (issue #183). Nothing is sent again.
   */
  async #recoverDownload(ctx: Ctx, reads?: RecoveryReadBound, resolveErr: unknown = null): Promise<RecoveryOutcome> {
    const { op } = ctx;
    const unreadErr =
      resolveErr ?? (ctx.isRemote && !ctx.executor.isRuntimeAvailable ? remoteTunnelOfflineError() : null);
    const read = unreadErr !== null ? { err: unreadErr } : await this.#read(ctx, op.id);
    if ("err" in read) {
      const giveUp = reads?.failed(op.id, read.err) ?? null;
      if (giveUp === null) return "pending";
      const closed = await this.#settle(ctx, {
        outcome: "failed",
        failedStep: null,
        resume: false,
        unconfirmed: giveUp,
        write: (tx) => writeStackDownloadUnconfirmed(tx, op.id),
      });
      return closed ? "unconfirmed" : "pending";
    }
    reads?.answered(op.id);
    let job = read.job;
    if (job.state === "running") {
      const began = (op.startedAt ?? op.submittedAt).getTime();
      if (this.#deps.clock.now() - began <= APP_STACK_BACKUP_POLL_DEADLINE_MS) return "pending";
      job = { ...job, state: "failed", failure: "timeout" };
    }
    await this.#settleDownload(ctx, job);
    return "settled";
  }

  /** The end of a download's job as the archive's row and the operation's end. */
  #settleDownload(ctx: Ctx, job: BackupJobStatus): Promise<boolean> {
    const { op } = ctx;
    if (job.state === "succeeded") {
      return this.#settle(ctx, {
        outcome: "succeeded",
        resume: false,
        write: async (tx) => {
          await settleAppStackArchive(tx, op.id, { status: "ready", readyUntil: archiveReadyUntil(job), problem: null });
        },
      });
    }
    const interrupted = job.state !== "failed";
    const problem = interrupted ? "interrupted" : normalizeBackupProblem(job.failure);
    return this.#settle(ctx, {
      outcome: "failed",
      ...(interrupted ? { code: "OPERATION_INTERRUPTED" as const } : {}),
      failedStep: null,
      resume: false,
      write: async (tx) => {
        await settleAppStackArchive(tx, op.id, { status: "failed", readyUntil: null, problem });
      },
    });
  }

  #port(ctx: Ctx): (DockerExecutorPort & StackExecutorPort) | null {
    return appStackBackupsAvailable(ctx.executor, this.#deps.config.runtimeBackend)
      ? (ctx.executor as DockerExecutorPort & StackExecutorPort)
      : null;
  }

  #requirePort(ctx: Ctx): DockerExecutorPort & StackExecutorPort {
    const port = this.#port(ctx);
    if (port) return port;
    if (isBackupAvailable(this.#deps.config.runtimeBackend) && ctx.isRemote && !ctx.executor.isRuntimeAvailable) {
      throw new BackupStepFailure("unreachable", "NODE_TUNNEL_OFFLINE");
    }
    throw new BackupStepFailure("tool_unavailable", "NOT_SUPPORTED");
  }

  async #resolveCopyKey(
    copy: { readonly backupKeyOrganizationId: string | null; readonly backupKeyVersion: number | null },
    options?: { readonly allowDeletedOrganization?: boolean },
  ): Promise<TransientTenantBackupKey> {
    if (copy.backupKeyOrganizationId === null || copy.backupKeyVersion === null) {
      return {};
    }
    if (!this.#deps.tenantBackupKeys) {
      throw new BackupStepFailure("key_file_missing");
    }
    try {
      const keyRecord = await this.#deps.tenantBackupKeys.resolveDecryptedTenantBackupKeyByVersion(
        copy.backupKeyOrganizationId,
        copy.backupKeyVersion,
        options,
      );
      return {
        backupKeyOverride: keyRecord.backupKey,
        repoKeyScope: {
          organizationId: copy.backupKeyOrganizationId,
          keyVersion: copy.backupKeyVersion,
        },
      };
    } catch {
      throw new BackupStepFailure("key_file_missing");
    }
  }

  #renew(ctx: Ctx): Promise<unknown> {
    return renewOperationLease(this.#deps.db, ctx.op.id, APP_STACK_STEP_LEASE_MS);
  }

  async #step<T>(ctx: Ctx, key: AppStackBackupStepKey, work: () => Promise<T>): Promise<T> {
    const { db } = this.#deps;
    ctx.current = key;
    await this.#renew(ctx);
    await updateOperationStepTransactional(db, ctx.op.id, key, "running", APP_STACK_STEP_RUNNING_TEXT);
    const result = await work();
    await updateOperationStepTransactional(db, ctx.op.id, key, "succeeded", APP_STACK_BACKUP_STEP_DONE_TEXT[key]);
    return result;
  }

  /** One transaction: the steps, the caller's writes, the end of the operation and the restart that follows it. */
  #settle(ctx: Ctx, s: Settlement): Promise<boolean> {
    const { db } = this.#deps;
    const { op, kind } = ctx;
    const outcome =
      s.outcome === "succeeded"
        ? ({ status: "succeeded" } as const)
        : ({
            status: "failed",
            errorCode: s.code ?? "INTERNAL_ERROR",
            errorMessage: s.code === "OPERATION_INTERRUPTED" ? APP_STACK_FAILURE.OPERATION_INTERRUPTED.text : APP_STACK_BACKUP_FAILED_TEXT[kind],
          } as const);
    const write = async (tx: HostingPanelDatabase) => {
      const steps = await tx
        .select({ key: operationSteps.key, status: operationSteps.status })
        .from(operationSteps)
        .where(eq(operationSteps.operationId, op.id));
      for (const step of steps) {
        if (!OPEN_STEP.has(step.status)) continue;
        const key = step.key as AppStackBackupStepKey;
        if (s.outcome === "succeeded") {
          await updateOperationStepTransactional(tx, op.id, key, "succeeded", APP_STACK_BACKUP_STEP_DONE_TEXT[key]);
        } else if (key === s.failedStep || step.status !== "pending") {
          await updateOperationStepTransactional(tx, op.id, key, "failed", APP_STACK_STEP_FAILED_TEXT);
        } else {
          await updateOperationStepTransactional(tx, op.id, key, "skipped", APP_STACK_STEP_SKIPPED_TEXT);
        }
      }
      await s.write?.(tx);
    };
    // Its own code, text and audit row, and nothing queued after it: a job may still run.
    if (s.unconfirmed) return closeUnconfirmedOperation(db, op.id, s.unconfirmed, write);
    return settleOperation(
      db,
      op.id,
      outcome,
      write,
      async (tx) => {
        if (!s.resume) return;
        try {
          // A new, ordinary operation: it takes the lock this one has just released. In a savepoint of its own: whatever
          // the enqueue leaves half done is undone, and what this transaction has written is not.
          await tx.transaction((sp) =>
            enqueueAppStackResumeTransactional(sp, {
              organizationId: op.organizationId,
              stackId: op.resourceId,
              requestedByUserId: op.requestedByUserId,
              sourceOperationId: op.id,
            }),
          );
        } catch (err: unknown) {
          // The key of the resume names another request (taken before the key was reserved, #354). It must never undo the
          // end of this action: the backup or restore settles, the lock is released, and the application stays as it
          // is, stopped, until its owner starts it. The code only: the error's message carries the key.
          if (!isIdempotencyConflict(err)) throw err;
          console.warn(JSON.stringify({ event: "app_stack_resume_not_queued", code: "IDEMPOTENCY_CONFLICT", stackId: op.resourceId }));
        }
      },
    );
  }

  /** A failure known for certain. The application starts again unless a restore may have changed its data. */
  async #fail(ctx: Ctx, st: Progress, failure: BackupStepFailure): Promise<void> {
    const { op, kind } = ctx;
    const { backup } = st;
    const scope = { organizationId: op.organizationId, stackId: op.resourceId };
    await this.#settle(ctx, {
      outcome: "failed",
      code: failure.code,
      failedStep: ctx.current,
      resume: kind !== "stack.prune" && backup !== null && backup.resumeAfter && !st.applying,
      write: async (tx) => {
        if (kind === "stack.prune") return;
        if (kind === "stack.download") {
          await settleAppStackArchive(tx, op.id, { status: "failed", readyUntil: null, problem: failure.problem });
          return;
        }
        if (backup) {
          await failRunningAppStackBackupCopies(tx, backup.id, failure.problem);
          await settleAppStackBackupAggregate(tx, backup.id);
        }
        if (kind === "stack.restore") {
          await settleAppStackRestore(tx, { operationId: op.id, status: "failed", problem: failure.problem, mayHaveWritten: st.applying });
        }
        // Not stopped for certain: with its addresses possibly withdrawn the application does not serve as before.
        const stack = await getAppStack(tx, scope);
        if (stack?.status === "stopping") {
          await settleAppStackBackupStopTransactional(tx, { ...scope, to: "degraded", routesWithdrawn: st.unpublished });
        }
      },
    });
  }

  /** A restore always follows a stopped safety copy. A regular backup may stay live. */
  async #run(ctx: Ctx, st: Progress): Promise<void> {
    const { db } = this.#deps;
    const { op, kind } = ctx;
    const scope = { organizationId: op.organizationId, stackId: op.resourceId };
    const { backup, source, port, wasStopped, order } = await this.#step(ctx, "validate", async () => {
      const row = await getAppStackBackupByOperation(db, op.id);
      st.backup = row;
      const from = kind === "stack.restore" ? await getAppStackRestoreSource(db, op.id) : null;
      const stack = await getAppStack(db, scope);
      if (!row || row.status !== "running" || !stack || (kind === "stack.restore" && !from)) throw new BackupStepFailure("other");
      const executor = this.#requirePort(ctx);
      if (from && (from.organizationId !== stack.organizationId ||
        (from.stackId !== stack.id && (await appStackRecoverySource(db, stack))?.backup.id !== from.id))) {
        throw new BackupStepFailure("backup_copy_missing");
      }
      // The applied plan's order, so a database goes down after what uses it even when an upgrade shifted positions.
      const applied = stack.status === "stopped" ? null : await readAppStackPlan(db, scope, stack.appliedRevisionId);
      if (kind === "stack.backup" && stack.status === "running" && !row.resumeAfter &&
          applied && row.revisionId === applied.revisionId && appStackCanCopyLive(applied, row.volumeKeys)) {
        ctx.livePlan = applied;
      } else if (stack.status !== "stopping" && stack.status !== "stopped") {
        throw new BackupStepFailure("site_busy");
      }
      return { backup: row, source: from, port: executor, wasStopped: stack.status === "stopped", order: appStackStopOrder(stack, applied) };
    });

    if (wasStopped || ctx.livePlan) {
      const message = ctx.livePlan ? "The application stays running during this backup" : APP_STACK_BACKUP_STEP_NOT_NEEDED_TEXT;
      for (const key of ["unpublish", "stop"] as const) {
        await updateOperationStepTransactional(db, op.id, key, "skipped", message);
      }
    } else {
      // Always asked (idempotent): the stored routes hash can be null while a route file is still in place.
      await this.#step(ctx, "unpublish", async () => {
        await port.unpublishAppStackRoutes(scope);
        st.unpublished = true;
      });
      await this.#step(ctx, "stop", async () => {
        await port.stopAppStack({ ...scope, ...order });
        await db.transaction((tx) => settleAppStackBackupStopTransactional(tx, { ...scope, to: "stopped", routesWithdrawn: true }));
      });
    }

    await this.#step(ctx, "copy", async () => {
      await this.#copy(ctx, backup);
      const status = await settleAppStackBackupAggregate(db, backup.id);
      if (status === "succeeded" || status === "partial" || (status === "running" && kind === "stack.backup")) return;
      // For a restore this is the safety backup: without it nothing of the application is touched.
      throw new BackupStepFailure(asProblem((await getAppStackBackupByOperation(db, op.id))?.problem ?? null));
    });

    if (kind === "stack.backup") {
      ctx.current = "settle";
      await this.#settle(ctx, { outcome: "succeeded", resume: backup.resumeAfter });
      return;
    }
    if (source) await this.#restore(ctx, st, backup, source);
    ctx.current = "settle";
    await this.#settle(ctx, {
      outcome: "succeeded",
      resume: backup.resumeAfter,
      write: async (tx) => {
        await settleAppStackRestore(tx, { operationId: op.id, status: "succeeded", problem: null });
      },
    });
  }

  /** The destinations one after the other: both use the same validated copy policy. */
  async #copy(ctx: Ctx, backup: AppStackBackupRow): Promise<void> {
    const { db } = this.#deps;
    for (const copy of (await listAppStackBackupCopies(db, [backup.id])).get(backup.id) ?? []) {
      if (copy.status !== "running") continue;
      const stage = copy.targetKind === "cloud" && ctx.kind === "stack.backup";
      if (stage) await beginBackupStage(db, copy.id, "stack", ctx.op.id);
      const result = await this.#copyOne(ctx, backup, copy);
      if (stage) {
        await finishBackupStage(db, copy.id, result.snapshotId ?? null);
        if (result.snapshotId) continue;
      }
      await settleAppStackBackupCopy(db, copy.id, result);
    }
  }

  async #copyOne(ctx: Ctx, backup: AppStackBackupRow, copy: AppStackBackupCopyRow): Promise<AppStackBackupCopySettlement> {
    const { db, config, tenantBackupKeys } = this.#deps;
    const dispatch = await resolveCopy(db, config.secretsMasterKey, copy.targetId, copy.id, backup.organizationId, true);
    if (dispatch === null || copy.jobId === null) return { status: "failed", problem: "other" };
    let keyFields: TransientTenantBackupKey = {};
    if (tenantBackupKeys) {
      try {
        const keyRecord = await tenantBackupKeys.ensureAndResolveLatestTenantBackupKey(backup.organizationId);
        // Persist tenant key metadata BEFORE starting stackStart so recovery, restores, downloads, and retention
        // always know which key encrypted this copy even if the executor reply is lost.
        await setAppStackBackupCopyKeyMetadata(db, copy.id, {
          keyVersion: keyRecord.keyVersion,
          organizationId: backup.organizationId,
        });
        keyFields = {
          backupKeyOverride: keyRecord.backupKey,
          repoKeyScope: {
            organizationId: backup.organizationId,
            keyVersion: keyRecord.keyVersion,
          },
        };
      } catch {
        return { status: "failed", problem: "key_file_missing" };
      }
    }
    let started: BackupJobStatus;
    try {
      started = await ctx.executor.backups({
        action: "stackStart",
        ...(copy.targetKind === "cloud" && ctx.kind === "stack.backup" ? { transfer: { action: "stage" as const } } : {}),
        ...(ctx.livePlan ? { livePlan: ctx.livePlan } : {}),
        jobId: copy.jobId,
        stackId: backup.stackId,
        organizationId: backup.organizationId,
        volumeKeys: backup.volumeKeys,
        target: dispatch.target,
        ...(copy.archiveImport ? { ownerImport: copy.archiveImport } : {}),
        ...keyFields,
      });
    } catch (err) {
      if (isAmbiguousFailure(err)) throw err;
      return { status: "failed", problem: refusalProblem(err) };
    }
    // Every live database adds two sequential jobs before the upload.
    const databases = ctx.livePlan?.volumes.filter((v) => v.backup === "mariadb").length ?? 0;
    const deadline = APP_STACK_BACKUP_POLL_DEADLINE_MS + databases * 2 * BACKUP_DUMP_TIMEOUT_MS;
    return copyOutcome(await this.#poll(ctx, copy.jobId, started, deadline));
  }

  /**
   * Writes the chosen backup back: the first good copy, by priority, whose destination is still configured, and only
   * the volumes that both the backup and the application have. The second good copy, on another destination, rides
   * in the same request: the executor reads it only when the first one could not be opened, so the job still writes
   * once (ADR-0038 K5).
   */
  async #restore(ctx: Ctx, st: Progress, safety: AppStackBackupRow, source: AppStackBackupRow): Promise<void> {
    const { db, config } = this.#deps;
    const { op } = ctx;
    ctx.current = "restore";
    // At most two sources, in priority order. The database holds one copy of a backup per destination (UNIQUE
    // (backup_id, target_id)), so two copies are always on two destinations and the second one is never the first again.
    interface RestoreSource extends TransientTenantBackupKey {
      readonly snapshotId: string;
      readonly target: DispatchTarget;
    }
    const sources: RestoreSource[] = [];
    for (const copy of (await listAppStackBackupCopies(db, [source.id])).get(source.id) ?? []) {
      if (sources.length === 2) break;
      if (copy.status !== "succeeded" || copy.snapshotId === null) continue;
      if (copy.backupKeyOrganizationId !== null && copy.backupKeyOrganizationId !== op.organizationId) continue;
      const isPrimary = sources.length === 0;
      // A second copy is only a help: one whose secret cannot be read (a damaged row, a changed key) is left out, so a
      // restore the first copy can serve still goes ahead. The first copy fails the restore, as it always did.
      const target = isPrimary
        ? await resolveDispatchTarget(db, config.secretsMasterKey, copy.targetId)
        : await resolveDispatchTarget(db, config.secretsMasterKey, copy.targetId).catch(() => null);
      if (target === null) continue;
      let keyFields: TransientTenantBackupKey = {};
      if (copy.backupKeyOrganizationId !== null && copy.backupKeyVersion !== null) {
        if (isPrimary) {
          keyFields = await this.#resolveCopyKey(copy);
        } else {
          const fallbackKey = await this.#resolveCopyKey(copy).catch(() => null);
          if (fallbackKey === null) continue;
          keyFields = fallbackKey;
        }
      }
      sources.push({ snapshotId: copy.snapshotId, target, ...keyFields });
    }
    const [from, fallback] = sources;
    const volumeKeys = source.volumeKeys.filter((key) => safety.volumeKeys.includes(key));
    if (from === undefined || volumeKeys.length === 0) throw new BackupStepFailure("backup_copy_missing");

    // Marked as started before the request leaves: recovery reads this to know whether the data may have changed.
    await this.#renew(ctx);
    await updateOperationStepTransactional(db, op.id, "restore", "running", APP_STACK_STEP_RUNNING_TEXT);
    const jobId = `${op.id}-apply`;
    let started: BackupJobStatus;
    try {
      started = await ctx.executor.backups({
        action: "stackRestore",
        ...(source.stackId !== op.resourceId ? { sourceStackId: source.stackId } : {}),
        jobId,
        stackId: op.resourceId,
        organizationId: op.organizationId,
        volumeKeys,
        snapshotId: from.snapshotId,
        target: from.target,
        ...(from.backupKeyOverride !== undefined ? { backupKeyOverride: from.backupKeyOverride } : {}),
        ...(from.repoKeyScope !== undefined ? { repoKeyScope: from.repoKeyScope } : {}),
        // With one copy the request has no such key at all: it is the request of before.
        ...(fallback === undefined ? {} : { fallback }),
      });
    } catch (err) {
      throw isAmbiguousFailure(err) ? err : new BackupStepFailure(refusalProblem(err));
    }
    st.applying = true;
    const ended = await this.#poll(ctx, jobId, started, appStackRestorePollDeadlineMs(volumeKeys.length, fallback !== undefined));
    // The job itself says no volume was touched: the data are as the safety backup holds them.
    if (ended.state === "failed" && ended.wroteNothing === true) st.applying = false;
    if (ended.state !== "succeeded") {
      throw new BackupStepFailure(ended.state === "failed" ? normalizeBackupProblem(ended.failure) : "interrupted");
    }
    await updateOperationStepTransactional(db, op.id, "restore", "succeeded", APP_STACK_BACKUP_STEP_DONE_TEXT.restore);
  }

  /**
   * stack.download (#61): the tar archive of one backup. The job reads the snapshot in the repository and writes one file
   * in the executor's archives folder: it never reads or mounts a volume of the application, so the application is not
   * stopped, not asked anything and not started again; the lock only keeps another action off it meanwhile.
   */
  async #download(ctx: Ctx): Promise<void> {
    const { db, config } = this.#deps;
    const { op } = ctx;
    const { snapshotId, target, keyFields } = await this.#step(ctx, "validate", async () => {
      this.#requirePort(ctx);
      // The mark the request left: another archive of the application may have taken its place since.
      const row = await getAppStackBackupByArchiveOperation(db, op.id);
      if (!row || row.stackId !== op.resourceId || row.archiveStatus !== "preparing" || row.archiveTargetId === null) {
        throw new BackupStepFailure("other");
      }
      const copy = ((await listAppStackBackupCopies(db, [row.id])).get(row.id) ?? []).find(
        (c) => c.targetId === row.archiveTargetId && c.status === "succeeded" && c.snapshotId !== null,
      );
      if (!copy?.snapshotId) throw new BackupStepFailure("backup_copy_missing");
      const dispatch = await resolveDispatchTarget(db, config.secretsMasterKey, copy.targetId);
      if (dispatch === null) throw new BackupStepFailure("other");
      const resolvedKeyFields = await this.#resolveCopyKey(copy);
      return { snapshotId: copy.snapshotId, target: dispatch, keyFields: resolvedKeyFields };
    });
    const ended = await this.#step(ctx, "prepare", async () => {
      let started: BackupJobStatus;
      try {
        started = await ctx.executor.backups({
          action: "stackArchive",
          jobId: op.id,
          stackId: op.resourceId,
          target,
          snapshotId,
          ...keyFields,
        });
      } catch (err) {
        throw isAmbiguousFailure(err) ? err : new BackupStepFailure(refusalProblem(err));
      }
      const job = await this.#poll(ctx, op.id, started);
      if (job.state !== "succeeded") {
        throw new BackupStepFailure(job.state === "failed" ? normalizeBackupProblem(job.failure) : "interrupted");
      }
      return job;
    });
    ctx.current = "settle";
    await this.#settleDownload(ctx, ended);
  }

  /** stack.prune: closes rows an interrupted action left open, then removes what the retention rule lets go. */
  async #prune(ctx: Ctx): Promise<void> {
    const { db } = this.#deps;
    const stackId = ctx.op.resourceId;
    await this.#step(ctx, "validate", async () => {
      this.#requirePort(ctx);
      // This operation holds the application's lock, so no backup or restore of it is running now.
      for (const row of await listAppStackBackupsForRetention(db, stackId)) {
        if (row.status === "running") {
          await failRunningAppStackBackupCopies(db, row.id, "interrupted");
          await settleAppStackBackupAggregate(db, row.id);
        }
        if (row.restoreStatus === "running" && row.restoreOperationId !== null) {
          await settleAppStackRestore(db, { operationId: row.restoreOperationId, status: "failed", problem: "interrupted" });
        }
      }
    });
    await this.#step(ctx, "expire", async () => {
      if (!(await this.#expire(ctx, stackId))) throw new BackupStepFailure("other");
    });
    ctx.current = "settle";
    await this.#settle(ctx, { outcome: "succeeded", resume: false });
  }

  /** True when everything that had to go went; false leaves the rest, with its rows, to the next night. */
  async #expire(ctx: Ctx, stackId: string): Promise<boolean> {
    const { db, config, clock } = this.#deps;
    const backups = await listAppStackBackupsForRetention(db, stackId);
    if (backups.length === 0) return true;
    const copies = await listAppStackBackupCopies(
      db,
      backups.map((b) => b.id),
    );
    const [live] = await db
      .select({ id: appStacks.id })
      .from(appStacks)
      .where(and(eq(appStacks.id, stackId), isNull(appStacks.deletedAt)));
    const retentionDays = await appStackBackupRetentionDays(db);
    const incomplete = (await getAppStackIncompleteDataMark(db, stackId)) !== null;
    const selected = await expiredStackCopies(db, backups, copies, new Date(clock.now()), retentionDays, live !== undefined, incomplete);
    const expired = [...selected.keys()];
    if (expired.length === 0) return true;

    // A copy with no snapshot id may still have left one (a lost answer, an interrupted job): its job's tag finds it.
    // A row with neither has nothing to look for and is only a row.
    // Group by (targetId, backupKeyOrganizationId, backupKeyVersion) so each per-tenant key version (and legacy host-key
    // copies) runs a separate stackForget job with its exact encryption key and repoKeyScope.
    const unnamed: string[] = [];
    interface ExpireGroup {
      readonly targetId: string;
      readonly backupKeyOrganizationId: string | null;
      readonly backupKeyVersion: number | null;
      readonly copies: { id: string; snapshotId: string | null; jobId: string | null; archiveKeyVersion: number | null }[];
    }
    const byGroup = new Map<string, ExpireGroup>();
    for (const copy of [...selected.values()].flat()) {
      const jobId = copy.jobId !== null && BACKUP_COPY_JOB_ID_PATTERN.test(copy.jobId) ? copy.jobId : null;
      if (copy.snapshotId === null && jobId === null) {
        unnamed.push(copy.id);
      } else {
        const groupKey = `${copy.targetId}\0${copy.backupKeyOrganizationId ?? ""}\0${String(copy.backupKeyVersion ?? 0)}`;
        const existing = byGroup.get(groupKey);
        if (existing) {
          existing.copies.push({ id: copy.id, snapshotId: copy.snapshotId, jobId, archiveKeyVersion: copy.archiveKeyVersion });
        } else {
          byGroup.set(groupKey, {
            targetId: copy.targetId,
            backupKeyOrganizationId: copy.backupKeyOrganizationId,
            backupKeyVersion: copy.backupKeyVersion,
            copies: [{ id: copy.id, snapshotId: copy.snapshotId, jobId, archiveKeyVersion: copy.archiveKeyVersion }],
          });
        }
      }
    }
    await deleteAppStackBackupCopies(db, unnamed);

    let clean = true;
    let jobs = 0;
    for (const group of byGroup.values()) {
      const exclusive = group.copies.some((copy) => copy.archiveKeyVersion);
      const target = await resolveDispatchTarget(db, config.secretsMasterKey, group.targetId,
        exclusive ? ctx.op.organizationId ?? undefined : undefined);
      if (exclusive && target === null) {
        clean = false;
        continue;
      }
      if (target === null) {
        // A destination that is no longer configured cannot be reached: only the rows go.
        await deleteAppStackBackupCopies(
          db,
          group.copies.map((c) => c.id),
        );
        continue;
      }
      let keyFields: TransientTenantBackupKey = {};
      if (group.backupKeyOrganizationId !== null && group.backupKeyVersion !== null) {
        try {
          keyFields = await this.#resolveCopyKey(group, { allowDeletedOrganization: true });
        } catch {
          clean = false;
          continue;
        }
      }
      if (jobs >= FORGET_JOBS_PER_PASS) {
        clean = false;
        continue;
      }
      jobs += 1;
      const batch = group.copies.slice(0, FORGET_BATCH);
      if (batch.length < group.copies.length) clean = false;
      const jobId = jobs === 1 ? `${ctx.op.id}-forget` : `${ctx.op.id}-forget-t${String(jobs)}`;
      const snapshotIds = [...new Set(batch.flatMap((c) => (c.snapshotId === null ? [] : [c.snapshotId])))];
      const jobIds = [...new Set(batch.flatMap((c) => (c.snapshotId === null && c.jobId !== null ? [c.jobId] : [])))];
      try {
        const started = await ctx.executor.backups({
          action: "stackForget",
          jobId,
          stackId,
          target,
          ...(snapshotIds.length > 0 ? { snapshotIds } : {}),
          ...(exclusive ? { ownerObjects: batch.map((copy) => archiveObject(copy.id, copy.archiveKeyVersion!)) } : {}),
          ...(jobIds.length > 0 ? { jobIds } : {}),
          ...keyFields,
        });
        const ended = await this.#poll(ctx, jobId, started);
        if (ended.state === "succeeded") {
          await deleteAppStackBackupCopies(
            db,
            batch.map((c) => c.id),
          );
        } else {
          clean = false;
        }
      } catch (err) {
        if (isAmbiguousFailure(err)) throw err;
        clean = false;
      }
    }
    // The archive prepared from a backup (#61) lives only as long as the copy it was read from: when that copy is gone
    // its job is released, whether the backup goes (no copy left) or stays for another night with a copy that failed to
    // go (the row then stops offering an archive of a snapshot that no longer exists).
    const left = await listAppStackBackupCopies(db, expired);
    const rows = new Map(backups.map((b) => [b.id, b]));
    for (const id of expired) {
      const row = rows.get(id);
      const held = left.get(id) ?? [];
      if (!row) continue;
      // A mark with no destination (it should not exist) cannot name the copy it came from: the last copy ends it.
      const sourceGone = row.archiveTargetId === null ? held.length === 0 : !held.some((c) => c.targetId === row.archiveTargetId);
      if (!sourceGone) continue;
      await discardAppStackArchive(ctx.executor, row);
      if (held.length > 0 && row.archiveOperationId !== null) await releaseAppStackArchive(db, row.id, row.archiveOperationId);
    }
    // A copy may expire between scheduling and pruning. Release its credentials before deleting the last row.
    if (!live) await purgeExpiredAppStackSecrets(db, backups[0]!.organizationId, stackId, new Date(clock.now()));
    await deleteAppStackBackupsWithoutCopies(db, expired);
    return clean;
  }

  /**
   * Follows a job to its end under a renewed lease; the first read does not wait. The executor accepted the job: any
   * failure before its end is read is ambiguous, because settling now would release the application while it may run.
   * A job still running after `deadlineMs` is left to recovery the same way.
   */
  async #poll(
    ctx: Ctx,
    jobId: string,
    initial: BackupJobStatus,
    deadlineMs = APP_STACK_BACKUP_POLL_DEADLINE_MS,
  ): Promise<BackupJobStatus> {
    const { clock } = this.#deps;
    const began = clock.now();
    let status = initial;
    let failingSince: number | null = null;
    let first = true;
    while (status.state === "running") {
      if (clock.now() - began >= deadlineMs) throw ambiguous();
      try {
        await this.#renew(ctx);
        if (!first) await clock.sleep(APP_STACK_BACKUP_POLL_MS);
      } catch {
        throw ambiguous();
      }
      first = false;
      try {
        status = await ctx.executor.backups({ action: "status", jobId });
        failingSince = null;
      } catch {
        failingSince ??= clock.now();
        if (clock.now() - failingSince >= APP_STACK_BACKUP_POLL_GIVE_UP_MS) throw ambiguous();
      }
    }
    return status;
  }

  /** One status read: the job's state, or why it could not be read (recovery counts some of them, issue #183). */
  async #read(ctx: Ctx, jobId: string): Promise<{ readonly job: BackupJobStatus } | { readonly err: unknown }> {
    try {
      return { job: await ctx.executor.backups({ action: "status", jobId }) };
    } catch (err) {
      return { err };
    }
  }
}
