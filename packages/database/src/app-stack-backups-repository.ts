// Backups of applications (ADR-0038). A backup or a restore is one operation on the application's `stack:<id>` lock:
// it has no deployment row. Lock order: app_stacks row FOR UPDATE → app_stack_backups row → operations.
import {
  APP_STACK_BACKUP_ACTION_WINDOW_MS,
  APP_STACK_BACKUP_ACTIONS_PER_HOUR,
  APP_STACK_RESOURCE_TYPE,
  ApprovedStackPlanSchema,
  appStackCanCopyLive,
  appStackBackupEnqueueRefusal,
  appStackBackupEnqueueTarget,
  appStackBackupOperationSteps,
  appStackLockKey,
  appStackScheduledBackupSkip,
  canTransitionAppStack,
  type AppStackArchiveStatus,
  type AppStackBackupOperationKind,
  type AppStackBackupStatus,
  type BackupProblem,
  type BackupTargetKind,
  type ErrorCode,
} from "@hosting-panel/contracts";
import { verifyAppStackPlanHash } from "@hosting-panel/hosting-domain";
import { and, asc, desc, eq, exists, gt, inArray, isNotNull, isNull, ne, notExists, notInArray, or, sql } from "drizzle-orm";
import { appStackRecoverySource, lockAppStackRecoverySource } from "./app-stack-recovery-repository.js";
import { appStackHasOpenAddress, deleteRemovedAppStackDomains } from "./app-stack-domains-repository.js";
import { AppStackRepositoryError, getAppStackLockHolder, getAppStackRevision, newAppEntityId, type AppStackRow } from "./app-stacks-repository.js";
import { managedBackupTargets, resolveAppStackBackupTargets } from "./backup-targets-repository.js";
import type { DatabaseExecutor, HostingPanelDatabase } from "./client.js";
import { enqueueOperationTransactional, findAppStackHostInfo } from "./operations-repository.js";
import {
  appStackBackupCopies,
  appStackBackups,
  appStackComponents,
  appStacks,
  appStackVolumes,
  backupTargets,
  operations,
  users,
} from "./schema.js";

export type AppStackBackupRow = typeof appStackBackups.$inferSelect;
export type AppStackBackupCopyRow = typeof appStackBackupCopies.$inferSelect & { readonly targetKind: BackupTargetKind };
type OperationRow = typeof operations.$inferSelect;

export type AppStackBackupRepositoryErrorCode =
  | "NO_DATA" // the application has no data to save
  | "NO_DESTINATION" // the server has no usable backup destination
  | "BACKUP_NOT_FOUND"
  | "NOT_RESTORABLE" // no good copy, or none of its data belongs to the application any more
  | "PROTECTION_REQUIRED" // the backup predates the first-time setup and an address is open to everyone (#374)
  | "TOO_MANY"; // hourly limit; `retryAt` says when

export class AppStackBackupRepositoryError extends Error {
  constructor(
    readonly code: AppStackBackupRepositoryErrorCode,
    message: string,
    readonly retryAt: Date | null = null,
  ) {
    super(message);
    this.name = "AppStackBackupRepositoryError";
  }
}

interface StackScope {
  readonly organizationId: string;
  readonly stackId: string;
}

function codedError(message: string, code: ErrorCode): Error {
  return Object.assign(new Error(message), { code });
}

/** Priority 1 runs under the operation's own id, priority 2 under `<op>-t2` (the sites' rule). */
function copyJobId(operationId: string, priority: number): string {
  return priority === 1 ? operationId : `${operationId}-t2`;
}

export interface EnqueueAppStackBackupInput extends StackScope {
  /** A clean-up and a download have their own paths: enqueueAppStackDownloadTransactional is the download's. */
  readonly kind: Exclude<AppStackBackupOperationKind, "stack.prune" | "stack.download">;
  /** The backup a restore reads; null for a backup. */
  readonly sourceBackupId: string | null;
  readonly mayRecover?: (sourceStackId: string) => boolean;
  readonly requestedByUserId: string | null;
  readonly idempotencyKey: string;
  readonly requestHash: string;
  /** Customers are limited per hour; server administrators are not. */
  readonly limited: boolean;
  /**
   * `scheduled`: the backup is the nightly phase's (ADR-0038 K12). It saves only an application that is running or
   * stopped, and has no user, so no customer's hourly limit counts it. Only a backup can be scheduled.
   */
  readonly backupKind?: "scheduled";
  readonly scheduledTargetIds?: readonly string[];
  /**
   * Set for an application that opens its first-time setup in the browser (#51, ADR-0036 section 8.11). A restore of a
   * backup taken while no address of the application was open to everyone (or taken before the panel recorded it) is then
   * refused, PROTECTION_REQUIRED, while one is open now: the data come back without the setup, and the page would offer it
   * again to whoever arrives first. Every address behind a password lets it through. Read only by a restore.
   */
  readonly protectFirstAddress?: boolean | undefined;
}

export interface AppStackBackupWriteResult {
  readonly stack: AppStackRow;
  /** The row the operation writes: the backup, or the safety backup of a restore. */
  readonly backup: AppStackBackupRow;
  readonly operation: OperationRow;
  readonly idempotentReplay: boolean;
}

/**
 * When the hourly limit of an application frees a slot, or null while there is room. Counts the backups and restores
 * customers asked for; `excludeOperationId` is the request being judged.
 */
export async function appStackBackupRetryAt(
  db: DatabaseExecutor,
  stackId: string,
  now: Date,
  excludeOperationId: string,
): Promise<Date | null> {
  const limit = APP_STACK_BACKUP_ACTIONS_PER_HOUR;
  const rows = await db
    .select({ submittedAt: operations.submittedAt })
    .from(operations)
    .innerJoin(users, eq(users.id, operations.requestedByUserId))
    .where(
      and(
        eq(operations.resourceType, APP_STACK_RESOURCE_TYPE),
        eq(operations.resourceId, stackId),
        inArray(operations.kind, ["stack.backup", "stack.restore"]),
        isNull(users.platformRole),
        gt(operations.submittedAt, new Date(now.getTime() - APP_STACK_BACKUP_ACTION_WINDOW_MS)),
        ne(operations.id, excludeOperationId),
      ),
    )
    .orderBy(desc(operations.submittedAt))
    .limit(limit);
  return rows.length < limit ? null : new Date(rows[limit - 1]!.submittedAt.getTime() + APP_STACK_BACKUP_ACTION_WINDOW_MS);
}

/** Only running stacks with a complete verified opt-in can skip the stop. */
export async function appStackLiveCopyAvailable(
  db: DatabaseExecutor,
  stack: AppStackRow,
  present: readonly string[],
): Promise<boolean> {
  if (stack.status !== "running" || stack.appliedRevisionId === null || present.length === 0) return false;
  const revision = await getAppStackRevision(db, { stackId: stack.id, organizationId: stack.organizationId, revisionId: stack.appliedRevisionId });
  const parsed = ApprovedStackPlanSchema.safeParse(revision?.plan);
  return parsed.success && revision !== null && parsed.data.stackId === stack.id &&
    parsed.data.organizationId === stack.organizationId && parsed.data.revisionId === revision.id &&
    parsed.data.planHash === revision.planHash && verifyAppStackPlanHash(parsed.data) &&
    appStackCanCopyLive(parsed.data, present);
}

/**
 * Accepts a backup or a restore in one transaction: the operation, the backup row with one copy per destination, the
 * marker on the backup a restore reads, and the application's status (unchanged for live copies).
 * A restore always writes a safety backup of the data as they are (`pre_restore`) under the same operation.
 * Throws AppStackRepositoryError (NOT_FOUND, INVALID_TRANSITION), AppStackBackupRepositoryError, or a coded error
 * (RESOURCE_LOCKED, IDEMPOTENCY_CONFLICT).
 */
export async function enqueueAppStackBackupTransactional(
  db: HostingPanelDatabase,
  input: EnqueueAppStackBackupInput,
): Promise<AppStackBackupWriteResult> {
  return await db.transaction(async (tx) => {
    const [prior] = await tx
      .select()
      .from(operations)
      .where(and(eq(operations.organizationId, input.organizationId), eq(operations.idempotencyKey, input.idempotencyKey)));
    if (prior) {
      if (prior.kind !== input.kind || prior.resourceId !== input.stackId || prior.requestHash !== input.requestHash) {
        throw codedError(`Idempotency key '${input.idempotencyKey}' was already used for a different request`, "IDEMPOTENCY_CONFLICT");
      }
      const [stack] = await tx
        .select()
        .from(appStacks)
        .where(and(eq(appStacks.id, input.stackId), eq(appStacks.organizationId, input.organizationId)));
      const [backup] = await tx.select().from(appStackBackups).where(eq(appStackBackups.operationId, prior.id));
      if (!stack) throw new AppStackRepositoryError("NOT_FOUND", "Application not found.");
      if (!backup) throw new AppStackBackupRepositoryError("BACKUP_NOT_FOUND", "Backup not found.");
      return { stack, backup, operation: prior, idempotentReplay: true };
    }

    const [stack] = await tx
      .select()
      .from(appStacks)
      .where(and(eq(appStacks.id, input.stackId), eq(appStacks.organizationId, input.organizationId), isNull(appStacks.deletedAt)))
      .for("update");
    if (!stack) throw new AppStackRepositoryError("NOT_FOUND", "Application not found.");
    const lockKey = appStackLockKey(stack.id);
    const active = await getAppStackLockHolder(tx, stack.id);
    // The decision the detail's allowedActions reads too (ADR-0035 §2.10), so the page never offers what this refuses.
    const refused = appStackBackupEnqueueRefusal(stack.status, active !== null);
    if (refused === "locked") {
      throw codedError(`Resource lock '${lockKey}' is currently held by active operation '${active?.id}'`, "RESOURCE_LOCKED");
    }
    const target = appStackBackupEnqueueTarget(stack.status);
    // The night saves a running or a stopped application only: a degraded or a failed one is left for a person to look at.
    const refusedByNight = input.backupKind === "scheduled" && appStackScheduledBackupSkip(stack.status) !== null;
    if (refused === "status" || target === null || refusedByNight) {
      throw new AppStackRepositoryError(
        "INVALID_TRANSITION",
        `This action is not available while the application is ${stack.status}.`,
        stack.status,
      );
    }

    const present = (
      await tx
        .select({ key: appStackVolumes.volumeKey })
        .from(appStackVolumes)
        .where(and(eq(appStackVolumes.stackId, stack.id), eq(appStackVolumes.status, "present")))
        .orderBy(asc(appStackVolumes.volumeKey))
    ).map((row) => row.key);
    if (present.length === 0) throw new AppStackBackupRepositoryError("NO_DATA", "The application has no data to save.");

    let source: AppStackBackupRow | null = null;
    if (input.kind === "stack.restore") {
      let sourceId = stack.id;
      const recovery = await appStackRecoverySource(tx, stack);
      if (recovery && recovery.backup.id === input.sourceBackupId && input.mayRecover?.(recovery.backup.stackId)) {
        sourceId = recovery.backup.stackId;
        if (!(await lockAppStackRecoverySource(tx, sourceId)) || (await getAppStackLockHolder(tx, sourceId))) {
          throw codedError("The source application is busy.", "RESOURCE_LOCKED");
        }
        if ((await appStackRecoverySource(tx, stack))?.backup.id !== input.sourceBackupId) {
          throw new AppStackBackupRepositoryError("BACKUP_NOT_FOUND", "Backup not found.");
        }
      }
      const [row] = await tx
        .select()
        .from(appStackBackups)
        .where(
          and(
            eq(appStackBackups.id, input.sourceBackupId ?? ""),
            eq(appStackBackups.stackId, sourceId),
            eq(appStackBackups.organizationId, stack.organizationId),
          ),
        )
        .for("update");
      if (!row) throw new AppStackBackupRepositoryError("BACKUP_NOT_FOUND", "Backup not found.");
      const [good] = await tx
        .select({ id: appStackBackupCopies.id })
        .from(appStackBackupCopies)
        .where(and(eq(appStackBackupCopies.backupId, row.id), isNull(appStackBackupCopies.archiveKeyVersion), eq(appStackBackupCopies.status, "succeeded")))
        .limit(1);
      const usable = (row.status === "succeeded" || row.status === "partial") && good !== undefined;
      if (!usable || !row.volumeKeys.some((key) => present.includes(key))) {
        throw new AppStackBackupRepositoryError("NOT_RESTORABLE", "This backup cannot be restored.");
      }
      // A backup taken before the first-time setup holds no account, and the address that serves the setup must not be open
      // when it comes back. The rows are read under the stack lock the address changes take too.
      if (input.protectFirstAddress === true && row.hadOpenAddress !== true && (await appStackHasOpenAddress(tx, stack.id))) {
        throw new AppStackBackupRepositoryError(
          "PROTECTION_REQUIRED",
          "This backup was made before the application was set up: put a password on every web address of the application, then restore it.",
        );
      }
      source = row;
    }

    const selected = (await resolveAppStackBackupTargets(tx, stack.id))
      .filter((target) => !input.scheduledTargetIds || input.scheduledTargetIds.includes(target.targetId));
    const targets = source ? await managedBackupTargets(tx, selected) : selected;
    if (targets.length === 0) {
      throw new AppStackBackupRepositoryError("NO_DESTINATION", "No backup destination can be used for this application.");
    }

    // A backup, by hand or a safety one, copies incomplete data while a restore that failed has left them so: writing
    // it back leaves them so again (ADR-0038 K5).
    const incompleteData = (await getAppStackIncompleteDataMark(tx, stack.id)) !== null;

    // Read under the stack lock, for every backup (by hand, nightly or the safety one of a restore): a restore reads it later.
    const hadOpenAddress = await appStackHasOpenAddress(tx, stack.id);

    const backupId = newAppEntityId("sbak");
    const hostInfo = await findAppStackHostInfo(tx, stack.id);
    const { operation } = await enqueueOperationTransactional(tx as unknown as HostingPanelDatabase, {
      organizationId: stack.organizationId,
      kind: input.kind,
      resourceType: APP_STACK_RESOURCE_TYPE,
      resourceId: stack.id,
      requestedByUserId: input.requestedByUserId ?? undefined,
      ...(hostInfo ? { targetHostId: hostInfo.hostId } : {}),
      idempotencyKey: input.idempotencyKey,
      requestHash: input.requestHash,
      lockKey,
      outboxPayload: { stackId: stack.id, backupId, sourceBackupId: source?.id ?? null },
      steps: appStackBackupOperationSteps(input.kind),
    });
    if (input.limited) {
      const retryAt = await appStackBackupRetryAt(tx, stack.id, operation.submittedAt, operation.id);
      if (retryAt) {
        throw new AppStackBackupRepositoryError("TOO_MANY", "Too many backup actions on this application.", retryAt);
      }
    }

    // A restore always needs a stopped safety copy.
    const live = input.kind === "stack.backup" && await appStackLiveCopyAvailable(tx, stack, present);
    const now = new Date();
    const [backup] = await tx
      .insert(appStackBackups)
      .values({
        id: backupId,
        stackId: stack.id,
        organizationId: stack.organizationId,
        kind: source ? "pre_restore" : (input.backupKind ?? "manual"),
        status: "running",
        operationId: operation.id,
        revisionId: stack.appliedRevisionId,
        volumeKeys: present,
        resumeAfter: !live && stack.status !== "stopped",
        incompleteData,
        hadOpenAddress,
        startedAt: now,
      })
      .returning();
    await tx.insert(appStackBackupCopies).values(
      targets.map((t) => ({
        id: newAppEntityId("sbkc"),
        backupId,
        targetId: t.targetId,
        priority: t.priority,
        required: t.required,
        jobId: copyJobId(operation.id, t.priority),
        status: "running" as const,
        startedAt: now,
      })),
    );
    if (source) {
      await tx
        .update(appStackBackups)
        .set({ restoreOperationId: operation.id, restoreStatus: "running", restoreProblem: null, restoredAt: null })
        .where(eq(appStackBackups.id, source.id));
    }
    if (live) return { stack, backup: backup!, operation, idempotentReplay: false };
    const [updated] = await tx.update(appStacks).set({ status: target, updatedAt: now }).where(eq(appStacks.id, stack.id)).returning();
    return { stack: updated!, backup: backup!, operation, idempotentReplay: false };
  });
}

/**
 * The outcome of the stop step of a backup or a restore: `stopped` (every part reads stopped, nothing is published),
 * or `degraded` when the stop failed for certain. Null when the application is gone.
 */
export async function settleAppStackBackupStopTransactional(
  db: DatabaseExecutor,
  input: StackScope & { readonly to: "stopped" | "degraded"; readonly routesWithdrawn: boolean },
): Promise<AppStackRow | null> {
  const [stack] = await db
    .select()
    .from(appStacks)
    .where(and(eq(appStacks.id, input.stackId), eq(appStacks.organizationId, input.organizationId), isNull(appStacks.deletedAt)))
    .for("update");
  if (!stack) return null;
  if (stack.status !== input.to && !canTransitionAppStack(stack.status, input.to)) {
    throw new AppStackRepositoryError("INVALID_TRANSITION", `The application cannot move from ${stack.status} to ${input.to}.`, stack.status);
  }
  const now = new Date();
  if (input.to === "stopped") {
    await db
      .update(appStackComponents)
      // A stop on purpose is no trouble, and the start that follows is not counted from the trouble before it (issue #361).
      .set({ health: "stopped", healthObservedAt: now, updatedAt: now, unhealthySince: null })
      .where(eq(appStackComponents.stackId, stack.id));
  }
  // No route file holds a name being removed any more (issue #112).
  if (input.routesWithdrawn) await deleteRemovedAppStackDomains(db, stack.id);
  const [updated] = await db
    .update(appStacks)
    // Withdrawn routes take the fingerprint of their addresses with them: nothing published, nothing pending (ADR-0037).
    .set({ status: input.to, updatedAt: now, ...(input.routesWithdrawn ? { appliedRoutesHash: null, appliedAddressesHash: null } : {}) })
    .where(eq(appStacks.id, stack.id))
    .returning();
  return updated!;
}

export async function getAppStackBackup(
  db: DatabaseExecutor,
  input: StackScope & { readonly backupId: string },
): Promise<AppStackBackupRow | null> {
  const [row] = await db
    .select()
    .from(appStackBackups)
    .where(
      and(
        eq(appStackBackups.id, input.backupId),
        eq(appStackBackups.stackId, input.stackId),
        eq(appStackBackups.organizationId, input.organizationId),
      ),
    );
  return row ?? null;
}

/** The backup an operation writes (the worker's recovery starts from the operation). */
export async function getAppStackBackupByOperation(db: DatabaseExecutor, operationId: string): Promise<AppStackBackupRow | null> {
  const [row] = await db.select().from(appStackBackups).where(eq(appStackBackups.operationId, operationId));
  return row ?? null;
}

/** The backup whose archive an operation prepares (the download operation's own row; null once another archive took its place). */
export async function getAppStackBackupByArchiveOperation(db: DatabaseExecutor, operationId: string): Promise<AppStackBackupRow | null> {
  const [row] = await db.select().from(appStackBackups).where(eq(appStackBackups.archiveOperationId, operationId));
  return row ?? null;
}

/** Newest first. */
export async function listAppStackBackups(
  db: DatabaseExecutor,
  input: StackScope & { readonly limit?: number },
): Promise<AppStackBackupRow[]> {
  return await db
    .select()
    .from(appStackBackups)
    .where(and(eq(appStackBackups.stackId, input.stackId), eq(appStackBackups.organizationId, input.organizationId)))
    .orderBy(desc(appStackBackups.startedAt), desc(appStackBackups.id))
    .limit(input.limit ?? 100);
}

/** Copies by backup, each list by priority. */
export async function listAppStackBackupCopies(
  db: DatabaseExecutor,
  backupIds: readonly string[],
  globalOnly = false,
): Promise<Map<string, AppStackBackupCopyRow[]>> {
  const byBackup = new Map<string, AppStackBackupCopyRow[]>();
  if (backupIds.length === 0) return byBackup;
  const rows = await db
    .select({ copy: appStackBackupCopies, targetKind: backupTargets.kind })
    .from(appStackBackupCopies)
    .innerJoin(backupTargets, eq(backupTargets.id, appStackBackupCopies.targetId))
    .where(and(inArray(appStackBackupCopies.backupId, [...backupIds]), globalOnly ? isNull(backupTargets.organizationId) : undefined))
    .orderBy(asc(appStackBackupCopies.backupId), asc(appStackBackupCopies.priority));
  for (const row of rows) {
    const list = byBackup.get(row.copy.backupId) ?? [];
    list.push({ ...row.copy, targetKind: row.targetKind });
    byBackup.set(row.copy.backupId, list);
  }
  return byBackup;
}

/**
 * Persists the tenant backup key version and organization ID on an application backup copy BEFORE starting the
 * executor job (`stackStart`), so recovery, restores, downloads, and retention always know which key encrypted it.
 */
export async function setAppStackBackupCopyKeyMetadata(
  db: DatabaseExecutor,
  copyId: string,
  input: { readonly keyVersion: number; readonly organizationId: string },
): Promise<void> {
  if (!Number.isInteger(input.keyVersion) || input.keyVersion < 1) {
    throw codedError("backupKeyVersion must be a positive integer", "VALIDATION_ERROR");
  }
  if (!input.organizationId.trim()) {
    throw codedError("backupKeyOrganizationId must be non-empty", "VALIDATION_ERROR");
  }
  await db
    .update(appStackBackupCopies)
    .set({
      backupKeyVersion: input.keyVersion,
      backupKeyOrganizationId: input.organizationId,
    })
    .where(eq(appStackBackupCopies.id, copyId));
}

export interface AppStackBackupCopySettlement {
  readonly status: "succeeded" | "failed";
  readonly snapshotId?: string | null;
  readonly sizeBytes?: number | null;
  readonly problem?: BackupProblem | null;
}

/** Ends a copy that is still running; false when it already ended (a late answer changes nothing). */
export async function settleAppStackBackupCopy(db: DatabaseExecutor, copyId: string, r: AppStackBackupCopySettlement): Promise<boolean> {
  const good = r.status === "succeeded";
  const updated = await db
    .update(appStackBackupCopies)
    .set({
      status: r.status,
      snapshotId: good ? (r.snapshotId ?? null) : null,
      sizeBytes: good ? (r.sizeBytes ?? null) : null,
      problem: good ? null : (r.problem ?? "other"),
      finishedAt: new Date(),
    })
    .where(and(eq(appStackBackupCopies.id, copyId), eq(appStackBackupCopies.status, "running")))
    .returning({ id: appStackBackupCopies.id });
  return updated.length > 0;
}

/** Fails every copy of a backup that is still running (the copy was never sent, or its outcome is lost). */
export async function failRunningAppStackBackupCopies(db: DatabaseExecutor, backupId: string, problem: BackupProblem): Promise<number> {
  const updated = await db
    .update(appStackBackupCopies)
    .set({ status: "failed", snapshotId: null, sizeBytes: null, problem, finishedAt: new Date() })
    .where(and(eq(appStackBackupCopies.backupId, backupId), eq(appStackBackupCopies.status, "running"),
      sql`NOT EXISTS (SELECT 1 FROM backup_transfers WHERE copy_id=${appStackBackupCopies.id} AND snapshot_id IS NOT NULL)`))
    .returning({ id: appStackBackupCopies.id });
  return updated.length;
}

/**
 * Sets the backup's status from its copies (the sites' rule): good when every required copy is good, `partial` when
 * only some copy is, `failed` when none. A backup that already ended is left as it is. Returns the status now stored.
 */
export async function settleAppStackBackupAggregate(db: DatabaseExecutor, backupId: string): Promise<AppStackBackupStatus | null> {
  await db.execute(sql`WITH agg AS (
      SELECT CASE
          WHEN bool_or(c.status = 'running') THEN 'running'
          WHEN bool_or(c.status = 'succeeded') AND bool_and(c.status = 'succeeded' OR NOT c.required) THEN 'succeeded'
          WHEN bool_or(c.status = 'succeeded') THEN 'partial'
          ELSE 'failed' END AS status,
        (array_agg(c.size_bytes ORDER BY c.priority) FILTER (WHERE c.status = 'succeeded'))[1] AS size_bytes,
        (array_agg(c.problem ORDER BY c.priority)
          FILTER (WHERE c.required AND c.status <> 'succeeded' AND c.problem IS NOT NULL))[1] AS problem
      FROM app_stack_backup_copies c WHERE c.backup_id = ${backupId} HAVING COUNT(*) > 0)
    UPDATE app_stack_backups b SET status = agg.status, size_bytes = agg.size_bytes,
      problem = CASE WHEN agg.status IN ('partial', 'failed') THEN agg.problem END,
      finished_at = CASE WHEN agg.status = 'running' THEN NULL ELSE NOW() END
    FROM agg WHERE b.id = ${backupId} AND b.status = 'running'`);
  const [row] = await db.select({ status: appStackBackups.status }).from(appStackBackups).where(eq(appStackBackups.id, backupId));
  return row?.status ?? null;
}

/**
 * Ends the restore an operation started on the backup it reads; false when it already ended. Its safety backup says
 * whether it left the data half written: a failed one when it may have written, or left them as half written as they
 * already were; a successful one when the backup it wrote back was itself a copy of half written data.
 */
export async function settleAppStackRestore(
  db: DatabaseExecutor,
  input: {
    readonly operationId: string;
    readonly status: "succeeded" | "failed";
    readonly problem: string | null;
    /** The job that writes the data back was accepted. Absent = not known: it may have been once the safety backup was good. */
    readonly mayHaveWritten?: boolean;
  },
): Promise<boolean> {
  const updated = await db
    .update(appStackBackups)
    .set({ restoreStatus: input.status, restoreProblem: input.status === "succeeded" ? null : input.problem, restoredAt: new Date() })
    .where(and(eq(appStackBackups.restoreOperationId, input.operationId), eq(appStackBackups.restoreStatus, "running")))
    .returning({ id: appStackBackups.id, incompleteData: appStackBackups.incompleteData });
  const [source] = updated;
  if (source === undefined) return false;
  const wrote =
    input.mayHaveWritten === undefined
      ? sql`${appStackBackups.status} IN ('succeeded', 'partial')`
      : input.mayHaveWritten
        ? sql`TRUE`
        : sql`FALSE`;
  await db
    .update(appStackBackups)
    .set({ leftIncomplete: input.status === "succeeded" ? source.incompleteData : sql`(${wrote} OR ${appStackBackups.incompleteData})` })
    .where(and(eq(appStackBackups.operationId, input.operationId), eq(appStackBackups.kind, "pre_restore")));
  return true;
}

/**
 * The safety backup of the restore that left an application's data half written, while they still are (ADR-0038 K5):
 * that restore is the newest operation of the application that decides, and its safety backup says it left them so.
 * A restore decides unless it was cancelled (it never ran), also when it failed: its safety backup says whether it left
 * them so. Any other action, a start above all, decides once it succeeded: it took the data as they are. One under way
 * or one that failed (a start the executor refuses) leaves them as they were; backups, clean-ups and the runs of tasks
 * (ADR-0042: a run neither starts nor stops anything) and downloads (#61: they read a copy) never decide. Null while the data are whole. The one test of "the
 * data are half written now": the mark on a new safety backup, the retention rule and the page all ask it.
 */
export async function getAppStackIncompleteDataMark(db: DatabaseExecutor, stackId: string): Promise<AppStackBackupRow | null> {
  const [last] = await db
    .select({ id: operations.id, kind: operations.kind })
    .from(operations)
    .where(
      and(
        eq(operations.lockKey, appStackLockKey(stackId)),
        // A download only reads a copy in the repository: it never touches the data.
        notInArray(operations.kind, ["stack.backup", "stack.prune", "stack.task", "stack.download"]),
        or(and(eq(operations.kind, "stack.restore"), ne(operations.status, "cancelled")), eq(operations.status, "succeeded")),
      ),
    )
    .orderBy(desc(operations.submittedAt), desc(operations.id))
    .limit(1);
  if (last?.kind !== "stack.restore") return null;
  const [safety] = await db
    .select()
    .from(appStackBackups)
    .where(and(eq(appStackBackups.operationId, last.id), eq(appStackBackups.kind, "pre_restore"), eq(appStackBackups.leftIncomplete, true)));
  return safety ?? null;
}

/** The backup a restore operation reads. */
export async function getAppStackRestoreSource(db: DatabaseExecutor, operationId: string): Promise<AppStackBackupRow | null> {
  const [row] = await db.select().from(appStackBackups).where(eq(appStackBackups.restoreOperationId, operationId));
  return row ?? null;
}

// --- the server administrator's download of one backup (#61, ADR-0038 K13) ----------------------------------------------

export interface EnqueueAppStackDownloadInput {
  readonly stackId: string;
  readonly backupId: string;
  /** The destination whose copy the archive is made from. */
  readonly targetId: string;
  readonly requestedByUserId: string | null;
  readonly idempotencyKey: string;
  readonly requestHash: string;
}

export interface AppStackDownloadWriteResult {
  readonly stack: AppStackRow;
  readonly backup: AppStackBackupRow;
  readonly operation: OperationRow;
  readonly idempotentReplay: boolean;
}

/**
 * Accepts the preparation of one backup's archive: the operation on the application's lock and the mark on the backup,
 * in one transaction. The archive is read from a copy in the repository, so the application is neither stopped nor
 * looked at: its status does not change and does not matter, only a held lock refuses (RESOURCE_LOCKED). The
 * organization is the application's own. A backup that is not the application's, did not succeed, or has no good copy at
 * `targetId` is one answer, BACKUP_NOT_FOUND. Lock order: app_stacks row, then the backup row, then operations.
 */
export async function enqueueAppStackDownloadTransactional(
  db: HostingPanelDatabase,
  input: EnqueueAppStackDownloadInput,
): Promise<AppStackDownloadWriteResult> {
  return await db.transaction(async (tx) => {
    const [stack] = await tx
      .select()
      .from(appStacks)
      .where(and(eq(appStacks.id, input.stackId), isNull(appStacks.deletedAt)))
      .for("update");
    if (!stack) throw new AppStackRepositoryError("NOT_FOUND", "Application not found.");

    const [prior] = await tx
      .select()
      .from(operations)
      .where(and(eq(operations.organizationId, stack.organizationId), eq(operations.idempotencyKey, input.idempotencyKey)));
    if (prior) {
      if (prior.kind !== "stack.download" || prior.resourceId !== stack.id || prior.requestHash !== input.requestHash) {
        throw codedError(`Idempotency key '${input.idempotencyKey}' was already used for a different request`, "IDEMPOTENCY_CONFLICT");
      }
      const [backup] = await tx
        .select()
        .from(appStackBackups)
        .where(and(eq(appStackBackups.id, input.backupId), eq(appStackBackups.stackId, stack.id)));
      if (!backup) throw new AppStackBackupRepositoryError("BACKUP_NOT_FOUND", "Backup not found.");
      return { stack, backup, operation: prior, idempotentReplay: true };
    }

    const lockKey = appStackLockKey(stack.id);
    const active = await getAppStackLockHolder(tx, stack.id);
    if (active !== null) {
      throw codedError(`Resource lock '${lockKey}' is currently held by active operation '${active.id}'`, "RESOURCE_LOCKED");
    }

    const [backup] = await tx
      .select()
      .from(appStackBackups)
      .where(
        and(
          eq(appStackBackups.id, input.backupId),
          eq(appStackBackups.stackId, stack.id),
          eq(appStackBackups.organizationId, stack.organizationId),
        ),
      )
      .for("update");
    const [copy] = backup
      ? await tx
          .select({ id: appStackBackupCopies.id })
          .from(appStackBackupCopies)
          .where(
            and(
              eq(appStackBackupCopies.backupId, backup.id),
              eq(appStackBackupCopies.targetId, input.targetId),
              isNull(appStackBackupCopies.archiveKeyVersion), eq(appStackBackupCopies.status, "succeeded"),
              isNotNull(appStackBackupCopies.snapshotId),
            ),
          )
          .limit(1)
      : [];
    if (!backup || copy === undefined || (backup.status !== "succeeded" && backup.status !== "partial")) {
      throw new AppStackBackupRepositoryError("BACKUP_NOT_FOUND", "Backup not found.");
    }

    const hostInfo = await findAppStackHostInfo(tx, stack.id);
    const { operation } = await enqueueOperationTransactional(tx as unknown as HostingPanelDatabase, {
      organizationId: stack.organizationId,
      kind: "stack.download",
      resourceType: APP_STACK_RESOURCE_TYPE,
      resourceId: stack.id,
      requestedByUserId: input.requestedByUserId ?? undefined,
      ...(hostInfo ? { targetHostId: hostInfo.hostId } : {}),
      idempotencyKey: input.idempotencyKey,
      requestHash: input.requestHash,
      lockKey,
      outboxPayload: { stackId: stack.id, backupId: backup.id, sourceBackupId: null },
      steps: appStackBackupOperationSteps("stack.download"),
    });
    await markAppStackArchivePreparing(tx, { stackId: stack.id, backupId: backup.id, operationId: operation.id, targetId: input.targetId });
    return {
      stack,
      backup: { ...backup, archiveOperationId: operation.id, archiveStatus: "preparing", archiveProblem: null, archiveReadyUntil: null, archiveTargetId: input.targetId },
      operation,
      idempotentReplay: false,
    };
  });
}

/**
 * Marks `backupId` as preparing its archive and drops the mark of every other backup of the application: the executor
 * keeps one archive per application and removes the previous one when a new one starts.
 */
export async function markAppStackArchivePreparing(
  db: DatabaseExecutor,
  input: { readonly stackId: string; readonly backupId: string; readonly operationId: string; readonly targetId: string },
): Promise<void> {
  await db
    .update(appStackBackups)
    .set({ archiveOperationId: null, archiveStatus: null, archiveProblem: null, archiveReadyUntil: null, archiveTargetId: null })
    .where(and(eq(appStackBackups.stackId, input.stackId), ne(appStackBackups.id, input.backupId), isNotNull(appStackBackups.archiveOperationId)));
  await db
    .update(appStackBackups)
    .set({
      archiveOperationId: input.operationId,
      archiveStatus: "preparing",
      archiveProblem: null,
      archiveReadyUntil: null,
      archiveTargetId: input.targetId,
    })
    .where(eq(appStackBackups.id, input.backupId));
}

/** Ends the archive an operation was preparing; false when it was not preparing (a late answer changes nothing). */
export async function settleAppStackArchive(
  db: DatabaseExecutor,
  operationId: string,
  r: { readonly status: Exclude<AppStackArchiveStatus, "preparing">; readonly readyUntil: Date | null; readonly problem: BackupProblem | null },
): Promise<boolean> {
  const updated = await db
    .update(appStackBackups)
    .set({ archiveStatus: r.status, archiveReadyUntil: r.status === "ready" ? r.readyUntil : null, archiveProblem: r.status === "ready" ? null : r.problem })
    .where(and(eq(appStackBackups.archiveOperationId, operationId), eq(appStackBackups.archiveStatus, "preparing")))
    .returning({ id: appStackBackups.id });
  return updated.length > 0;
}

/** Forgets the archive of a backup when it is still the one `operationId` made (the file is gone or has expired). */
export async function clearAppStackArchive(db: DatabaseExecutor, backupId: string, operationId: string): Promise<void> {
  await db
    .update(appStackBackups)
    .set({ archiveStatus: null, archiveReadyUntil: null, archiveProblem: null })
    .where(and(eq(appStackBackups.id, backupId), eq(appStackBackups.archiveOperationId, operationId)));
}

/**
 * Drops the archive mark of a backup whose archive the executor was told to discard (its copy is gone): the five
 * columns, as the next archive of the application clears the ones it replaces. Only while `operationId` is still the mark.
 */
export async function releaseAppStackArchive(db: DatabaseExecutor, backupId: string, operationId: string): Promise<void> {
  await db
    .update(appStackBackups)
    .set({ archiveOperationId: null, archiveStatus: null, archiveProblem: null, archiveReadyUntil: null, archiveTargetId: null })
    .where(and(eq(appStackBackups.id, backupId), eq(appStackBackups.archiveOperationId, operationId)));
}

export interface AppStackDownloadableBackup {
  readonly backup: AppStackBackupRow;
  /** The good copies, by priority, with the name the administrator gave the destination. */
  readonly destinations: readonly { readonly targetId: string; readonly name: string; readonly kind: BackupTargetKind; readonly priority: number }[];
}

/**
 * The backups of an application that can be downloaded, newest first: they ended good and one copy at least is good
 * and names its snapshot. The deleted application's are not asked for here (its page is gone).
 */
export async function listAppStackDownloadableBackups(
  db: DatabaseExecutor,
  input: StackScope & { readonly limit?: number },
): Promise<AppStackDownloadableBackup[]> {
  const good = and(
    isNull(backupTargets.organizationId),
    eq(appStackBackupCopies.backupId, appStackBackups.id),
    isNull(appStackBackupCopies.archiveKeyVersion), eq(appStackBackupCopies.status, "succeeded"),
    isNotNull(appStackBackupCopies.snapshotId),
  );
  const backups = await db
    .select()
    .from(appStackBackups)
    .where(
      and(
        eq(appStackBackups.stackId, input.stackId),
        eq(appStackBackups.organizationId, input.organizationId),
        inArray(appStackBackups.status, ["succeeded", "partial"]),
        exists(db.select({ one: sql`1` }).from(appStackBackupCopies).innerJoin(backupTargets, eq(backupTargets.id, appStackBackupCopies.targetId)).where(good)),
      ),
    )
    .orderBy(desc(appStackBackups.startedAt), desc(appStackBackups.id))
    .limit(input.limit ?? 100);
  if (backups.length === 0) return [];
  const copies = await db
    .select({
      backupId: appStackBackupCopies.backupId,
      targetId: appStackBackupCopies.targetId,
      priority: appStackBackupCopies.priority,
      name: backupTargets.name,
      kind: backupTargets.kind,
    })
    .from(appStackBackupCopies)
    .innerJoin(backupTargets, eq(backupTargets.id, appStackBackupCopies.targetId))
    .where(
      and(
        isNull(backupTargets.organizationId),
        inArray(
          appStackBackupCopies.backupId,
          backups.map((b) => b.id),
        ),
        isNull(appStackBackupCopies.archiveKeyVersion), eq(appStackBackupCopies.status, "succeeded"),
        isNotNull(appStackBackupCopies.snapshotId),
      ),
    )
    .orderBy(asc(appStackBackupCopies.backupId), asc(appStackBackupCopies.priority));
  return backups.map((backup) => ({
    backup,
    destinations: copies.filter((c) => c.backupId === backup.id).map(({ targetId, name, kind, priority }) => ({ targetId, name, kind, priority })),
  }));
}

// --- retention --------------------------------------------------------------------------------------------------------

export interface AppStackBackupRetentionScope {
  readonly stackId: string;
  readonly organizationId: string;
  /** False once the application is deleted: its backups then expire by age alone. */
  readonly live: boolean;
}

/** Every application that has backup rows, deleted ones included. */
export async function listAppStackBackupRetentionScopes(db: DatabaseExecutor): Promise<AppStackBackupRetentionScope[]> {
  const live = exists(
    db
      .select({ one: sql`1` })
      .from(appStacks)
      .where(and(eq(appStacks.id, appStackBackups.stackId), isNull(appStacks.deletedAt))),
  );
  return await db
    .selectDistinct({
      stackId: appStackBackups.stackId,
      organizationId: appStackBackups.organizationId,
      live: sql<boolean>`${live}`,
    })
    .from(appStackBackups)
    .orderBy(asc(appStackBackups.stackId));
}

/** Every backup row of an application, newest first, whoever owns it (the retention sweep runs for the platform). */
export async function listAppStackBackupsForRetention(db: DatabaseExecutor, stackId: string): Promise<AppStackBackupRow[]> {
  return await db
    .select()
    .from(appStackBackups)
    .where(eq(appStackBackups.stackId, stackId))
    .orderBy(desc(appStackBackups.startedAt), desc(appStackBackups.id));
}

/**
 * The deleted applications that still have a backup with an archive mark, the latest deleted first (#357). A delete the
 * recovery or an unlock settled released none, and the mark is what says the executor may still hold a file.
 */
export async function listDeletedAppStacksWithArchive(db: DatabaseExecutor, limit: number): Promise<string[]> {
  const rows = await db
    .selectDistinct({ stackId: appStackBackups.stackId, deletedAt: appStacks.deletedAt })
    .from(appStackBackups)
    .innerJoin(appStacks, eq(appStacks.id, appStackBackups.stackId))
    .where(and(isNotNull(appStacks.deletedAt), isNotNull(appStackBackups.archiveOperationId), isNotNull(appStackBackups.archiveStatus)))
    .orderBy(desc(appStacks.deletedAt), asc(appStackBackups.stackId))
    .limit(limit);
  return rows.map((r) => r.stackId);
}

export async function deleteAppStackBackupCopies(db: DatabaseExecutor, copyIds: readonly string[]): Promise<void> {
  if (copyIds.length === 0) return;
  await db.delete(appStackBackupCopies).where(inArray(appStackBackupCopies.id, [...copyIds]));
}

/** Deletes the given backups that ended and have no copy left; returns how many went. */
export async function deleteAppStackBackupsWithoutCopies(db: DatabaseExecutor, backupIds: readonly string[]): Promise<number> {
  if (backupIds.length === 0) return 0;
  const deleted = await db
    .delete(appStackBackups)
    .where(
      and(
        inArray(appStackBackups.id, [...backupIds]),
        ne(appStackBackups.status, "running"),
        notExists(
          db
            .select({ one: sql`1` })
            .from(appStackBackupCopies)
            .where(eq(appStackBackupCopies.backupId, appStackBackups.id)),
        ),
      ),
    )
    .returning({ id: appStackBackups.id });
  return deleted.length;
}
