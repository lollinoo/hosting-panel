import {
  APP_STACK_RESOURCE_TYPE,
  DEFAULT_BACKUP_RETENTION_DAYS,
  PLATFORM_OPS_ORG_ID,
  appStackBackupOperationSteps,
  appStackLockKey,
  type AppStackBackupKind,
  type BackupKind,
} from "@hosting-panel/contracts";
import {
  and,
  desc,
  backupTargets,
  inArray,
  enqueueOperationTransactional,
  eq,
  findAppStackHostInfo,
  getAppStackIncompleteDataMark,
  getPolicy,
  isNotNull,
  listAppStackBackupCopies,
  listAppStackBackupRetentionScopes,
  listAppStackBackupsForRetention,
  lockAppStackRecoverySource,
  operations,
  purgeExpiredAppStackSecrets,
  type AppStackBackupCopyRow,
  type AppStackBackupRow,
  type DatabaseExecutor,
  type HostingPanelDatabase,
} from "@hosting-panel/database";
import { selectExpired, type RetentionRow } from "../backups/backup-retention.js";
import { APP_STACK_STEP_LEASE_MS } from "./app-stack-runtime-policy.js";

// Which backups of an application go, and the nightly request that removes them (ADR-0038 K7). The rule is the one
// sites have: nothing here decides a number of its own.

/**
 * The slots each kind of backup of an application takes in the sites' rule. Exhaustive: a new kind does not compile until
 * someone says which slots it takes. The manual ones keep their own; the safety backups take the slots of the backups
 * sites make before an update; the nightly ones take none and age out with the retention period (ADR-0038 K12).
 */
const RETENTION_KIND: Readonly<Record<AppStackBackupKind, BackupKind>> = {
  manual: "manual",
  pre_restore: "pre_update",
  scheduled: "nightly",
};

const newestFirst = (a: AppStackBackupRow, b: AppStackBackupRow): number =>
  b.startedAt.getTime() - a.startedAt.getTime() || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0);

/**
 * While the application's data are half written (`dataIncomplete`: getAppStackIncompleteDataMark found the restore that
 * left them so, and nothing else succeeded on the application since), the newest good safety backup of whole data: the
 * one the page tells the customer to restore. Null otherwise (ADR-0038 K5).
 */
export function appStackBackupToGoBackTo(backups: readonly AppStackBackupRow[], dataIncomplete: boolean): AppStackBackupRow | null {
  if (!dataIncomplete) return null;
  const safety = backups.filter((b) => b.kind === "pre_restore").sort(newestFirst);
  return safety.find((b) => !b.incompleteData && (b.status === "succeeded" || b.status === "partial")) ?? null;
}

/**
 * The backups of one application that the retention rule lets go. While the data of a live application are half
 * written (`dataIncomplete`), the safety backup to go back to stays whatever the count of newer ones (ADR-0038 K7).
 */
export function expiredAppStackBackups(
  backups: readonly AppStackBackupRow[],
  copies: ReadonlyMap<string, readonly AppStackBackupCopyRow[]>,
  now: Date,
  retentionDays: number,
  live: boolean,
  dataIncomplete: boolean,
): string[] {
  const rows: RetentionRow[] = backups.map((b) => ({
    id: b.id,
    // A partial backup counts as good.
    kind: RETENTION_KIND[b.kind],
    status: b.status === "partial" ? "succeeded" : b.status,
    snapshotId: (copies.get(b.id) ?? []).find((c) => c.snapshotId !== null)?.snapshotId ?? null,
    startedAt: b.startedAt,
  }));
  const { forget, drop } = selectExpired(rows, now, retentionDays, live);
  const kept = live ? appStackBackupToGoBackTo(backups, dataIncomplete)?.id : undefined;
  return [...forget, ...drop].map((row) => row.id).filter((id) => id !== kept);
}

/** Apply the same retention safeguards independently to each destination. */
export async function expiredStackCopies(
  db: DatabaseExecutor, backups: readonly AppStackBackupRow[],
  copies: ReadonlyMap<string, readonly AppStackBackupCopyRow[]>, now: Date, days: number, live: boolean, incomplete: boolean,
) {
  const targets = [...new Set([...copies.values()].flat().map((c) => c.targetId))];
  const policies = targets.length ? await db.select({ id: backupTargets.id, days: backupTargets.retentionDays })
    .from(backupTargets).where(inArray(backupTargets.id, targets)) : [];
  const expired = new Map<string, AppStackBackupCopyRow[]>();
  const empty = backups.filter((b) => !copies.get(b.id)?.length);
  for (const id of expiredAppStackBackups(empty, copies, now, days, live, incomplete)) expired.set(id, []);
  const safety = live ? appStackBackupToGoBackTo(backups, incomplete)?.id : undefined;
  for (const target of policies) {
    const rows: RetentionRow[] = [];
    const selected = new Map<string, AppStackBackupCopyRow>();
    for (const backup of backups) {
      const copy = copies.get(backup.id)?.find((c) => c.targetId === target.id);
      if (!copy) continue;
      selected.set(backup.id, copy);
      rows.push({
        id: backup.id, kind: RETENTION_KIND[backup.kind], startedAt: backup.startedAt, snapshotId: copy.snapshotId,
        status: backup.status === "running" || copy.status === "running"
          ? "running" : copy.status === "succeeded" ? "succeeded" : "failed",
      });
    }
    const { forget, drop } = selectExpired(rows, now, target.days ?? days, live);
    for (const { id } of [...forget, ...drop]) {
      if (id !== safety) expired.set(id, [...(expired.get(id) ?? []), selected.get(id)!]);
    }
  }
  return expired;
}

/** The retention period of the server's backup policy: applications have none of their own. */
export async function appStackBackupRetentionDays(db: DatabaseExecutor): Promise<number> {
  return (await getPolicy(db, "default_site")).retentionDays ?? DEFAULT_BACKUP_RETENTION_DAYS;
}

/** Applications that need a clean-up now: a backup expired, or an interrupted action left a row open. */
export async function listAppStackPruneCandidates(db: DatabaseExecutor, now: Date): Promise<string[]> {
  const scopes = await listAppStackBackupRetentionScopes(db);
  if (scopes.length === 0) return [];
  const retentionDays = await appStackBackupRetentionDays(db);
  const candidates: string[] = [];
  for (const scope of scopes) {
    if (!scope.live) await purgeExpiredAppStackSecrets(db, scope.organizationId, scope.stackId, now);
    const backups = await listAppStackBackupsForRetention(db, scope.stackId);
    const copies = await listAppStackBackupCopies(
      db,
      backups.map((b) => b.id),
    );
    const open = backups.some((b) => b.status === "running" || b.restoreStatus === "running");
    const incomplete = (await getAppStackIncompleteDataMark(db, scope.stackId)) !== null;
    if (open || (await expiredStackCopies(db, backups, copies, now, retentionDays, scope.live, incomplete)).size > 0) {
      candidates.push(scope.stackId);
    }
  }
  return candidates;
}

/**
 * Queues the clean-up of one application's backups. It belongs to the platform, like the clean-up of a deleted site,
 * so it also works once the application is gone; the platform organisation must exist. With a key, a request the key
 * already names (whatever became of it) is not queued again. False = nothing new was queued: the application is busy
 * (a backup or a restore holds its lock), the key's request exists, or the key was taken by another request (one warn
 * line, never a failure of the night's tick); the next night asks again.
 */
export async function enqueueAppStackPrune(tx: DatabaseExecutor, stackId: string, idempotencyKey?: string): Promise<boolean> {
  try {
    let queued = false;
    await tx.transaction(async (sp) => {
      // A restore into a new installation holds the destination's operation lock.
      if (!(await lockAppStackRecoverySource(sp, stackId))) return;
      let targetHostId = (await findAppStackHostInfo(sp, stackId))?.hostId ?? null;
      if (!targetHostId) {
        const [lastOp] = await sp
          .select({ targetHostId: operations.targetHostId })
          .from(operations)
          .where(
            and(
              eq(operations.resourceType, APP_STACK_RESOURCE_TYPE),
              eq(operations.resourceId, stackId),
              isNotNull(operations.targetHostId),
            ),
          )
          .orderBy(desc(operations.submittedAt), desc(operations.id))
          .limit(1);
        targetHostId = lastOp?.targetHostId ?? null;
      }
      const result = await enqueueOperationTransactional(sp as unknown as HostingPanelDatabase, {
        organizationId: PLATFORM_OPS_ORG_ID,
        kind: "stack.prune",
        resourceType: APP_STACK_RESOURCE_TYPE,
        resourceId: stackId,
        ...(targetHostId ? { targetHostId } : {}),
        idempotencyKey,
        lockKey: appStackLockKey(stackId),
        leaseDurationMs: APP_STACK_STEP_LEASE_MS,
        steps: appStackBackupOperationSteps("stack.prune"),
        outboxPayload: { stackId, backupId: null, sourceBackupId: null },
      });
      queued = !result.idempotentReplay;
    });
    return queued;
  } catch (err: unknown) {
    const code = typeof err === "object" && err !== null ? (err as { code?: unknown }).code : undefined;
    if (code === "RESOURCE_LOCKED") return false;
    if (code === "IDEMPOTENCY_CONFLICT") {
      // The key names another request (taken before the key was reserved, #354): this application is not cleaned tonight
      // and the others are. The code and the application's id only: the error's message carries the key.
      console.warn(JSON.stringify({ event: "app_stack_prune_not_queued", code, stackId }));
      return false;
    }
    throw err;
  }
}
