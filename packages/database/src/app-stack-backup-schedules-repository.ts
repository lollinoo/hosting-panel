// The nightly switch of an application (ADR-0038 K12): one row per application, off until someone turns it on. The row
// says which night the application was last dealt with and, when that night skipped it, why. Nothing here names a
// destination, a path or a snapshot.
import {
  APP_STACK_NIGHTLY_BACKUP_KEY_PREFIX,
  APP_STACK_RESOURCE_TYPE,
  type AppStackBackupSkipReason,
  type AppStackStatus,
} from "@hosting-panel/contracts";
import { and, asc, count, desc, eq, gt, inArray, isNotNull, isNull, like, ne, or, sql } from "drizzle-orm";
import type { DatabaseExecutor } from "./client.js";
import { ACTIVE_OPERATION_LOCK_STATUSES } from "./operations-repository.js";
import {
  appStackBackupSchedules,
  appStackBackups,
  appStacks,
  auditEvents,
  backupPolicies,
  operations,
  organizations,
} from "./schema.js";

export interface AppStackBackupScheduleState {
  readonly enabled: boolean;
  /** The night (the sites' run day) the application was last dealt with. */
  readonly lastRunOn: string | null;
  /** Why that night did not save it; null when it was saved or is waiting for its turn. */
  readonly lastSkip: AppStackBackupSkipReason | null;
}

const OFF: AppStackBackupScheduleState = { enabled: false, lastRunOn: null, lastSkip: null };

const STATE_COLUMNS = {
  enabled: appStackBackupSchedules.enabled,
  lastRunOn: appStackBackupSchedules.lastRunOn,
  lastSkip: appStackBackupSchedules.lastSkip,
};

/** An application with no row is switched off. */
export async function getAppStackBackupSchedule(db: DatabaseExecutor, stackId: string): Promise<AppStackBackupScheduleState> {
  const [row] = await db.select(STATE_COLUMNS).from(appStackBackupSchedules).where(eq(appStackBackupSchedules.stackId, stackId));
  return row ?? OFF;
}

/**
 * Turns the switch on or off. Run it in the transaction that writes the audit row: `changed` says whether there is
 * anything to audit. Turning it on takes the run day in progress (or the last one) as dealt with, so the first backup is
 * the next night's, never one made the moment the switch moved.
 */
export async function setAppStackBackupSchedule(
  db: DatabaseExecutor,
  input: { readonly organizationId: string; readonly stackId: string; readonly enabled: boolean; readonly updatedBy: string | null },
): Promise<{ readonly state: AppStackBackupScheduleState; readonly changed: boolean }> {
  await db
    .insert(appStackBackupSchedules)
    .values({ stackId: input.stackId, organizationId: input.organizationId })
    .onConflictDoNothing({ target: appStackBackupSchedules.stackId });
  const [row] = await db
    .select({ ...STATE_COLUMNS, organizationId: appStackBackupSchedules.organizationId })
    .from(appStackBackupSchedules)
    .where(eq(appStackBackupSchedules.stackId, input.stackId))
    .for("update");
  // The row of an application of another organization is not this caller's to change.
  if (!row || row.organizationId !== input.organizationId) throw new Error("The backup schedule belongs to another organization.");
  if (row.enabled === input.enabled) return { state: { enabled: row.enabled, lastRunOn: row.lastRunOn, lastSkip: row.lastSkip }, changed: false };
  const [policy] = await db
    .select({ lastNightlyRunOn: backupPolicies.lastNightlyRunOn })
    .from(backupPolicies)
    .where(and(eq(backupPolicies.scope, "default_site"), isNull(backupPolicies.siteId)))
    .limit(1);
  const lastRunOn = input.enabled ? (policy?.lastNightlyRunOn ?? row.lastRunOn) : row.lastRunOn;
  await db
    .update(appStackBackupSchedules)
    .set({
      enabled: input.enabled,
      // The moment the switch went on: a backup that failed before it is not a night of this life of the switch.
      ...(input.enabled ? { enabledAt: new Date() } : {}),
      lastRunOn,
      lastSkip: null,
      updatedBy: input.updatedBy,
      updatedAt: new Date(),
    })
    .where(eq(appStackBackupSchedules.stackId, input.stackId));
  return { state: { enabled: input.enabled, lastRunOn, lastSkip: null }, changed: true };
}

/**
 * Reads the switch row of an application and locks it for the rest of the transaction, so the nightly phase that is about
 * to queue the application's backup sees the switch as it is then and the switch route (which locks the same row) waits
 * for it, or the other way round (#407). Null when the application has no row: its switch was never turned on. The
 * order of the locks is the run state of the night, this row, then the application's row.
 */
export async function lockAppStackBackupSchedule(db: DatabaseExecutor, stackId: string): Promise<AppStackBackupScheduleState | null> {
  const [row] = await db.select(STATE_COLUMNS).from(appStackBackupSchedules).where(eq(appStackBackupSchedules.stackId, stackId)).for("update");
  return row ?? null;
}

export interface DueAppStackBackup {
  readonly stackId: string;
  readonly organizationId: string;
  readonly status: AppStackStatus;
}

/**
 * The switched-on applications the night of `runDay` has not dealt with yet, by id, after `after`. A deleted
 * application is not due.
 */
export async function listDueAppStackBackupSchedules(
  db: DatabaseExecutor,
  input: { readonly runDay: string | null; readonly after: string | null; readonly limit: number },
): Promise<DueAppStackBackup[]> {
  const rows = await db
    .select({ stackId: appStacks.id, organizationId: appStacks.organizationId, status: appStacks.status })
    .from(appStackBackupSchedules)
    .innerJoin(
      appStacks,
      and(eq(appStacks.id, appStackBackupSchedules.stackId), eq(appStacks.organizationId, appStackBackupSchedules.organizationId)),
    )
    .where(
      and(
        eq(appStackBackupSchedules.enabled, true),
        isNull(appStacks.deletedAt),
        input.runDay === null ? undefined : or(isNull(appStackBackupSchedules.lastRunOn), ne(appStackBackupSchedules.lastRunOn, input.runDay)),
        input.after === null ? undefined : gt(appStacks.id, input.after),
      ),
    )
    .orderBy(asc(appStacks.id))
    .limit(input.limit);
  return rows;
}

/**
 * Closes the night for an application: `skip` is why it was not saved, or null when its backup was queued. Does
 * nothing for an application whose switch is off. True when a row changed.
 */
export async function markAppStackBackupSchedule(
  db: DatabaseExecutor,
  input: { readonly stackId: string; readonly runDay: string; readonly skip: AppStackBackupSkipReason | null },
): Promise<boolean> {
  const rows = await db
    .update(appStackBackupSchedules)
    .set({ lastRunOn: input.runDay, lastSkip: input.skip, updatedAt: new Date() })
    .where(and(eq(appStackBackupSchedules.stackId, input.stackId), eq(appStackBackupSchedules.enabled, true)))
    .returning({ stackId: appStackBackupSchedules.stackId });
  return rows.length > 0;
}

/** A backup or a restore of an application is waiting or running on this host: the nightly phase queues one at a time. */
export async function hasActiveAppStackBackupOperation(db: DatabaseExecutor): Promise<boolean> {
  const [row] = await db
    .select({ id: operations.id })
    .from(operations)
    .where(
      and(
        eq(operations.resourceType, APP_STACK_RESOURCE_TYPE),
        inArray(operations.kind, ["stack.backup", "stack.restore"]),
        inArray(operations.status, [...ACTIVE_OPERATION_LOCK_STATUSES]),
      ),
    )
    .limit(1);
  return row !== undefined;
}

export interface AppStackBackupAlertRow {
  readonly stackId: string;
  readonly stackName: string;
  readonly organizationName: string | null;
  readonly reason: "failed" | "partial" | "no_space" | "no_destination";
  readonly at: Date;
}

/**
 * The switched-on applications whose last night went wrong: the newest backup the night made ended failed, or ended
 * partial (it reached some of the destinations and not all), or the night was skipped for lack of space or because none
 * of the destinations chosen for it can be used. A failed or partial backup counts only when it started at or after the
 * moment the switch last went on, so turning the switch off and on again does not raise what its owner already turned it
 * off for. A failed or partial backup clears only with a backup that succeeds; a skipped night, only with a night that
 * queues the application. When both are true the later of the two names the reason.
 */
export async function listAppStackBackupAlerts(db: DatabaseExecutor): Promise<AppStackBackupAlertRow[]> {
  const live = await db
    .select({
      stackId: appStacks.id,
      stackName: appStacks.name,
      organizationName: organizations.name,
      lastSkip: appStackBackupSchedules.lastSkip,
      markedAt: appStackBackupSchedules.updatedAt,
      enabledAt: appStackBackupSchedules.enabledAt,
    })
    .from(appStackBackupSchedules)
    .innerJoin(
      appStacks,
      and(eq(appStacks.id, appStackBackupSchedules.stackId), eq(appStacks.organizationId, appStackBackupSchedules.organizationId)),
    )
    .leftJoin(organizations, eq(organizations.id, appStacks.organizationId))
    .where(and(eq(appStackBackupSchedules.enabled, true), isNull(appStacks.deletedAt)))
    .orderBy(asc(appStacks.id));
  if (live.length === 0) return [];
  // The newest backup of the night that ended, one per application. One that still runs says nothing yet.
  const newest = await db
    .selectDistinctOn([appStackBackups.stackId], {
      stackId: appStackBackups.stackId,
      status: appStackBackups.status,
      startedAt: appStackBackups.startedAt,
      finishedAt: appStackBackups.finishedAt,
    })
    .from(appStackBackups)
    .where(
      and(
        inArray(
          appStackBackups.stackId,
          live.map((row) => row.stackId),
        ),
        eq(appStackBackups.kind, "scheduled"),
        ne(appStackBackups.status, "running"),
      ),
    )
    .orderBy(asc(appStackBackups.stackId), desc(appStackBackups.startedAt));
  const failed = new Map(newest.filter((row) => row.status === "failed" || row.status === "partial").map((row) => [row.stackId, row]));
  const alerts: AppStackBackupAlertRow[] = [];
  for (const row of live) {
    const failure = failed.get(row.stackId);
    // A backup of an earlier life of the switch is not this one's night.
    const failedAt =
      failure !== undefined && (row.enabledAt === null || failure.startedAt.getTime() >= row.enabledAt.getTime())
        ? (failure.finishedAt ?? failure.startedAt)
        : undefined;
    const skipReason = row.lastSkip === "no_space" || row.lastSkip === "no_destination" ? row.lastSkip : undefined;
    const skippedAt = skipReason === undefined ? undefined : row.markedAt;
    if (failedAt === undefined && skippedAt === undefined) continue;
    const skipIsLater = skippedAt !== undefined && (failedAt === undefined || skippedAt.getTime() > failedAt.getTime());
    alerts.push({
      stackId: row.stackId,
      stackName: row.stackName,
      organizationName: row.organizationName,
      reason: skipIsLater ? skipReason! : failure?.status === "partial" ? "partial" : "failed",
      at: skipIsLater ? skippedAt : failedAt!,
    });
  }
  return alerts;
}

/** The idempotency key of an application's backup on a run day: the same night never queues it twice. */
export function appStackNightlyBackupKey(stackId: string, runDay: string): string {
  return `${APP_STACK_NIGHTLY_BACKUP_KEY_PREFIX}${stackId}:${runDay}`;
}

export interface AppStackNightlyTally {
  /** Backups the night queued. */
  readonly queued: number;
  /** Switched-on applications the night did not save, and why. */
  readonly skipped: number;
  readonly reasons: Partial<Record<AppStackBackupSkipReason, number>>;
}

/**
 * What the night of `runDay` did, read from the rows (never kept apart), so a phase that a restart cut in two still
 * counts all of it. An application switched off since has no skip left to count.
 */
export async function tallyAppStackNightlyRun(db: DatabaseExecutor, runDay: string): Promise<AppStackNightlyTally> {
  const [queued] = await db
    .select({ n: count() })
    .from(operations)
    .where(
      and(
        eq(operations.resourceType, APP_STACK_RESOURCE_TYPE),
        eq(operations.kind, "stack.backup"),
        like(operations.idempotencyKey, appStackNightlyBackupKey("%", runDay)),
      ),
    );
  const skips = await db
    .select({ reason: appStackBackupSchedules.lastSkip, n: count() })
    .from(appStackBackupSchedules)
    .where(and(eq(appStackBackupSchedules.enabled, true), eq(appStackBackupSchedules.lastRunOn, runDay), isNotNull(appStackBackupSchedules.lastSkip)))
    .groupBy(appStackBackupSchedules.lastSkip);
  const reasons: Partial<Record<AppStackBackupSkipReason, number>> = {};
  let skipped = 0;
  for (const row of skips) {
    if (row.reason === null) continue;
    reasons[row.reason] = row.n;
    skipped += row.n;
  }
  return { queued: queued?.n ?? 0, skipped, reasons };
}

/** Whether the record of the applications' night (`backups.app_nightly_run`) is already written for `runDay`. */
export async function hasAppStackNightlySummary(db: DatabaseExecutor, runDay: string): Promise<boolean> {
  const [row] = await db
    .select({ id: auditEvents.id })
    .from(auditEvents)
    .where(and(eq(auditEvents.action, "backups.app_nightly_run"), sql`${auditEvents.details} ->> 'date' = ${runDay}`))
    .limit(1);
  return row !== undefined;
}
