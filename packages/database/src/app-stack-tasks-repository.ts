// Tasks of applications (ADR-0042): the schedule of a task, its runs and the request side of a run.
// A run waits for the lane of tasks under a lock of its own (one run waiting or running per application) and takes the
// application's lock only when it begins. Lock order: app_stacks row FOR UPDATE → app_stack_task_schedules row FOR
// UPDATE; without the app_stacks row, a run's row before its schedule's (the order of the trigger of 0031). No function
// here takes or returns a command: the command of a task is read from the template when the run begins. What a run
// printed lives only in its row.

import {
  APP_STACK_RESOURCE_TYPE,
  APP_STACK_TASK_KIND,
  APP_STACK_TASK_LIMITS,
  APP_STACK_TASK_STEPS,
  appStackLockKey,
  appStackTaskQueueKey,
  appStackTaskRunRefusal,
  boundAppStackTaskOutput,
  type AppStackStatus,
  type AppStackTaskRunFinalStatus,
  type AppStackTaskRunProblem,
  type AppStackTaskSchedule,
  type AppStackTaskSkipReason,
  type ErrorCode,
} from "@hosting-panel/contracts";
import { and, asc, desc, eq, gt, inArray, isNull, lt, or, sql, type SQL } from "drizzle-orm";
import { AppStackRepositoryError } from "./app-stacks-repository.js";
import type { DatabaseExecutor, HostingPanelDatabase } from "./client.js";
import {
  ACTIVE_OPERATION_LOCK_STATUSES,
  enqueueOperationTransactional,
  findAppStackHostInfo,
} from "./operations-repository.js";
import { appStackTaskRuns, appStackTaskSchedules, appStacks, operations } from "./schema.js";

export type AppStackTaskScheduleRow = typeof appStackTaskSchedules.$inferSelect;
export type AppStackTaskRunRow = typeof appStackTaskRuns.$inferSelect;
/** A run without what it printed. */
export type AppStackTaskRunSummaryRow = Omit<AppStackTaskRunRow, "output" | "outputTruncated">;

interface StackScope {
  readonly organizationId: string;
  readonly stackId: string;
}
interface TaskScope extends StackScope {
  readonly taskKey: string;
}
/** A schedule as the scheduler read it: a write is dropped when the schedule was changed in the meantime. */
interface SlotScope {
  readonly stackId: string;
  readonly taskKey: string;
  readonly changedAt: Date;
  readonly slot: Date;
}

const SUMMARY = {
  id: appStackTaskRuns.id,
  stackId: appStackTaskRuns.stackId,
  organizationId: appStackTaskRuns.organizationId,
  taskKey: appStackTaskRuns.taskKey,
  componentKey: appStackTaskRuns.componentKey,
  trigger: appStackTaskRuns.trigger,
  requestedBy: appStackTaskRuns.requestedBy,
  slotAt: appStackTaskRuns.slotAt,
  operationId: appStackTaskRuns.operationId,
  status: appStackTaskRuns.status,
  problem: appStackTaskRuns.problem,
  exitCode: appStackTaskRuns.exitCode,
  requestedAt: appStackTaskRuns.requestedAt,
  startedAt: appStackTaskRuns.startedAt,
  endedAt: appStackTaskRuns.endedAt,
} as const;

function codedError(message: string, code: ErrorCode): Error {
  return Object.assign(new Error(message), { code });
}

/** The schedule a row stands for; no row is "never". */
export function appStackTaskScheduleOf(
  row: Pick<AppStackTaskScheduleRow, "frequency" | "hourUtc" | "weekday"> | null | undefined,
): AppStackTaskSchedule {
  if (!row) return { frequency: "never" };
  if (row.frequency === "hourly") return { frequency: "hourly" };
  if (row.frequency === "daily") return { frequency: "daily", hourUtc: row.hourUtc ?? 0 };
  return { frequency: "weekly", weekday: row.weekday ?? 1, hourUtc: row.hourUtc ?? 0 };
}

// A schedule row written by SQL keeps microseconds, a Date does not: both sides are compared at the millisecond.
const sameChange = (changedAt: Date): SQL => sql`date_trunc('milliseconds', ${appStackTaskSchedules.changedAt}) = ${changedAt.toISOString()}::timestamptz`;
const slotOwed = (slot: Date): SQL =>
  or(isNull(appStackTaskSchedules.servedSlotAt), lt(appStackTaskSchedules.servedSlotAt, slot)) as SQL;
const ofSlot = (input: SlotScope): SQL =>
  and(
    eq(appStackTaskSchedules.stackId, input.stackId),
    eq(appStackTaskSchedules.taskKey, input.taskKey),
    sameChange(input.changedAt),
    slotOwed(input.slot),
  ) as SQL;

export interface EnqueueAppStackTaskRunInput extends TaskScope {
  /** Minted by the caller (`srun_…`): the operation's payload carries it. */
  readonly runId: string;
  readonly componentKey: string;
  /** The installed revision the task was read from: another one by now means the application has just changed. */
  readonly appliedRevisionId: string;
  readonly request:
    | { readonly trigger: "manual"; readonly requestedByUserId: string | null; readonly idempotencyKey: string; readonly requestHash: string }
    | { readonly trigger: "schedule"; readonly slot: Date; readonly changedAt: Date };
  readonly now?: Date;
}

export type EnqueueAppStackTaskRunResult =
  | { readonly outcome: "queued"; readonly run: AppStackTaskRunRow; readonly operationId: string; readonly idempotentReplay: boolean }
  /** Nothing was written. `busy`: the application is being changed; `not_running`: it is stopped, failed or never installed. */
  | { readonly outcome: "refused"; readonly reason: "busy" | "not_running"; readonly status: AppStackStatus }
  /** A time of a schedule that is no longer owed (already dealt with, or the schedule has changed). */
  | { readonly outcome: "stale" };

/**
 * One transaction: replay, the application's row and lock, the operation, the run row and (for a schedule) the served
 * time. Keeps the last runs of the task and drops the older ones. A time of a schedule that already has a run (it ran
 * while the clock was ahead, and its served time was reset since) is served again without a second run: `stale`. That is
 * read before the application is checked for being busy, and the unique index of the time is the backstop of a race.
 */
export async function enqueueAppStackTaskRunTransactional(
  db: HostingPanelDatabase,
  input: EnqueueAppStackTaskRunInput,
): Promise<EnqueueAppStackTaskRunResult> {
  try {
    return await enqueueInOneTransaction(db, input);
  } catch (err) {
    const request = input.request;
    if (request.trigger !== "schedule" || !isUniqueViolationOf(err, "uq_app_stack_task_runs_slot")) throw err;
    // Another writer made the run between the check and the insert. The transaction is rolled back: the operation it queued is gone too.
    await serveAppStackTaskSlot(db, { stackId: input.stackId, taskKey: input.taskKey, changedAt: request.changedAt, slot: request.slot });
    return { outcome: "stale" };
  }
}

/**
 * Whether an operation queued or running holds the application (`stack:<id>`) or its lane of tasks (`stack:<id>:task`):
 * another run of it waiting or running, or any other action. What refuses a run as `busy` before its status is read.
 */
export async function appStackHeldForTaskRun(db: DatabaseExecutor, stackId: string): Promise<boolean> {
  const [active] = await db
    .select({ id: operations.id })
    .from(operations)
    .where(
      and(
        inArray(operations.lockKey, [appStackTaskQueueKey(stackId), appStackLockKey(stackId)]),
        inArray(operations.status, [...ACTIVE_OPERATION_LOCK_STATUSES]),
      ),
    )
    .limit(1);
  return active !== undefined;
}

/**
 * Whether the operation that holds the application's lock (`stack:<id>`) is a run of a task: one takes it only while it
 * executes. What tells a task from a change when another action of the application is refused (ADR-0037, ADR-0041).
 */
export async function taskRunHoldsStack(db: DatabaseExecutor, stackId: string): Promise<boolean> {
  const [holder] = await db
    .select({ kind: operations.kind })
    .from(operations)
    .where(and(eq(operations.lockKey, appStackLockKey(stackId)), inArray(operations.status, [...ACTIVE_OPERATION_LOCK_STATUSES])))
    .limit(1);
  return holder?.kind === APP_STACK_TASK_KIND;
}

/** A time of a schedule written as a queued run would have left it: served, and the note of an earlier refusal gone. */
async function serveAppStackTaskSlot(db: DatabaseExecutor, input: SlotScope): Promise<void> {
  await db
    .update(appStackTaskSchedules)
    .set({ servedSlotAt: input.slot, skippedSlotAt: null, skipReason: null })
    .where(ofSlot(input));
}

async function enqueueInOneTransaction(db: HostingPanelDatabase, input: EnqueueAppStackTaskRunInput): Promise<EnqueueAppStackTaskRunResult> {
  const request = input.request;
  return db.transaction(async (tx) => {
    if (request.trigger === "manual") {
      const [prior] = await tx
        .select()
        .from(operations)
        .where(and(eq(operations.organizationId, input.organizationId), eq(operations.idempotencyKey, request.idempotencyKey)));
      if (prior) {
        const [run] = await tx.select().from(appStackTaskRuns).where(eq(appStackTaskRuns.operationId, prior.id));
        const same =
          prior.kind === APP_STACK_TASK_KIND && prior.resourceId === input.stackId && prior.requestHash === request.requestHash && run?.taskKey === input.taskKey;
        if (!same || !run) {
          throw codedError(`Idempotency key '${request.idempotencyKey}' was already used for a different request`, "IDEMPOTENCY_CONFLICT");
        }
        return { outcome: "queued", run, operationId: prior.id, idempotentReplay: true };
      }
    }

    const [stack] = await tx
      .select()
      .from(appStacks)
      .where(and(eq(appStacks.id, input.stackId), eq(appStacks.organizationId, input.organizationId), isNull(appStacks.deletedAt)))
      .for("update");
    if (!stack) throw new AppStackRepositoryError("NOT_FOUND", "Application not found.");

    if (request.trigger === "schedule") {
      const [owed] = await tx
        .select({ taskKey: appStackTaskSchedules.taskKey })
        .from(appStackTaskSchedules)
        .where(ofSlot({ stackId: stack.id, taskKey: input.taskKey, changedAt: request.changedAt, slot: request.slot }))
        .for("update");
      if (!owed) return { outcome: "stale" };
      // A time that already has a run is served, whatever the application is doing now: a run that still goes on is that
      // very run holding it, and the time must not read as busy, nor be written as skipped when its window ends.
      const [ran] = await tx
        .select({ id: appStackTaskRuns.id })
        .from(appStackTaskRuns)
        .where(and(eq(appStackTaskRuns.stackId, stack.id), eq(appStackTaskRuns.taskKey, input.taskKey), eq(appStackTaskRuns.slotAt, request.slot)));
      if (ran) {
        await serveAppStackTaskSlot(tx, { stackId: stack.id, taskKey: input.taskKey, changedAt: request.changedAt, slot: request.slot });
        return { outcome: "stale" };
      }
    }

    const lockKey = appStackTaskQueueKey(stack.id);
    const reason = appStackTaskRunRefusal(stack.status, stack.appliedRevisionId, await appStackHeldForTaskRun(tx, stack.id));
    if (reason !== null) return { outcome: "refused", reason, status: stack.status };
    // The revision the request was made against is not the one installed now: a change went through since.
    if (stack.appliedRevisionId !== input.appliedRevisionId) return { outcome: "refused", reason: "busy", status: stack.status };

    const hostId = (await findAppStackHostInfo(tx, stack.id))?.hostId ?? null;
    const now = input.now ?? new Date();
    const { operation } = await enqueueOperationTransactional(tx as unknown as HostingPanelDatabase, {
      organizationId: stack.organizationId,
      kind: APP_STACK_TASK_KIND,
      resourceType: APP_STACK_RESOURCE_TYPE,
      resourceId: stack.id,
      ...(hostId ? { targetHostId: hostId } : {}),
      ...(request.trigger === "manual"
        ? { requestedByUserId: request.requestedByUserId ?? undefined, idempotencyKey: request.idempotencyKey, requestHash: request.requestHash }
        : {}),
      lockKey,
      outboxPayload: { stackId: stack.id, runId: input.runId },
      steps: APP_STACK_TASK_STEPS,
    });
    const [run] = await tx
      .insert(appStackTaskRuns)
      .values({
        id: input.runId,
        stackId: stack.id,
        organizationId: stack.organizationId,
        taskKey: input.taskKey,
        componentKey: input.componentKey,
        trigger: request.trigger,
        requestedBy: request.trigger === "manual" ? request.requestedByUserId : null,
        slotAt: request.trigger === "schedule" ? request.slot : null,
        operationId: operation.id,
        status: "queued",
        requestedAt: now,
      })
      .returning();
    if (request.trigger === "schedule") {
      await tx
        .update(appStackTaskSchedules)
        .set({ servedSlotAt: request.slot, skippedSlotAt: null, skipReason: null })
        .where(and(eq(appStackTaskSchedules.stackId, stack.id), eq(appStackTaskSchedules.taskKey, input.taskKey)));
    }
    // The last runs of the task stay; a run that has not ended is the newest one (the locks allow one at a time).
    // A run requested later than `now` is set aside, neither dropped nor counted. That is a run of a clock that ran
    // ahead, seen once the clock is right: while the clock still runs ahead its own runs are ordinary ones here and
    // the oldest beyond `runsKept` leave, so a time whose run is gone can run once more (ADR-0042 A7).
    const asOf = sql`${now.toISOString()}::timestamptz`;
    await tx.execute(sql`
      DELETE FROM app_stack_task_runs
      WHERE stack_id = ${stack.id} AND task_key = ${input.taskKey} AND ended_at IS NOT NULL AND requested_at <= ${asOf} AND id IN (
        SELECT id FROM app_stack_task_runs
        WHERE stack_id = ${stack.id} AND task_key = ${input.taskKey} AND requested_at <= ${asOf}
        ORDER BY requested_at DESC, id DESC
        OFFSET ${APP_STACK_TASK_LIMITS.runsKept}
      )`);
    return { outcome: "queued", run: run!, operationId: operation.id, idempotentReplay: false };
  });
}

/** A run by its id, whatever the application (the worker has only the id from the operation's payload). */
export async function getAppStackTaskRun(db: DatabaseExecutor, input: { readonly runId: string }): Promise<AppStackTaskRunRow | null> {
  const [run] = await db.select().from(appStackTaskRuns).where(eq(appStackTaskRuns.id, input.runId));
  return run ?? null;
}

/** queued → running. False when the run is not queued any more. */
export async function startAppStackTaskRun(
  db: DatabaseExecutor,
  input: { readonly runId: string; readonly startedAt: Date; readonly componentKey?: string },
): Promise<boolean> {
  const updated = await db
    .update(appStackTaskRuns)
    .set({ status: "running", startedAt: input.startedAt, ...(input.componentKey === undefined ? {} : { componentKey: input.componentKey }) })
    .where(and(eq(appStackTaskRuns.id, input.runId), eq(appStackTaskRuns.status, "queued")))
    .returning({ id: appStackTaskRuns.id });
  return updated.length === 1;
}

export interface BeginAppStackTaskRunInput {
  readonly runId: string;
  readonly operationId: string;
  /** The installed revision the task was read from: another one by now means the application has just changed. */
  readonly revisionId: string;
  /** The component that revision gives the task. */
  readonly componentKey: string;
  readonly startedAt: Date;
}

export type BeginAppStackTaskRunResult =
  | { readonly outcome: "started" }
  /** Nothing was written: the run has not started and holds nothing of the application. */
  | { readonly outcome: "refused"; readonly reason: "busy" | "not_running" }
  /** The run is not a queued run of this operation any more, or its application is gone. */
  | { readonly outcome: "gone" };

/** A unique index refused the write (the driver's error may be nested in `cause`). */
const isUniqueViolationOf = (err: unknown, index: string): boolean => {
  for (let current: unknown = err, depth = 0; current && typeof current === "object" && depth < 4; depth += 1) {
    const e = current as { code?: unknown; constraint?: unknown; message?: unknown; cause?: unknown };
    if (e.code === "23505" && (e.constraint === index || String(e.message).includes(index))) return true;
    current = e.cause;
  }
  return false;
};
const isActiveLockTaken = (err: unknown): boolean => isUniqueViolationOf(err, "uq_operations_active_lock");

/**
 * A queued run begins: in one transaction its operation trades the lock it waited under for the application's lock and
 * the run becomes running. Refused while another operation of the application is queued or running, or while the
 * application is not running: then nothing is written, and the run never held the application.
 */
export async function beginAppStackTaskRunTransactional(
  db: HostingPanelDatabase,
  input: BeginAppStackTaskRunInput,
): Promise<BeginAppStackTaskRunResult> {
  try {
    return await db.transaction(async (tx): Promise<BeginAppStackTaskRunResult> => {
      const [run] = await tx
        .select({ stackId: appStackTaskRuns.stackId, status: appStackTaskRuns.status })
        .from(appStackTaskRuns)
        .where(and(eq(appStackTaskRuns.id, input.runId), eq(appStackTaskRuns.operationId, input.operationId)));
      if (!run || run.status !== "queued") return { outcome: "gone" };
      const [stack] = await tx
        .select()
        .from(appStacks)
        .where(and(eq(appStacks.id, run.stackId), isNull(appStacks.deletedAt)))
        .for("update");
      if (!stack) return { outcome: "gone" };
      const [op] = await tx.select({ status: operations.status }).from(operations).where(eq(operations.id, input.operationId)).for("update");
      if (!op || !(ACTIVE_OPERATION_LOCK_STATUSES as readonly string[]).includes(op.status)) return { outcome: "gone" };

      const lockKey = appStackLockKey(stack.id);
      const [active] = await tx
        .select({ id: operations.id })
        .from(operations)
        .where(and(eq(operations.lockKey, lockKey), inArray(operations.status, [...ACTIVE_OPERATION_LOCK_STATUSES])));
      const reason = appStackTaskRunRefusal(stack.status, stack.appliedRevisionId, active !== undefined);
      if (reason !== null) return { outcome: "refused", reason };
      if (stack.appliedRevisionId !== input.revisionId) return { outcome: "refused", reason: "busy" };

      if (!(await startAppStackTaskRun(tx, input))) return { outcome: "gone" };
      await tx.update(operations).set({ lockKey, updatedAt: new Date() }).where(eq(operations.id, input.operationId));
      return { outcome: "started" };
    });
  } catch (err) {
    // Taken by an operation that did not lock the application's row first.
    if (isActiveLockTaken(err)) return { outcome: "refused", reason: "busy" };
    throw err;
  }
}

export interface FinishAppStackTaskRunInput {
  readonly runId: string;
  readonly status: AppStackTaskRunFinalStatus;
  readonly problem: AppStackTaskRunProblem | null;
  readonly exitCode: number | null;
  /** When the command started, if it did; null keeps what is written. */
  readonly startedAt: Date | null;
  readonly endedAt: Date;
  readonly output: string;
  readonly outputTruncated: boolean;
}

/** Writes how a run ended, once: false when it had already ended. What it printed is bounded again here. */
export async function finishAppStackTaskRun(db: DatabaseExecutor, input: FinishAppStackTaskRunInput): Promise<boolean> {
  const bound = boundAppStackTaskOutput(input.output === "" ? [] : input.output.split("\n"));
  const updated = await db
    .update(appStackTaskRuns)
    .set({
      status: input.status,
      problem: input.problem,
      exitCode: input.exitCode,
      // A run that did not start has no start, whatever was written when it was sent.
      ...(input.status === "not_started" ? { startedAt: null } : input.startedAt !== null ? { startedAt: input.startedAt } : {}),
      endedAt: input.endedAt,
      output: bound.output,
      outputTruncated: input.outputTruncated || bound.truncated,
    })
    .where(and(eq(appStackTaskRuns.id, input.runId), inArray(appStackTaskRuns.status, ["queued", "running"])))
    .returning({ id: appStackTaskRuns.id });
  return updated.length === 1;
}

/**
 * Runs left queued or running although their operation has ended (the panel stopped between the two writes): a queued
 * one never started, a running one has an outcome nobody knows. Neither is started again. A run ends no earlier than it
 * was requested or started: one stamped by a clock that ran ahead ends at that time.
 */
export async function repairOrphanedAppStackTaskRunsTransactional(db: DatabaseExecutor, now = new Date()): Promise<number> {
  const active = sql.join(
    ACTIVE_OPERATION_LOCK_STATUSES.map((status) => sql`${status}`),
    sql`, `,
  );
  const repaired = await db
    .update(appStackTaskRuns)
    .set({
      status: sql`CASE WHEN ${appStackTaskRuns.status} = 'queued' THEN 'not_started' ELSE 'unknown' END`,
      problem: sql`CASE WHEN ${appStackTaskRuns.status} = 'queued' THEN 'unavailable' ELSE 'outcome_lost' END`,
      // GREATEST ignores NULL: a queued run, which never started, has only its request to go by.
      endedAt: sql`GREATEST(${now.toISOString()}::timestamptz, ${appStackTaskRuns.requestedAt}, ${appStackTaskRuns.startedAt})`,
    })
    .where(
      and(
        inArray(appStackTaskRuns.status, ["queued", "running"]),
        sql`NOT EXISTS (SELECT 1 FROM operations o WHERE o.id = ${appStackTaskRuns.operationId} AND o.status IN (${active}))`,
      ),
    )
    .returning({ id: appStackTaskRuns.id });
  return repaired.length;
}

/**
 * A run requested later than `now` goes after the others in both lists: it is a run of a clock that ran ahead, seen once
 * the clock is right, and it must not stay first over every run made since. No stored time is rewritten, so when real
 * time passes such a run it takes its place by its stored time (ADR-0042 A7), which is accepted.
 */
const requestedAfter = (now: Date): SQL => sql`(${appStackTaskRuns.requestedAt} > ${now.toISOString()}::timestamptz)`;

/** The last runs of a task, newest first, with what they printed. */
export function listAppStackTaskRuns(db: DatabaseExecutor, input: TaskScope, now = new Date()): Promise<AppStackTaskRunRow[]> {
  return db
    .select()
    .from(appStackTaskRuns)
    .where(
      and(
        eq(appStackTaskRuns.stackId, input.stackId),
        eq(appStackTaskRuns.organizationId, input.organizationId),
        eq(appStackTaskRuns.taskKey, input.taskKey),
      ),
    )
    .orderBy(requestedAfter(now), desc(appStackTaskRuns.requestedAt), desc(appStackTaskRuns.id))
    .limit(APP_STACK_TASK_LIMITS.runsKept);
}

/** The latest run of every task of an application, without what it printed. */
export function listLatestAppStackTaskRuns(db: DatabaseExecutor, input: StackScope, now = new Date()): Promise<AppStackTaskRunSummaryRow[]> {
  return db
    .selectDistinctOn([appStackTaskRuns.taskKey], SUMMARY)
    .from(appStackTaskRuns)
    .where(and(eq(appStackTaskRuns.stackId, input.stackId), eq(appStackTaskRuns.organizationId, input.organizationId)))
    .orderBy(asc(appStackTaskRuns.taskKey), requestedAfter(now), desc(appStackTaskRuns.requestedAt), desc(appStackTaskRuns.id));
}

export interface SetAppStackTaskScheduleInput extends TaskScope {
  readonly schedule: AppStackTaskSchedule;
  readonly changedBy: string | null;
  readonly now?: Date;
}

/** What setting a schedule did: the row now stored (none for "never") and whether anything changed. */
export interface SetAppStackTaskScheduleResult {
  readonly row: AppStackTaskScheduleRow | null;
  readonly changed: boolean;
}

/**
 * Sets when a task runs by itself; "never" removes the row. A changed schedule starts clean: no time before the change
 * is owed, and the note of a skipped time goes. The same schedule saved again is not a change: the row is returned as it
 * is (its change time, the time served and the note stay) with `changed` false, and so is "never" over no row.
 */
export async function setAppStackTaskScheduleTransactional(
  db: HostingPanelDatabase,
  input: SetAppStackTaskScheduleInput,
): Promise<SetAppStackTaskScheduleResult> {
  return db.transaction(async (tx) => {
    const [stack] = await tx
      .select({ id: appStacks.id, organizationId: appStacks.organizationId })
      .from(appStacks)
      .where(and(eq(appStacks.id, input.stackId), eq(appStacks.organizationId, input.organizationId), isNull(appStacks.deletedAt)))
      .for("update");
    if (!stack) throw new AppStackRepositoryError("NOT_FOUND", "Application not found.");
    const schedule = input.schedule;
    const [stored] = await tx
      .select()
      .from(appStackTaskSchedules)
      .where(and(eq(appStackTaskSchedules.stackId, stack.id), eq(appStackTaskSchedules.taskKey, input.taskKey)));
    if (schedule.frequency === "never") {
      if (!stored) return { row: null, changed: false };
      await tx
        .delete(appStackTaskSchedules)
        .where(and(eq(appStackTaskSchedules.stackId, stack.id), eq(appStackTaskSchedules.taskKey, input.taskKey)));
      return { row: null, changed: true };
    }
    const hourUtc = schedule.frequency === "hourly" ? null : schedule.hourUtc;
    const weekday = schedule.frequency === "weekly" ? schedule.weekday : null;
    if (stored && stored.frequency === schedule.frequency && stored.hourUtc === hourUtc && stored.weekday === weekday) {
      return { row: stored, changed: false };
    }
    const values = {
      frequency: schedule.frequency,
      hourUtc,
      weekday,
      changedAt: input.now ?? new Date(),
      changedBy: input.changedBy,
      servedSlotAt: null,
      skippedSlotAt: null,
      skipReason: null,
    };
    const [row] = await tx
      .insert(appStackTaskSchedules)
      .values({ stackId: stack.id, organizationId: stack.organizationId, taskKey: input.taskKey, ...values })
      .onConflictDoUpdate({ target: [appStackTaskSchedules.stackId, appStackTaskSchedules.taskKey], set: values })
      .returning();
    return { row: row!, changed: true };
  });
}

export function listAppStackTaskSchedules(db: DatabaseExecutor, input: StackScope): Promise<AppStackTaskScheduleRow[]> {
  return db
    .select()
    .from(appStackTaskSchedules)
    .where(and(eq(appStackTaskSchedules.stackId, input.stackId), eq(appStackTaskSchedules.organizationId, input.organizationId)))
    .orderBy(asc(appStackTaskSchedules.taskKey));
}

export interface AppStackTaskScheduleOfLiveStack {
  readonly schedule: AppStackTaskScheduleRow;
  readonly stackStatus: AppStackStatus;
  readonly appliedRevisionId: string | null;
}

/** Every schedule of an application that is not deleted, with what the scheduler needs to know of the application. */
export function listAppStackTaskSchedulesOfLiveStacks(db: DatabaseExecutor): Promise<AppStackTaskScheduleOfLiveStack[]> {
  return db
    .select({ schedule: appStackTaskSchedules, stackStatus: appStacks.status, appliedRevisionId: appStacks.appliedRevisionId })
    .from(appStackTaskSchedules)
    .innerJoin(appStacks, eq(appStacks.id, appStackTaskSchedules.stackId))
    .where(isNull(appStacks.deletedAt))
    .orderBy(asc(appStackTaskSchedules.stackId), asc(appStackTaskSchedules.taskKey));
}

/**
 * A schedule whose served time, change time or skip note is later than `now` (plus the tolerance of one pass: the clock
 * was read before this runs, and a schedule saved since is a moment ahead of it) was written by a clock that ran ahead
 * (the clock is the API's, and it has been set right): such a time would hide every time owed until real time passes it.
 * The schedule starts clean at `now`, like a changed one: the times before it are not owed. A skip note that is later
 * than `now` goes with it; an earlier one stays. Returns how many schedules were reset.
 */
export async function repairAppStackTaskSchedulesAheadOfClock(db: DatabaseExecutor, now: Date): Promise<number> {
  const limit = new Date(now.getTime() + APP_STACK_TASK_LIMITS.clockAheadToleranceMs);
  const noteAhead = sql`${appStackTaskSchedules.skippedSlotAt} > ${now.toISOString()}::timestamptz`;
  const repaired = await db
    .update(appStackTaskSchedules)
    .set({
      servedSlotAt: null,
      changedAt: now,
      // The right side of a SET reads the row as it was: both columns of the note are decided by the same old note.
      skippedSlotAt: sql`CASE WHEN ${noteAhead} THEN NULL ELSE ${appStackTaskSchedules.skippedSlotAt} END`,
      skipReason: sql`CASE WHEN ${noteAhead} THEN NULL ELSE ${appStackTaskSchedules.skipReason} END`,
    })
    .where(
      or(gt(appStackTaskSchedules.servedSlotAt, limit), gt(appStackTaskSchedules.changedAt, limit), gt(appStackTaskSchedules.skippedSlotAt, limit)),
    )
    .returning({ taskKey: appStackTaskSchedules.taskKey });
  return repaired.length;
}

/** A time that could not be queued now: the reason is kept and the time stays owed (it is tried again). */
export async function noteAppStackTaskSlotRefused(
  db: DatabaseExecutor,
  input: SlotScope & { readonly reason: AppStackTaskSkipReason },
): Promise<boolean> {
  const updated = await db
    .update(appStackTaskSchedules)
    .set({ skippedSlotAt: input.slot, skipReason: input.reason })
    .where(ofSlot(input))
    .returning({ taskKey: appStackTaskSchedules.taskKey });
  return updated.length === 1;
}

/**
 * Closes a time without a run: it is not owed any more. `skipped` writes it as skipped, with the reason already noted
 * for that time or `missed` when there is none; without it the time passes with no note (the installed version does not
 * have the task). A time that already has a run (it ran while the clock was ahead) is never written as skipped: it is
 * served, with no note, in the same transaction, and the answer is false, as for a time that is not owed any more.
 */
export async function closeAppStackTaskSlot(db: DatabaseExecutor, input: SlotScope & { readonly skipped: boolean }): Promise<boolean> {
  if (!input.skipped) return writeClosedAppStackTaskSlot(db, input);
  return db.transaction(async (tx) => {
    const [ran] = await tx
      .select({ id: appStackTaskRuns.id })
      .from(appStackTaskRuns)
      .where(and(eq(appStackTaskRuns.stackId, input.stackId), eq(appStackTaskRuns.taskKey, input.taskKey), eq(appStackTaskRuns.slotAt, input.slot)));
    if (!ran) return writeClosedAppStackTaskSlot(tx, input);
    await serveAppStackTaskSlot(tx, input);
    return false;
  });
}

async function writeClosedAppStackTaskSlot(db: DatabaseExecutor, input: SlotScope & { readonly skipped: boolean }): Promise<boolean> {
  const slot = sql`${input.slot.toISOString()}::timestamptz`;
  const updated = await db
    .update(appStackTaskSchedules)
    .set({
      servedSlotAt: input.slot,
      ...(input.skipped
        ? {
            // The right side of a SET reads the row as it was: the reason noted for this very time is kept.
            skipReason: sql`CASE WHEN ${appStackTaskSchedules.skippedSlotAt} = ${slot} THEN ${appStackTaskSchedules.skipReason} ELSE 'missed' END`,
            skippedSlotAt: input.slot,
          }
        : {}),
    })
    .where(ofSlot(input))
    .returning({ taskKey: appStackTaskSchedules.taskKey });
  return updated.length === 1;
}

/**
 * A run of a schedule that could not begin gives its time back: the time is owed again with the reason noted and is
 * tried at the next passes inside its window, like a time refused when it was to be queued. The run, which never
 * started, goes: a skipped time is written on its schedule, not as a run. False, with nothing written, for a run that is
 * not a queued run of a schedule, or when the schedule has moved on since (changed, or a later time served). Call it in
 * the transaction that closes the run's operation.
 * The run's row is locked before the schedule's row, in the order of the trigger that forgets the tasks of a deleted
 * application (its runs, then its schedules): the delete of an application never waits on this in a cycle.
 */
export async function reopenAppStackTaskSlot(
  db: DatabaseExecutor,
  input: { readonly runId: string; readonly reason: Exclude<AppStackTaskSkipReason, "missed"> },
): Promise<boolean> {
  const [run] = await db
    .select({ stackId: appStackTaskRuns.stackId, taskKey: appStackTaskRuns.taskKey, slotAt: appStackTaskRuns.slotAt, status: appStackTaskRuns.status })
    .from(appStackTaskRuns)
    .where(eq(appStackTaskRuns.id, input.runId))
    .for("update");
  if (!run || run.status !== "queued" || run.slotAt === null) return false;
  const reopened = await db
    .update(appStackTaskSchedules)
    .set({ servedSlotAt: null, skippedSlotAt: run.slotAt, skipReason: input.reason })
    .where(
      and(
        eq(appStackTaskSchedules.stackId, run.stackId),
        eq(appStackTaskSchedules.taskKey, run.taskKey),
        eq(appStackTaskSchedules.servedSlotAt, run.slotAt),
      ),
    )
    .returning({ taskKey: appStackTaskSchedules.taskKey });
  if (reopened.length !== 1) return false;
  await db.delete(appStackTaskRuns).where(and(eq(appStackTaskRuns.id, input.runId), eq(appStackTaskRuns.status, "queued")));
  return true;
}
