import { APP_STACK_TERMINAL_DEPLOYMENT_STATUSES, type OperationKind } from "@hosting-panel/contracts";
import {
  and,
  appStackTaskRuns,
  bumpTlsDesiredGeneration,
  eq,
  getAppStackBackupByOperation,
  settleSiteBackup,
  siteBackups,
  sites,
  unlockOperationBreakGlassTransactional,
  type HostingPanelDatabase,
  type UnlockedOperationRow,
} from "@hosting-panel/database";
import {
  appStackRestoreEnd,
  appStackRestoreWasSent,
  writeAppStackBackupUnconfirmed,
  writeStackDownloadUnconfirmed,
} from "../app-stacks/app-stack-backup-runtime.js";
import { readAppStackOfOperation } from "../app-stacks/app-stack-recovery.js";
import { writeAppStackSettlement, writeAppStackUnconfirmed } from "../app-stacks/app-stack-settle.js";
import { writeAppStackTaskRunUnconfirmed } from "../app-stacks/app-stack-task-runtime.js";
import { writePanelBackupUnconfirmed } from "../backups/panel-backup-applier.js";
import { writeSiteBackupUnconfirmed } from "../backups/site-backups-applier.js";
import { writeSiteDownloadUnconfirmed, writeSiteRestoreUnconfirmed } from "../backups/site-restore-applier.js";
import { ControlPlaneError } from "../common/control-plane.error.js";
import { settleOpenMoveBackups } from "../sites/site-move-applier.js";
import { writeWordpressImportUnconfirmed } from "../sites/site-wordpress-import-applier.js";
import { writeWordpressUpdateUnconfirmed } from "../sites/site-wordpress-applier.js";
import { markSiteDegraded } from "./site-provisioner.js";

// Issue #201: what `hp-break-glass unlock` writes to the resource an operation was changing, in the unlock's own
// transaction. The rule is the worker's own give-up (closeUnconfirmedOperation): the operation is `failed` with
// OPERATION_AMBIGUOUS and the kind's resource rows are written as its recovery writes them when it cannot read what
// happened, nothing is sent to the executor, and nothing is undone, since what the action did is not known. Each kind
// calls the function its recovery calls (never a second copy of a closing).

/** One kind's closing, inside the unlock's transaction. It runs first: the steps are as the operation left them. */
type UnlockSettler = (tx: HostingPanelDatabase, op: UnlockedOperationRow) => Promise<void>;

/** The operation is closed and its resource already tells the truth, or there is no resource row. */
const operationOnly: UnlockSettler = async () => {};

const stackAction: UnlockSettler = async (tx, op) => {
  const { stack, deployment } = await readAppStackOfOperation(tx, op);
  // As the recovery: no application, no deployment, or an application of another kind already deleted leaves nothing.
  if (!stack || !deployment) return;
  if (stack.deletedAt !== null) {
    // The delete's finalise already committed: its deployment is closed as the recovery closes it (the application
    // stays deleted), so it does not stay open with a lock-less application.
    if (op.kind === "stack.delete") {
      const open = !(APP_STACK_TERMINAL_DEPLOYMENT_STATUSES as readonly string[]).includes(deployment.status);
      await writeAppStackSettlement(tx, op, open ? deployment.id : null, { outcome: "succeeded", problem: null, stackStatus: "deleted" });
    }
    return;
  }
  await writeAppStackUnconfirmed(tx, op, deployment.id);
};

const stackBackupOrRestore: UnlockSettler = async (tx, op) => {
  const backup = await getAppStackBackupByOperation(tx, op.id);
  // Nothing was read from the executor: a restore is marked as half written when its job was sent.
  const restore = op.kind === "stack.restore" ? appStackRestoreEnd(null, await appStackRestoreWasSent(tx, op.id)) : null;
  await writeAppStackBackupUnconfirmed(tx, op, backup?.id ?? null, restore);
};

const stackTask: UnlockSettler = async (tx, op) => {
  const [run] = await tx.select().from(appStackTaskRuns).where(eq(appStackTaskRuns.operationId, op.id));
  if (run) await writeAppStackTaskRunUnconfirmed(tx, run);
};

const siteBackupCopies: UnlockSettler = async (tx, op) => {
  const [backup] = await tx.select({ id: siteBackups.id }).from(siteBackups).where(eq(siteBackups.operationId, op.id)).limit(1);
  if (!backup) return;
  await writeSiteBackupUnconfirmed(tx, backup.id);
  // A row an older release wrote has no copies: the recovery closes its row alone, and so does this.
  await settleSiteBackup(tx, op.id, { status: "failed", problem: "interrupted" });
};

const siteDegraded: UnlockSettler = (tx, op) => markSiteDegraded(tx, op.resourceId);

// Only downgrade a site still parked in maintenance so a committed cutover (ready/degraded) is never overwritten.
const siteMoveUnconfirmed: UnlockSettler = async (tx, op) => {
  const now = new Date();
  await tx
    .update(sites)
    .set({ status: "degraded", updatedAt: now })
    .where(and(eq(sites.id, op.resourceId), eq(sites.status, "maintenance")));
  await settleOpenMoveBackups(tx, op.id, now);
};

// Only downgrade a site still parked in maintenance so a committed cutover (ready/degraded) is never overwritten.
const siteFailoverRestoreUnconfirmed: UnlockSettler = async (tx, op) => {
  await tx
    .update(sites)
    .set({ status: "degraded", updatedAt: new Date() })
    .where(and(eq(sites.id, op.resourceId), eq(sites.status, "maintenance")));
};

/**
 * Every operation kind has its closing; the table is exhaustive over the kind type, so a kind added without one fails
 * the typecheck. A closing that throws undoes the whole unlock, the operation included.
 */
export const UNLOCK_SETTLERS: Readonly<Record<OperationKind, UnlockSettler>> = {
  "stack.deploy": stackAction,
  "stack.start": stackAction,
  "stack.stop": stackAction,
  "stack.restart": stackAction,
  "stack.upgrade": stackAction,
  "stack.rollback": stackAction,
  "stack.delete": stackAction,
  "stack.recreate_component": stackAction,
  "stack.backup": stackBackupOrRestore,
  "stack.restore": stackBackupOrRestore,
  "stack.prune": operationOnly,
  "stack.download": (tx, op) => writeStackDownloadUnconfirmed(tx, op.id),
  "stack.task": stackTask,
  "site.provision": siteDegraded,
  "site.delete": siteDegraded,
  "site.reassign": siteDegraded,
  "site.move": siteMoveUnconfirmed,
  "site.failover_restore": siteFailoverRestoreUnconfirmed,
  "site.tls.apply": async (tx) => void (await bumpTlsDesiredGeneration(tx)),
  "site.wordpress.update": writeWordpressUpdateUnconfirmed,
  "site.wordpress.import": writeWordpressImportUnconfirmed,
  "site.backups.create": siteBackupCopies,
  "site.backups.prune": siteBackupCopies,
  "site.backups.restore": (tx, op) => writeSiteRestoreUnconfirmed(tx, op.id),
  "site.backups.download": (tx, op) => writeSiteDownloadUnconfirmed(tx, op.id),
  "panel.backups.create": (tx, op) => writePanelBackupUnconfirmed(tx, op.id),
  // The state of a service is the one it was last observed in; the operation is closed and the page asks to check it.
  "service.deploy": operationOnly,
  "service.restart": operationOnly,
  "service.stop": operationOnly,
  // A host job may still run on the host; there is no row of it, only the operation.
  "host.job": operationOnly,
  "host.maintenance": operationOnly,
  "host.security": operationOnly,
  "host.allocate": operationOnly,
  // Leave host in draining until operator explicitly verifies or resumes it.
  "host.drain": operationOnly,
  "panel.container.restart": operationOnly,
  "panel.container.apply": operationOnly,
  "site.deploy": operationOnly,
  "site.domains": operationOnly,
  "site.files.archive": operationOnly,
  "site.files.extract": operationOnly,
  "site.wordpress.inspect": operationOnly,
};

/** Settles the resource of an unlocked operation with the closing of its kind. */
export async function settleUnlockedOperationResource(tx: HostingPanelDatabase, op: UnlockedOperationRow): Promise<void> {
  const settle = UNLOCK_SETTLERS[op.kind as OperationKind];
  if (!settle) throw new ControlPlaneError("NOT_SUPPORTED", `No closing is known for the operation kind '${op.kind}'.`);
  await settle(tx, op);
}

/** The break-glass unlock with the closing of every kind: the operation and its resource change in one transaction. */
export function unlockOperationBreakGlass(
  db: HostingPanelDatabase,
  input: { readonly operationId: string; readonly reason: string; readonly actorId?: string | null },
) {
  return unlockOperationBreakGlassTransactional(db, { ...input, settleResource: settleUnlockedOperationResource });
}
