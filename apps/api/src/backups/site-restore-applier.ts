import { resolveDispatchTarget } from "./cloud-connections.js";
import {
  RESTORE_EARLIER_UNSETTLED_REASON,
  type BackupJobStatus,
  type BackupProblem,
  type ErrorCode,
  type SiteTypeKey,
} from "@hosting-panel/contracts";
import {
  and,
  appendAuditEvent,
  asc,
  bumpTlsDesiredGeneration,
  domains,
  ensureSiteHostAllocationTransactional,
  eq,
  findSiteHostInfo,
  getBackupTarget,
  listSiteBackupCopies,
  listSiteDatabases,
  operationSteps,
  renewOperationLease,
  resolveDecryptedSecretRefs,
  serviceInstances,
  settleSiteArchive,
  settleSiteRestore,
  siteBackups,
  sites,
  type DatabaseClient,
  type DispatchTarget,
  type HostingPanelDatabase,
} from "@hosting-panel/database";
import type { DockerExecutorPort } from "@hosting-panel/executor-contracts";
import { ControlPlaneError } from "../common/control-plane.error.js";
import {
  RECOVERY_UNCONFIRMED_TEXT,
  closeUnconfirmedOperation,
  type RecoveryGiveUp,
  type RecoveryOutcome,
  type RecoveryReadBound,
} from "../runtime/recovery-read-bound.js";
import { networkRangeFullFailure, networkRangeFullFailureOfText } from "../runtime/network-range.js";
import { buildApprovedServiceSpec, recordDeployedState } from "../runtime/service-spec.js";
import { SITE_STEP_LEASE_MS } from "../runtime/site-provisioner.js";
import { findApiSiteType, type ApiSiteType } from "../site-types/index.js";
import { resolveSiteFilesServiceId } from "../sites/site-files.service.js";
import type { ControlPlaneRuntimeConfig } from "../tokens.js";
import {
  BackupSettledFailure,
  REMOTE_SITE_UNAVAILABLE_MSG,
  extractKnownErrorCode,
  isAmbiguousError,
  isTerminalStepStatus,
  normalizeBackupProblem,
  type BackupOperationRef,
  type SiteBackupsApplier,
} from "./site-backups-applier.js";

/**
 * True when the executor refused to start a restore because another job's restore of the same site was left at its
 * switch with no end (issue #199): `reason` in process, `details[0].reason` over IPC. Its text is never read. A busy site
 * is the same code without this reason, and waits.
 */
function isEarlierRestoreUnsettled(err: unknown): boolean {
  const e = err as { code?: unknown; reason?: unknown; details?: unknown } | null | undefined;
  if (e?.code !== "RESOURCE_LOCKED") return false;
  const reason = typeof e.reason === "string" ? e.reason : Array.isArray(e.details) ? (e.details[0] as { reason?: unknown } | null | undefined)?.reason : undefined;
  return reason === RESTORE_EARLIER_UNSETTLED_REASON;
}

/** Ordered step definitions for site restore operations. */
export const SITE_RESTORE_STEPS = [
  { key: "restore", label: "Put the backup back" },
  { key: "update_address", label: "Update the site address" },
] as const satisfies readonly { key: string; label: string }[];

/** Ordered steps of an administrator's restore, which also works where nothing of the site exists. */
export const ADMIN_SITE_RESTORE_STEPS = [
  { key: "provision_database", label: "Create the site database" },
  { key: "restore", label: "Put the backup back" },
  { key: "start_site", label: "Start the site" },
  { key: "update_address", label: "Update the site address" },
  { key: "sftp", label: "Turn file access back on" },
] as const satisfies readonly { key: string; label: string }[];

/** Ordered step definitions for backup archive download preparation operations. */
export const SITE_ARCHIVE_STEPS = [
  { key: "prepare", label: "Prepare the download" },
] as const satisfies readonly { key: string; label: string }[];

const RESTORE_RUNNING_MSG = "Restoring site files and database";
const RESTORE_DONE_MSG = "Backup restored";
const RESTORE_FAILED_MSG = "Restore did not finish.";
const EARLIER_RESTORE_UNSETTLED_MSG = "An earlier restore of this site was left unfinished, so this one was not started.";
const RESTORE_INTERRUPTED_MSG = "This restore was interrupted before it finished.";
const ADDRESS_RUNNING_MSG = "Updating site address";
const ADDRESS_DONE_MSG = "Site address updated";
const ADDRESS_SKIPPED_MSG = "Site has no address; skipped";
const ADDRESS_NOT_NEEDED_MSG = "The site needs no address update; skipped";
const ADDRESS_FAILED_MSG = "Could not update the site address";
const DB_RUNNING_MSG = "Creating the site database";
const DB_DONE_MSG = "Site database created";
const DB_FAILED_MSG = "Could not create the site database";
const DB_SKIPPED_MSG = "The site has no database; skipped";
const START_RUNNING_MSG = "Starting the site";
const START_DONE_MSG = "Site started";
const START_SKIPPED_MSG = "The site is already running; skipped";
const START_STOPPED_MSG = "The site was stopped on purpose; skipped";
const START_FAILED_MSG = "The files are back but the site did not start. Redeploy the site.";
const SFTP_RUNNING_MSG = "Turning file access back on";
const SFTP_DONE_MSG = "File access is on";
const SFTP_SKIPPED_MSG = "File access is not available; skipped";
const SFTP_FAILED_MSG = "Could not turn file access back on";
const NOT_FINISHED_MSG = "Skipped because restore did not finish";
const ARCHIVE_RUNNING_MSG = "Preparing download archive";
const ARCHIVE_DONE_MSG = "Download archive is ready";
const ARCHIVE_FAILED_MSG = "Download preparation did not finish.";
const ARCHIVE_INTERRUPTED_MSG = "This download preparation was interrupted before it finished.";

interface RestoreSiteRef {
  readonly id: string;
  readonly organizationId: string;
  readonly status: string;
  readonly siteUrl: string | null;
  readonly phpVersion: typeof sites.$inferSelect.phpVersion;
  readonly type: ApiSiteType;
}

interface RestoreContext {
  readonly siteUrl: string | null;
  readonly site: RestoreSiteRef;
  readonly serviceInstanceId: string;
  readonly restoreSourceHostId?: string | null;
}

/**
 * The resource side of closing a restore whose end nobody read (issues #199 and #201), inside the caller's transaction:
 * the row fails as `outcome_unconfirmed`. The site may have been switched or not: the customer is told to look at it. The
 * worker's give-up and the break-glass unlock both close with this; the steps and the operation are closed around it.
 */
export function writeSiteRestoreUnconfirmed(tx: HostingPanelDatabase, operationId: string): Promise<void> {
  return settleSiteRestore(tx, operationId, { status: "failed", problem: "outcome_unconfirmed" });
}

/**
 * The same for a download: the archive fails as interrupted, as for a job the executor no longer knows, so nobody is
 * offered a file that may not exist.
 */
export function writeSiteDownloadUnconfirmed(tx: HostingPanelDatabase, operationId: string): Promise<void> {
  return settleSiteArchive(tx, operationId, { status: "failed", readyUntil: null, problem: "interrupted" });
}

/**
 * The start step found a deploy of the site's service still running in the executor. It is an unknown outcome, as a lost
 * answer is: the step stays as it is, the operation keeps its lock, and recovery reads again before it deploys anything
 * (#459).
 */
class StartStillRunning extends ControlPlaneError {
  public constructor() {
    super("OPERATION_AMBIGUOUS", "The site's start is still running; recovery will check again.");
  }
}

/** Executes and recovers M3b site restore and backup download archive operations. */
export class SiteRestoreApplier {
  public constructor(
    private readonly parent: SiteBackupsApplier,
    private readonly dbClient: DatabaseClient,
    private readonly dockerExecutor: DockerExecutorPort,
    private readonly config: ControlPlaneRuntimeConfig,
    private readonly resolveSiteType: (value: string | null | undefined) => ApiSiteType | null = findApiSiteType,
  ) {}

  /**
   * Resolves the executor for a restore or download operation.
   * When `targetHostId` is present (e.g. cross-host restore while `sites.hostAllocationId` still points
   * at the old/dead host), resolves `targetHostId` FIRST without ever consulting the site's current host.
   */
  async #executorForOp(
    siteId: string | null | undefined,
    targetHostId?: string | null,
    options?: { readonly requireAvailable?: boolean },
  ): Promise<DockerExecutorPort> {
    if (this.parent.nodeRouter && targetHostId) {
      const resolved = await this.parent.nodeRouter.resolveHostExecutor(targetHostId, options);
      return resolved.isRemote ? resolved.executor : this.dockerExecutor;
    }
    if (!siteId || typeof this.parent.executorForSite !== "function") {
      return this.dockerExecutor;
    }
    return this.parent.executorForSite(siteId, options, targetHostId, this.dockerExecutor);
  }

  /** Dispatches queued restore or archive download operations. */
  public async apply(op: BackupOperationRef): Promise<void> {
    if (op.kind === "site.backups.restore") {
      await this.applyRestore(op);
      return;
    }
    if (op.kind === "site.backups.download") {
      await this.applyDownload(op);
      return;
    }
    const message = `Unsupported restore operation kind '${op.kind}'`;
    await this.parent.failOperation(op.id, "NOT_SUPPORTED", message);
    throw new ControlPlaneError("NOT_SUPPORTED", message);
  }

  /** Executes a queued site restore operation, runs E7 address reconciliation, and settles state/audit. */
  public async applyRestore(op: BackupOperationRef): Promise<void> {
    const db = this.dbClient.db;
    const admin = await this.#isAdminRun(op.id);
    if (!admin) {
      await this.parent.safeUpdateStep(op.id, "restore", "running", RESTORE_RUNNING_MSG);
    }
    await renewOperationLease(db, op.id, this.parent.leaseMs);

    let restored = false;
    try {
      const firstRow = await this.#ensureRestoreRowStillRunning(op.id);

      const site = await this.#findRestoreSite(op.resourceId);
      if (!site) {
        await this.#settleRestoreRowAndAudit(op, "failed", "other");
        const err = new ControlPlaneError("NOT_FOUND", "Site not found for restore");
        await this.#failRestoreStepsAndOp(op.id, err.message, err.code, err.message);
        throw new BackupSettledFailure(err);
      }

      const target = await this.#dispatchTargetOf(firstRow.restoreTargetId);
      if (!target) {
        await this.#settleRestoreRowAndAudit(op, "failed", "other");
        const err = new ControlPlaneError("VALIDATION_ERROR", "not_configured", {
          details: [{ message: "not_configured" }],
        });
        await this.#failRestoreStepsAndOp(
          op.id,
          "Backup target is not configured",
          err.code,
          err.message,
        );
        throw new BackupSettledFailure(err);
      }

      const siteExecutor = await this.#executorForOp(site.id, op.targetHostId);
      const serviceInstanceId = await resolveSiteFilesServiceId(
        db,
        siteExecutor,
        this.config,
        site,
      );

      // Re-check row ownership as the last DB read before mutating the site via executor.
      const row = await this.#ensureRestoreRowStillRunning(op.id);
      const selectedCopy = await this.#selectedCopyOf(row, row.restoreTargetId);
      if (!selectedCopy) {
        await this.#settleRestoreRowAndAudit(op, "failed", "other");
        const err = new ControlPlaneError("VALIDATION_ERROR", "Backup snapshot is missing.");
        await this.#failRestoreStepsAndOp(op.id, err.message, err.code, err.message);
        throw new BackupSettledFailure(err);
      }

      const keyInfo =
        typeof this.parent.resolveTenantKeyForCopy === "function"
          ? await this.parent.resolveTenantKeyForCopy(selectedCopy, {
              allowDeletedOrganization:
                selectedCopy.backupKeyOrganizationId !== null &&
                selectedCopy.backupKeyOrganizationId !== site.organizationId,
            })
          : null;

      let createVolume = false;
      if (admin) {
        createVolume = await this.#runProvisionStep(op, site, serviceInstanceId, siteExecutor);
        await this.parent.safeUpdateStep(op.id, "restore", "running", RESTORE_RUNNING_MSG);
        await renewOperationLease(db, op.id, this.parent.leaseMs);
      }

      const startRes = await siteExecutor.backups({
        action: "restore",
        jobId: op.id,
        siteId: site.id,
        serviceInstanceId,
        siteType: siteTypeOf(site),
        target,
        snapshotId: selectedCopy.snapshotId,
        ...(createVolume ? { createVolume: true as const } : {}),
        ...(keyInfo ?? {}),
      });

      const statusRes = await this.parent.pollJobStatus(
        op.id,
        op.id,
        startRes,
        this.parent.restoreDeadlineMs,
        siteExecutor,
      );
      restored = statusRes.state === "succeeded";

      await this.#finishRestore(
        op,
        statusRes,
        {
          siteUrl: row.siteUrl,
          site,
          serviceInstanceId,
          restoreSourceHostId: row.restoreSourceHostId,
        },
        { throwOnFailure: true },
      );
    } catch (err) {
      if (err instanceof BackupSettledFailure) {
        throw err.causeError;
      }
      // R104: after the executor restored, an error (DB) must not record "didn't happen"; recovery finishes.
      if (restored || isAmbiguousError(err)) {
        // Leave row running so OutboxWorker transitions to unknown and recover() calls settle.
        throw new ControlPlaneError(
          "OPERATION_AMBIGUOUS",
          "Restore outcome is unknown; recovery will settle job state.",
        );
      }
      const code = extractKnownErrorCode(err) ?? "INTERNAL_ERROR";
      const unsettled = isEarlierRestoreUnsettled(err);
      const problem: BackupProblem = unsettled ? "earlier_restore_unsettled" : code === "RESOURCE_LOCKED" ? "site_busy" : "other";
      const safeMessage = unsettled
        ? EARLIER_RESTORE_UNSETTLED_MSG
        : code === "NODE_TUNNEL_OFFLINE"
          ? REMOTE_SITE_UNAVAILABLE_MSG
          : err instanceof ControlPlaneError
            ? err.message
            : RESTORE_FAILED_MSG;
      await this.#settleRestoreRowAndAudit(op, "failed", problem);
      await this.#failRestoreStepsAndOp(op.id, safeMessage, code, safeMessage);
      throw code === "NODE_TUNNEL_OFFLINE"
        ? new ControlPlaneError(code, safeMessage, { retryable: true })
        : err instanceof ControlPlaneError
          ? err
          : new ControlPlaneError(code, safeMessage);
    }
  }

  /** Executes a queued backup archive download preparation operation. */
  public async applyDownload(op: BackupOperationRef): Promise<void> {
    const db = this.dbClient.db;
    await this.parent.safeUpdateStep(op.id, "prepare", "running", ARCHIVE_RUNNING_MSG);
    await renewOperationLease(db, op.id, this.parent.leaseMs);

    try {
      const firstRow = await this.#ensureArchiveRowPreparing(op.id);

      const target = await this.#dispatchTargetOf(firstRow.archiveTargetId);
      if (!target) {
        await settleSiteArchive(db, op.id, {
          status: "failed",
          readyUntil: null,
          problem: "other",
        });
        const err = new ControlPlaneError("VALIDATION_ERROR", "not_configured", {
          details: [{ message: "not_configured" }],
        });
        await this.parent.safeUpdateStep(
          op.id,
          "prepare",
          "failed",
          "Backup target is not configured",
        );
        await this.parent.failOperation(op.id, err.code, err.message);
        throw new BackupSettledFailure(err);
      }

      // Re-check row ownership as the last DB read before requesting archive creation.
      const row = await this.#ensureArchiveRowPreparing(op.id);
      const selectedCopy = await this.#selectedCopyOf(row, row.archiveTargetId);
      if (!selectedCopy) {
        await settleSiteArchive(db, op.id, {
          status: "failed",
          readyUntil: null,
          problem: "other",
        });
        const err = new ControlPlaneError("VALIDATION_ERROR", "Backup snapshot is missing.");
        await this.parent.safeUpdateStep(op.id, "prepare", "failed", err.message);
        await this.parent.failOperation(op.id, err.code, err.message);
        throw new BackupSettledFailure(err);
      }

      const keyInfo =
        typeof this.parent.resolveTenantKeyForCopy === "function"
          ? await this.parent.resolveTenantKeyForCopy(selectedCopy, {
              allowDeletedOrganization:
                selectedCopy.backupKeyOrganizationId !== null &&
                selectedCopy.backupKeyOrganizationId !== op.organizationId,
            })
          : null;

      const siteExecutor = await this.#executorForOp(op.resourceId, op.targetHostId);
      const startRes = await siteExecutor.backups({
        action: "archive",
        jobId: op.id,
        siteId: op.resourceId,
        target,
        snapshotId: selectedCopy.snapshotId,
        ...(keyInfo ?? {}),
      });

      const statusRes = await this.parent.pollJobStatus(op.id, op.id, startRes, undefined, siteExecutor);

      await this.#finishDownload(op, statusRes, { throwOnFailure: true });
    } catch (err) {
      if (err instanceof BackupSettledFailure) {
        throw err.causeError;
      }
      if (isAmbiguousError(err)) {
        throw new ControlPlaneError(
          "OPERATION_AMBIGUOUS",
          "Download preparation outcome is unknown; recovery will check job status.",
        );
      }
      const code = extractKnownErrorCode(err) ?? "INTERNAL_ERROR";
      const problem: BackupProblem = code === "RESOURCE_LOCKED" ? "site_busy" : "other";
      const safeMessage =
        code === "NODE_TUNNEL_OFFLINE"
          ? REMOTE_SITE_UNAVAILABLE_MSG
          : err instanceof ControlPlaneError
            ? err.message
            : ARCHIVE_FAILED_MSG;
      await settleSiteArchive(db, op.id, {
        status: "failed",
        readyUntil: null,
        problem,
      });
      await this.parent.safeUpdateStep(op.id, "prepare", "failed", safeMessage);
      await this.parent.failOperation(op.id, code, safeMessage);
      throw code === "NODE_TUNNEL_OFFLINE"
        ? new ControlPlaneError(code, safeMessage, { retryable: true })
        : err instanceof ControlPlaneError
          ? err
          : new ControlPlaneError(code, safeMessage);
    }
  }

  /**
   * Reconciles an interrupted restore or download operation without restarting backup transfer. `reads` bounds what
   * the recovery cannot read: the download's status (issue #183), the restore's settle and the database password job
   * after it (issue #199). The executor's answer to what the restore did is never guessed: a recovery that cannot
   * read it for the bound, or whose job the executor still gives as running past the poll deadline, closes the
   * operation as not confirmed and sends nothing.
   */
  public async recover(op: BackupOperationRef, reads?: RecoveryReadBound): Promise<RecoveryOutcome> {
    if (op.kind === "site.backups.restore") {
      return this.#recoverRestore(op, reads);
    }
    if (op.kind === "site.backups.download") {
      return this.#recoverDownload(op, reads);
    }
    await this.parent.failOperation(
      op.id,
      "NOT_SUPPORTED",
      `Unsupported restore operation kind '${op.kind}'`,
    );
    return "settled";
  }

  async #recoverRestore(op: BackupOperationRef, reads?: RecoveryReadBound): Promise<RecoveryOutcome> {
    const db = this.dbClient.db;
    const steps = await db
      .select()
      .from(operationSteps)
      .where(eq(operationSteps.operationId, op.id))
      .orderBy(asc(operationSteps.id));

    const restoreStep = steps.find((step) => step.key === "restore");
    if (restoreStep?.status === "pending") {
      // Stopped before the restore began: nothing was put back, so fail without asking the executor.
      await this.#settleRestoreRowAndAudit(op, "failed", "interrupted");
      await this.#failRestoreStepsAndOp(
        op.id,
        RESTORE_INTERRUPTED_MSG,
        "OPERATION_INTERRUPTED",
        RESTORE_INTERRUPTED_MSG,
      );
      return "settled";
    }
    if (restoreStep?.status === "succeeded") {
      // Restore already completed before crash; only run the idempotent E7 tail and settle.
      const succeeded: BackupJobStatus = { jobId: op.id, state: "succeeded", failure: null, snapshot: null };
      try {
        await this.#finishRestore(op, succeeded, undefined, { throwOnFailure: false });
      } catch (err) {
        if (err instanceof StartStillRunning) return this.#startStillRunning(op, reads);
        return this.#ambiguousAddressJob(op, err, succeeded, reads);
      }
      return "settled";
    }

    let settleRes: BackupJobStatus;
    try {
      const siteExecutor = await this.#executorForOp(op.resourceId, op.targetHostId);
      settleRes = await siteExecutor.backups({ action: "settle", jobId: op.id });
    } catch (err) {
      const giveUp = reads?.failed(op.id, err) ?? null;
      return giveUp === null ? "pending" : this.#restoreUnconfirmed(op, giveUp);
    }

    if (settleRes.state === "running") {
      reads?.answered(op.id);
      // The executor still gives the job as running: after the deadline nobody knows how it ended, and it is not
      // for the panel to say it failed.
      return (await this.#pastRestoreDeadline(op.id)) ? this.#restoreUnconfirmed(op, this.#pastDeadline()) : "pending";
    }

    // A terminal answer is not `answered` here: when the password job after it cannot be read the count must go on.
    try {
      await this.#finishRestore(op, settleRes, undefined, { throwOnFailure: false });
    } catch (err) {
      if (err instanceof StartStillRunning) return this.#startStillRunning(op, reads);
      return this.#ambiguousPasswordJob(op, err, reads);
    }
    return "settled";
  }

  /** The executor answered that the site's deploy still runs: that read went through, and the next pass asks again. */
  #startStillRunning(op: BackupOperationRef, reads?: RecoveryReadBound): "pending" {
    reads?.answered(op.id);
    return "pending";
  }

  /** What a restore closed for lasting past its deadline records: it was never refused anything. */
  #pastDeadline(): RecoveryGiveUp {
    return { minutesWaited: Math.floor(this.parent.restoreDeadlineMs / 60_000), failure: "past_deadline" };
  }

  async #pastRestoreDeadline(operationId: string): Promise<boolean> {
    return this.parent.isPastPollDeadline(operationId, undefined, this.parent.restoreDeadlineMs);
  }

  /**
   * The executor says the restore succeeded and the job that writes the site's database password back has an
   * unknown outcome (issue #199). It is sent again on the next pass, as before; what is new is the end: an answer
   * that arrived and could not be read counts towards the bound, and no answer at all waits as long as the restore
   * itself may (the poll deadline). Any other error leaves the operation `unknown` as it did. An ambiguous one after
   * the restore step succeeded, in this same pass, is not the password job's but a step of the tail (the address job
   * is the one that can wait): it goes to `#ambiguousAddressJob`, after the count is cleared, because the time of the
   * unreadable answers before it belongs to the restore and must not shorten the limit of the address job.
   */
  async #ambiguousPasswordJob(
    op: BackupOperationRef,
    err: unknown,
    reads?: RecoveryReadBound,
  ): Promise<RecoveryOutcome> {
    if (!isAmbiguousError(err)) throw err;
    if ((await this.#restoreStepStatus(op.id)) === "succeeded") {
      reads?.answered(op.id);
      const succeeded: BackupJobStatus = { jobId: op.id, state: "succeeded", failure: null, snapshot: null };
      return this.#ambiguousAddressJob(op, err, succeeded, reads);
    }
    const giveUp = reads?.failed(op.id, err) ?? null;
    if (giveUp !== null) return this.#restoreUnconfirmed(op, giveUp);
    return (await this.#pastRestoreDeadline(op.id)) ? this.#restoreUnconfirmed(op, this.#pastDeadline()) : "pending";
  }

  /**
   * The restore step succeeded and the job that sets the site's address again has an unknown outcome (issue #272). It
   * is sent again on the next pass, with the same identifier (the job is idempotent, and the executor refuses a
   * second send while the first runs). What ends the wait is the same as for the password job: an answer that arrived
   * and could not be read counts towards the bound, and no answer at all waits as long as the restore itself may.
   * Then the step fails and the restore settles as succeeded with `address_not_updated`, as it did at once before:
   * the files and the databases are back, and the address is the one thing nobody saw. An ambiguous error from another
   * step of the tail (the administrator's start of the site), and any other error, are left as they were.
   */
  async #ambiguousAddressJob(
    op: BackupOperationRef,
    err: unknown,
    succeeded: BackupJobStatus,
    reads?: RecoveryReadBound,
  ): Promise<RecoveryOutcome> {
    if (!isAmbiguousError(err) || (await this.#addressStepStatus(op.id)) !== "running") throw err;
    const giveUp = reads?.failed(op.id, err) ?? null;
    if (giveUp === null && !(await this.#pastRestoreDeadline(op.id))) return "pending";
    await this.parent.safeUpdateStep(op.id, "update_address", "failed", ADDRESS_FAILED_MSG);
    await this.#finishRestore(op, succeeded, undefined, { throwOnFailure: false });
    return "settled";
  }

  async #addressStepStatus(operationId: string): Promise<string | undefined> {
    const [step] = await this.dbClient.db
      .select({ status: operationSteps.status })
      .from(operationSteps)
      .where(and(eq(operationSteps.operationId, operationId), eq(operationSteps.key, "update_address")))
      .limit(1);
    return step?.status;
  }

  async #restoreStepStatus(operationId: string): Promise<string | undefined> {
    const [step] = await this.dbClient.db
      .select({ status: operationSteps.status })
      .from(operationSteps)
      .where(and(eq(operationSteps.operationId, operationId), eq(operationSteps.key, "restore")))
      .limit(1);
    return step?.status;
  }

  /**
   * Closes a restore whose end could not be read (issue #199): the row fails as `outcome_unconfirmed`, the steps fail
   * with the fixed text, the operation fails as not confirmed, all in one transaction. The site may have been
   * switched or not: the customer is told to look at it. Nothing is written as `restore.finished` (it did not
   * finish as far as the panel knows) and nothing is sent to the executor; the released `site:<id>` lock lets
   * another action be asked, and the executor refuses a restore while an earlier one is unsettled. The break-glass
   * unlock closes a restore the same way (issue #201), the row included, so a closing that finds the operation
   * unlocked meanwhile writes nothing.
   */
  async #restoreUnconfirmed(op: BackupOperationRef, giveUp: RecoveryGiveUp): Promise<"pending" | "unconfirmed"> {
    const closed = await closeUnconfirmedOperation(this.dbClient.db, op.id, giveUp, async (tx) => {
      await writeSiteRestoreUnconfirmed(tx, op.id);
      await this.#failRestoreSteps(op.id, RECOVERY_UNCONFIRMED_TEXT, tx);
    });
    return closed ? "unconfirmed" : "pending";
  }

  async #recoverDownload(op: BackupOperationRef, reads?: RecoveryReadBound): Promise<RecoveryOutcome> {
    let statusRes: BackupJobStatus;
    try {
      const siteExecutor = await this.#executorForOp(op.resourceId, op.targetHostId);
      statusRes = await siteExecutor.backups({ action: "status", jobId: op.id });
    } catch (err) {
      const giveUp = reads?.failed(op.id, err) ?? null;
      return giveUp === null ? "pending" : this.#downloadUnconfirmed(op.id, giveUp);
    }
    reads?.answered(op.id);

    if (statusRes.state === "running") {
      if (!(await this.parent.isPastPollDeadline(op.id))) {
        return "pending";
      }
      statusRes = { ...statusRes, state: "failed", failure: "timeout" };
    }

    await this.#finishDownload(op, statusRes, { throwOnFailure: false });
    return "settled";
  }

  /**
   * Closes a download whose archive job could not be read for the whole bound (issue #183): the archive fails as
   * interrupted, as a job the executor no longer knows does, so nobody is offered a file that may not exist; the
   * operation fails as not confirmed. The released `site:<id>` lock lets another backup, restore or download of the
   * site be asked: the executor refuses each (RESOURCE_LOCKED) while the old job runs. The break-glass unlock closes a
   * download the same way (issue #201), so a closing that finds the operation unlocked meanwhile writes nothing.
   */
  async #downloadUnconfirmed(opId: string, giveUp: RecoveryGiveUp): Promise<"pending" | "unconfirmed"> {
    const closed = await closeUnconfirmedOperation(this.dbClient.db, opId, giveUp, async (tx) => {
      await writeSiteDownloadUnconfirmed(tx, opId);
      await this.parent.safeUpdateStep(opId, "prepare", "failed", RECOVERY_UNCONFIRMED_TEXT, tx);
    });
    return closed ? "unconfirmed" : "pending";
  }

  async #finishRestore(
    op: BackupOperationRef,
    statusRes: BackupJobStatus,
    ctx: RestoreContext | undefined,
    opts: { readonly throwOnFailure: boolean },
  ): Promise<void> {
    if (statusRes.state === "succeeded") {
      const db = this.dbClient.db;
      const targetHostId = op.targetHostId ?? null;
      const storedSourceHostId =
        ctx?.restoreSourceHostId !== undefined
          ? ctx.restoreSourceHostId
          : (
              await db
                .select({ restoreSourceHostId: siteBackups.restoreSourceHostId })
                .from(siteBackups)
                .where(eq(siteBackups.restoreOperationId, op.id))
                .limit(1)
            )[0]?.restoreSourceHostId ?? null;
      const currentSiteHost = await findSiteHostInfo(db, op.resourceId);
      const previousHostId = storedSourceHostId ?? currentSiteHost?.hostId ?? null;
      const isCrossHost =
        targetHostId !== null && previousHostId !== null && targetHostId !== previousHostId;

      // Part of the restore step, so recovery runs it again until the step is done.
      const passwordFailure = await this.#writeDatabasePassword(op, ctx);
      if (passwordFailure) {
        // The files and databases are already switched: the site is not as it was.
        await this.#settleRestoreRowAndAudit(op, "failed", "undo_incomplete");
        await this.#failRestoreStepsAndOp(op.id, RESTORE_FAILED_MSG, passwordFailure.code, RESTORE_FAILED_MSG);
        if (opts.throwOnFailure) {
          throw new BackupSettledFailure(passwordFailure);
        }
        return;
      }
      await this.parent.safeUpdateStep(op.id, "restore", "succeeded", RESTORE_DONE_MSG);
      const admin = await this.#isAdminRun(op.id);
      if (admin) {
        const startFailure = await this.#runStartSite(op, ctx);
        if (startFailure) {
          // The text of the failure: a full range of network addresses is not cured by a redeploy (#99).
          await this.parent.safeUpdateStep(op.id, "update_address", "skipped", startFailure.message);
          await this.parent.safeUpdateStep(op.id, "sftp", "skipped", startFailure.message);
          await this.#settleRestoreRowAndAudit(op, "succeeded", "site_not_started");
          await this.parent.failOperation(op.id, startFailure.code, startFailure.message);
          if (opts.throwOnFailure) {
            throw new BackupSettledFailure(startFailure);
          }
          return;
        }
      }

      // Step A (cross-host cutover): strictly AFTER restore + password rewrite + start_site succeeded
      // (and STILL runs when desiredStatus === "stopped" skipped container start).
      if (isCrossHost) {
        const siteForCutover = ctx?.site ?? (await this.#findRestoreSite(op.resourceId));
        if (siteForCutover) {
          await db.transaction(async (tx) => {
            const t = tx as unknown as HostingPanelDatabase;
            const ensured = await ensureSiteHostAllocationTransactional(t, {
              hostId: targetHostId,
              organizationId: siteForCutover.organizationId,
              requireWorkerRole: true,
            });
            const [siteRow] = await tx
              .select({ hostAllocationId: sites.hostAllocationId })
              .from(sites)
              .where(eq(sites.id, siteForCutover.id))
              .limit(1);
            if (siteRow && siteRow.hostAllocationId !== ensured.allocation.id) {
              await tx
                .update(sites)
                .set({ hostAllocationId: ensured.allocation.id, updatedAt: new Date() })
                .where(eq(sites.id, siteForCutover.id));
              const [manualDomain] = await tx
                .select({ id: domains.id })
                .from(domains)
                .where(and(eq(domains.siteId, siteForCutover.id), eq(domains.certMode, "manual")))
                .limit(1);
              if (manualDomain) {
                await bumpTlsDesiredGeneration(t);
              }
            }
          });
        }
      }

      // Step B: address reconciliation and SFTP apply on targetHostId.
      const problem = await this.#runAddressStep(op, ctx);
      if (admin) {
        await this.#runSftpStep(op);
      }

      // Step C: best-effort purge of old host strictly AFTER cutover succeeded (never fails the restore).
      let crossHostAudit: Record<string, unknown> | undefined;
      if (isCrossHost) {
        const oldHostPurged = await this.#purgeOldHostBestEffort(op, previousHostId, targetHostId);
        crossHostAudit = {
          targetHostId,
          sourceHostId: previousHostId,
          oldHostPurged,
        };
      }

      await this.#settleRestoreRowAndAudit(op, "succeeded", problem, crossHostAudit);
      await this.parent.succeedOperation(op.id);
      return;
    }

    if (statusRes.state === "failed") {
      const problem = normalizeBackupProblem(statusRes.failure);
      const code: ErrorCode =
        problem === "unreachable" ? "DOCKER_ENGINE_UNAVAILABLE" : "INTERNAL_ERROR";
      // R80: restore failures never change sites.status (including undo_incomplete).
      await this.#settleRestoreRowAndAudit(op, "failed", problem);
      await this.#failRestoreStepsAndOp(op.id, RESTORE_FAILED_MSG, code, RESTORE_FAILED_MSG);
      if (opts.throwOnFailure) {
        throw new BackupSettledFailure(new ControlPlaneError(code, RESTORE_FAILED_MSG));
      }
      return;
    }

    await this.#settleRestoreRowAndAudit(op, "failed", "interrupted");
    await this.#failRestoreStepsAndOp(
      op.id,
      RESTORE_INTERRUPTED_MSG,
      "OPERATION_INTERRUPTED",
      RESTORE_INTERRUPTED_MSG,
    );
    if (opts.throwOnFailure) {
      throw new BackupSettledFailure(
        new ControlPlaneError("OPERATION_INTERRUPTED", RESTORE_INTERRUPTED_MSG),
      );
    }
  }

  async #finishDownload(
    op: BackupOperationRef,
    statusRes: BackupJobStatus,
    opts: { readonly throwOnFailure: boolean },
  ): Promise<void> {
    const db = this.dbClient.db;

    if (statusRes.state === "succeeded") {
      const parsedExpiry = statusRes.archive?.expiresAt
        ? new Date(statusRes.archive.expiresAt)
        : null;
      const readyUntil =
        parsedExpiry && !Number.isNaN(parsedExpiry.getTime()) ? parsedExpiry : null;
      await settleSiteArchive(db, op.id, {
        status: "ready",
        readyUntil,
        problem: null,
      });
      await this.parent.safeUpdateStep(op.id, "prepare", "succeeded", ARCHIVE_DONE_MSG);
      await this.parent.succeedOperation(op.id);
      return;
    }

    if (statusRes.state === "failed") {
      const problem = normalizeBackupProblem(statusRes.failure);
      const code: ErrorCode =
        problem === "unreachable" ? "DOCKER_ENGINE_UNAVAILABLE" : "INTERNAL_ERROR";
      await settleSiteArchive(db, op.id, {
        status: "failed",
        readyUntil: null,
        problem,
      });
      await this.parent.safeUpdateStep(op.id, "prepare", "failed", ARCHIVE_FAILED_MSG);
      await this.parent.failOperation(op.id, code, ARCHIVE_FAILED_MSG);
      if (opts.throwOnFailure) {
        throw new BackupSettledFailure(new ControlPlaneError(code, ARCHIVE_FAILED_MSG));
      }
      return;
    }

    await settleSiteArchive(db, op.id, {
      status: "failed",
      readyUntil: null,
      problem: "interrupted",
    });
    await this.parent.safeUpdateStep(op.id, "prepare", "failed", ARCHIVE_INTERRUPTED_MSG);
    await this.parent.failOperation(op.id, "OPERATION_INTERRUPTED", ARCHIVE_INTERRUPTED_MSG);
    if (opts.throwOnFailure) {
      throw new BackupSettledFailure(
        new ControlPlaneError("OPERATION_INTERRUPTED", ARCHIVE_INTERRUPTED_MSG),
      );
    }
  }

  /**
   * C1: a backup from before an owner change holds an older database password in the site's own files;
   * the stored one goes back in before the site starts. A configuration the job cannot rewrite stays as it is.
   */
  async #writeDatabasePassword(
    op: BackupOperationRef,
    ctx: RestoreContext | undefined,
  ): Promise<ControlPlaneError | null> {
    const db = this.dbClient.db;
    const site = ctx?.site ?? (await this.#findRestoreSite(op.resourceId));
    const writer = site?.type.databasePasswordJob ?? null;
    const [restoreStep] = await db
      .select({ status: operationSteps.status })
      .from(operationSteps)
      .where(and(eq(operationSteps.operationId, op.id), eq(operationSteps.key, "restore")))
      .limit(1);
    // A succeeded restore step already wrote it.
    if (!site || !writer || restoreStep?.status === "succeeded") return null;
    // The job may pull its image first and outlive the lease the last poll left (issue #238).
    await renewOperationLease(db, op.id, SITE_STEP_LEASE_MS);
    try {
      const siteExecutor = await this.#executorForOp(site.id, op.targetHostId);
      const serviceInstanceId =
        ctx?.serviceInstanceId ??
        (await resolveSiteFilesServiceId(db, siteExecutor, this.config, site));
      const job = writer.job(site);
      const res = await siteExecutor.runSiteJob({
        jobId: `job_${op.id.replace(/^op_/, "")}_rdbpw`,
        kind: job.kind,
        siteId: site.id,
        organizationId: site.organizationId,
        serviceInstanceId,
        params: job.params,
        ...(job.secrets
          ? {
              resolvedSecrets: await resolveDecryptedSecretRefs(db, {
                organizationId: site.organizationId,
                siteId: site.id,
                secretRefs: job.secrets,
                masterKey: this.config.secretsMasterKey,
              }),
            }
          : {}),
      });
      if (res.exitCode === 0 || res.exitCode === writer.unwritableExitCode) return null;
      return new ControlPlaneError("INTERNAL_ERROR", RESTORE_FAILED_MSG);
    } catch (err) {
      // R104: an unknown outcome is left to recovery, which runs the job again.
      if (isAmbiguousError(err)) throw err;
      // The executor refuses a site job while one of the same kind runs, and the restore holds the site: that is this
      // job, sent again while the first send still runs (issue #238).
      if (extractKnownErrorCode(err) === "RESOURCE_LOCKED") {
        throw new ControlPlaneError(
          "OPERATION_AMBIGUOUS",
          "Restore outcome is unknown; recovery will settle job state.",
        );
      }
      return new ControlPlaneError(extractKnownErrorCode(err) ?? "INTERNAL_ERROR", RESTORE_FAILED_MSG);
    }
  }

  /** Runs E7 post-restore URL reconciliation; failures yield 'address_not_updated' without failing the restore. */
  async #runAddressStep(
    op: BackupOperationRef,
    ctx: RestoreContext | undefined,
  ): Promise<"address_not_updated" | null> {
    const db = this.dbClient.db;
    const [existingStep] = await db
      .select({ status: operationSteps.status })
      .from(operationSteps)
      .where(and(eq(operationSteps.operationId, op.id), eq(operationSteps.key, "update_address")))
      .limit(1);

    if (existingStep && isTerminalStepStatus(existingStep.status)) {
      return existingStep.status === "failed" ? "address_not_updated" : null;
    }

    const site: RestoreSiteRef | undefined =
      ctx?.site ?? (await this.#findRestoreSite(op.resourceId));

    const currentUrl = site?.siteUrl ?? null;
    if (!site || currentUrl === null || currentUrl.length === 0) {
      await this.parent.safeUpdateStep(
        op.id,
        "update_address",
        "skipped",
        ADDRESS_SKIPPED_MSG,
      );
      return null;
    }

    const previousSiteUrl =
      ctx !== undefined
        ? ctx.siteUrl
        : (
            await db
              .select({ siteUrl: siteBackups.siteUrl })
              .from(siteBackups)
              .where(eq(siteBackups.restoreOperationId, op.id))
              .limit(1)
          )[0]?.siteUrl ?? null;

    const previousUrl = previousSiteUrl ?? currentUrl;
    const job = site.type.addressJob(site, currentUrl, previousUrl);
    if (!job) {
      await this.parent.safeUpdateStep(op.id, "update_address", "skipped", ADDRESS_NOT_NEEDED_MSG);
      return null;
    }

    await renewOperationLease(db, op.id, SITE_STEP_LEASE_MS);
    await this.parent.safeUpdateStep(op.id, "update_address", "running", ADDRESS_RUNNING_MSG);

    let addressFailed = false;
    try {
      const siteExecutor = await this.#executorForOp(site.id, op.targetHostId);
      const serviceInstanceId =
        ctx?.serviceInstanceId ??
        (await resolveSiteFilesServiceId(db, siteExecutor, this.config, site));

      const urlResult = await siteExecutor.runSiteJob({
        jobId: `job_${op.id.replace(/^op_/, "")}_rurl`,
        kind: job.kind,
        siteId: site.id,
        organizationId: site.organizationId,
        serviceInstanceId,
        params: job.params,
        ...(job.secrets
          ? {
              resolvedSecrets: await resolveDecryptedSecretRefs(db, {
                organizationId: site.organizationId,
                siteId: site.id,
                secretRefs: job.secrets,
                masterKey: this.config.secretsMasterKey,
              }),
            }
          : {}),
      });
      if (urlResult.exitCode !== 0) {
        addressFailed = true;
      }
    } catch (err) {
      // R104: an unknown outcome is left to recovery, which sends the job again, and the step stays running (issue #272).
      // The error goes on as it is: an answer that could not be read counts towards the bound there.
      if (isAmbiguousError(err)) throw err;
      // The executor refuses a site job while one of the same kind runs, and the restore holds the site: that is this
      // job, sent again while the first send still runs (issue #254, as #238 for the password job). It is not a failure
      // of this send: the step stays running and recovery sends the job again once the first has ended.
      if (extractKnownErrorCode(err) === "RESOURCE_LOCKED") {
        throw new ControlPlaneError("OPERATION_AMBIGUOUS", "Address job outcome is unknown; recovery will settle job state.");
      }
      // Restore data is already on disk and DB; URL mismatch is non-fatal (E7).
      addressFailed = true;
    }

    if (addressFailed) {
      await this.parent.safeUpdateStep(op.id, "update_address", "failed", ADDRESS_FAILED_MSG);
      return "address_not_updated";
    }

    await this.parent.safeUpdateStep(op.id, "update_address", "succeeded", ADDRESS_DONE_MSG);
    return null;
  }

  /**
   * Best-effort cleanup of old host artifacts after a cross-host cutover has committed.
   * Refuses to purge when the old host is offline or shares the same executor instance as the target host.
   */
  async #purgeOldHostBestEffort(
    op: BackupOperationRef,
    previousHostId: string,
    targetHostId: string,
  ): Promise<boolean> {
    if (!this.parent.nodeRouter) {
      return false;
    }
    try {
      const [oldResolved, targetResolved] = await Promise.all([
        this.parent.nodeRouter
          .resolveHostExecutor(previousHostId, { requireAvailable: false })
          .catch(() => null),
        this.parent.nodeRouter
          .resolveHostExecutor(targetHostId, { requireAvailable: false })
          .catch(() => null),
      ]);
      if (
        !oldResolved ||
        !targetResolved ||
        !oldResolved.executor.isRuntimeAvailable ||
        oldResolved.executor === targetResolved.executor
      ) {
        return false;
      }

      const oldExecutor = oldResolved.executor;
      const db = this.dbClient.db;

      // 1. Reconcile SFTP on old host first so hp_sftp releases bind mounts to the old site volumes.
      if (this.parent.sftp) {
        await this.parent.sftp.ensureApplied(true, previousHostId);
      }

      // 2. Delete old service containers on the previous host.
      const services = await db
        .select({ id: serviceInstances.id })
        .from(serviceInstances)
        .where(eq(serviceInstances.siteId, op.resourceId));
      for (const svc of services) {
        await oldExecutor.deleteService(svc.id);
      }

      // 3. Drop primary and extra site databases on the previous host (matching SiteProvisioner.remove).
      const siteDbs = await listSiteDatabases(db, {
        organizationId: op.organizationId,
        siteId: op.resourceId,
      });
      for (const [i, siteDb] of siteDbs.entries()) {
        await oldExecutor.runSiteJob({
          jobId: `job_${op.id.replace(/^op_/, "")}_xdrop${String(i)}`,
          kind: "db.drop",
          siteId: op.resourceId,
          organizationId: op.organizationId,
          params: { dbName: siteDb.dbName, dbUser: siteDb.dbUser },
        });
      }
      try {
        await oldExecutor.siteDatabases({ siteId: op.resourceId, op: "dropAll" });
      } catch (err) {
        if ((err as { code?: unknown } | null)?.code !== "NOT_SUPPORTED") {
          throw err;
        }
      }

      // 4. Purge old site volumes, networks, and ingress routes on the previous host.
      await oldExecutor.purgeSite(op.resourceId);
      return true;
    } catch {
      return false;
    }
  }

  /** Atomically settles a running restore row and writes the single system finished audit event. */
  async #settleRestoreRowAndAudit(
    op: BackupOperationRef,
    outcome: "succeeded" | "failed",
    problem: BackupProblem | null,
    extraDetails?: Record<string, unknown>,
  ): Promise<void> {
    await this.dbClient.db.transaction(async (tx) => {
      const [row] = await tx
        .select({
          id: siteBackups.id,
          restoreStatus: siteBackups.restoreStatus,
        })
        .from(siteBackups)
        .where(eq(siteBackups.restoreOperationId, op.id))
        .for("update");

      // Write the finished audit only when this transition settles the running row (never twice).
      if (row?.restoreStatus !== "running") {
        return;
      }

      await settleSiteRestore(tx, op.id, { status: outcome, problem });
      const admin = await this.#isAdminRun(op.id, tx as unknown as HostingPanelDatabase);
      await appendAuditEvent(tx as unknown as HostingPanelDatabase, {
        actorId: null,
        actorType: "system",
        organizationId: op.organizationId,
        action: admin ? "admin.site.backups.restore.finished" : "site.backups.restore.finished",
        targetType: "site",
        targetId: op.resourceId,
        details: {
          operationId: op.id,
          backupId: row.id,
          outcome,
          problem,
          ...(extraDetails ?? {}),
        },
      });
    });
  }

  async #failRestoreStepsAndOp(
    operationId: string,
    stepMessage: string,
    errorCode: ErrorCode,
    errorMessage: string,
  ): Promise<void> {
    await this.#failRestoreSteps(operationId, stepMessage);
    await this.parent.failOperation(operationId, errorCode, errorMessage);
  }

  /** Fails the restore step and any step cut off while running; steps never begun are skipped. */
  async #failRestoreSteps(
    operationId: string,
    stepMessage: string,
    db: HostingPanelDatabase = this.dbClient.db,
  ): Promise<void> {
    const open = await db
      .select({ key: operationSteps.key, status: operationSteps.status })
      .from(operationSteps)
      .where(eq(operationSteps.operationId, operationId))
      .orderBy(asc(operationSteps.id));
    for (const step of open) {
      if (isTerminalStepStatus(step.status)) continue;
      const failed = step.key === "restore" || step.status === "running";
      await this.parent.safeUpdateStep(
        operationId,
        step.key,
        failed ? "failed" : "skipped",
        failed ? stepMessage : NOT_FINISHED_MSG,
        db,
      );
    }
  }

  /** An administrator's run is the one queued with a provision_database step. */
  async #isAdminRun(operationId: string, db: HostingPanelDatabase = this.dbClient.db): Promise<boolean> {
    const [step] = await db
      .select({ id: operationSteps.id })
      .from(operationSteps)
      .where(and(eq(operationSteps.operationId, operationId), eq(operationSteps.key, "provision_database")))
      .limit(1);
    return step !== undefined;
  }

  /** R119: asks what exists and always ensures the site database and user; returns createVolume. A known failure settles restore_prepare_failed. */
  async #runProvisionStep(
    op: BackupOperationRef,
    site: RestoreSiteRef,
    serviceInstanceId: string,
    executor?: DockerExecutorPort,
  ): Promise<boolean> {
    const db = this.dbClient.db;
    await this.parent.safeUpdateStep(op.id, "provision_database", "running", DB_RUNNING_MSG);
    await renewOperationLease(db, op.id, SITE_STEP_LEASE_MS);
    let createVolume: boolean;
    try {
      const siteExecutor = executor ?? (await this.#executorForOp(site.id, op.targetHostId));
      const state = await siteExecutor.backups({
        action: "siteState",
        siteId: site.id,
        serviceInstanceId,
        siteType: siteTypeOf(site),
      });
      createVolume = !state.filesVolume;
      if (!site.type.definition.database) {
        await this.parent.safeUpdateStep(op.id, "provision_database", "skipped", DB_SKIPPED_MSG);
        return createVolume;
      }
      const [siteDb] = await listSiteDatabases(db, {
        organizationId: site.organizationId,
        siteId: site.id,
      });
      if (!siteDb) {
        throw new ControlPlaneError("NOT_FOUND", DB_FAILED_MSG);
      }
      const res = await siteExecutor.runSiteJob({
        jobId: `job_${op.id.replace(/^op_/, "")}_rdb`,
        kind: "db.provision",
        siteId: site.id,
        organizationId: site.organizationId,
        params: { dbName: siteDb.dbName, dbUser: siteDb.dbUser },
        resolvedSecrets: await resolveDecryptedSecretRefs(db, {
          organizationId: site.organizationId,
          siteId: site.id,
          secretRefs: { HP_DB_PASSWORD: "SITE_DB_PASSWORD" },
          masterKey: this.config.secretsMasterKey,
        }),
      });
      if (res.exitCode !== 0) {
        throw new ControlPlaneError("INTERNAL_ERROR", DB_FAILED_MSG);
      }
    } catch (err) {
      if (isAmbiguousError(err)) throw err;
      const code = extractKnownErrorCode(err) ?? "INTERNAL_ERROR";
      const message = code === "NODE_TUNNEL_OFFLINE" ? REMOTE_SITE_UNAVAILABLE_MSG : DB_FAILED_MSG;
      await this.parent.safeUpdateStep(op.id, "provision_database", "failed", message);
      await this.parent.safeUpdateStep(op.id, "restore", "skipped", NOT_FINISHED_MSG);
      await this.#settleRestoreRowAndAudit(op, "failed", "restore_prepare_failed");
      await this.#failRestoreStepsAndOp(op.id, message, code, message);
      throw new BackupSettledFailure(new ControlPlaneError(code, message));
    }
    await this.parent.safeUpdateStep(op.id, "provision_database", "succeeded", DB_DONE_MSG);
    return createVolume;
  }

  /**
   * CP-01: asks again right before deploying and deploys only when nothing runs; never installs or restarts. A deploy of
   * the service that still runs in the executor counts as running, container or not (#459).
   */
  async #runStartSite(
    op: BackupOperationRef,
    ctx: RestoreContext | undefined,
  ): Promise<ControlPlaneError | null> {
    const db = this.dbClient.db;
    const [existing] = await db
      .select({ status: operationSteps.status, message: operationSteps.message })
      .from(operationSteps)
      .where(and(eq(operationSteps.operationId, op.id), eq(operationSteps.key, "start_site")))
      .limit(1);
    if (existing && isTerminalStepStatus(existing.status)) {
      if (existing.status !== "failed") return null;
      // The step was written before the operation was failed (#99): a full range of network addresses keeps its words.
      const rangeFull = networkRangeFullFailureOfText(existing.message);
      return rangeFull ? new ControlPlaneError(rangeFull.code, rangeFull.text) : new ControlPlaneError("INTERNAL_ERROR", START_FAILED_MSG);
    }

    await renewOperationLease(db, op.id, SITE_STEP_LEASE_MS);
    await this.parent.safeUpdateStep(op.id, "start_site", "running", START_RUNNING_MSG);
    try {
      const site = ctx?.site ?? (await this.#findRestoreSite(op.resourceId));
      if (!site) {
        throw new ControlPlaneError("NOT_FOUND", "Site not found for restore");
      }
      const siteExecutor = await this.#executorForOp(site.id, op.targetHostId);
      const serviceInstanceId =
        ctx?.serviceInstanceId ??
        (await resolveSiteFilesServiceId(db, siteExecutor, this.config, site));
      const [svc] = await db
        .select({ desiredStatus: serviceInstances.desiredStatus })
        .from(serviceInstances)
        .where(eq(serviceInstances.id, serviceInstanceId))
        .limit(1);
      if (svc?.desiredStatus === "stopped") {
        await this.parent.safeUpdateStep(op.id, "start_site", "skipped", START_STOPPED_MSG);
        return null;
      }
      // A deploy whose answer was lost may still pull and build: until it ends there is no container to see, and the
      // question below would send the deploy again under it (#459). Read before it, so a deploy that ends in between
      // is seen by it.
      if ((await siteExecutor.getObservedState(serviceInstanceId))?.changing === true) {
        throw new StartStillRunning();
      }
      const state = await siteExecutor.backups({
        action: "siteState",
        siteId: site.id,
        serviceInstanceId,
        siteType: siteTypeOf(site),
      });
      if (state.container) {
        await this.parent.safeUpdateStep(op.id, "start_site", "skipped", START_SKIPPED_MSG);
        return null;
      }
      const spec = await buildApprovedServiceSpec(db, this.config, {
        organizationId: site.organizationId,
        serviceInstanceId,
      });
      await recordDeployedState(db, siteExecutor, spec, await siteExecutor.deployService(spec));
      await db.update(sites).set({ status: "ready", updatedAt: new Date() }).where(eq(sites.id, site.id));
    } catch (err) {
      // R104: an unknown outcome is left to recovery, which asks again before any deploy.
      if (isAmbiguousError(err)) throw err;
      // A full range of network addresses is the administrator's to fix, and the page says so (#99).
      const rangeFull = networkRangeFullFailure(err);
      const text = rangeFull?.text ?? START_FAILED_MSG;
      await this.parent.safeUpdateStep(op.id, "start_site", "failed", text);
      await db.update(sites).set({ status: "degraded", updatedAt: new Date() }).where(eq(sites.id, op.resourceId));
      return new ControlPlaneError(rangeFull?.code ?? extractKnownErrorCode(err) ?? "INTERNAL_ERROR", text);
    }
    await this.parent.safeUpdateStep(op.id, "start_site", "succeeded", START_DONE_MSG);
    return null;
  }

  /** Re-applies file access after a restore; a failure is noted on the step only. */
  async #runSftpStep(op: BackupOperationRef): Promise<void> {
    const sftp = this.parent.sftp;
    if (!sftp) {
      await this.parent.safeUpdateStep(op.id, "sftp", "skipped", SFTP_SKIPPED_MSG);
      return;
    }
    await this.parent.safeUpdateStep(op.id, "sftp", "running", SFTP_RUNNING_MSG);
    try {
      const siteHost = await findSiteHostInfo(this.dbClient.db, op.resourceId);
      await sftp.ensureApplied(true, op.targetHostId ?? siteHost?.hostId ?? undefined);
    } catch {
      await this.parent.safeUpdateStep(op.id, "sftp", "failed", SFTP_FAILED_MSG);
      return;
    }
    await this.parent.safeUpdateStep(op.id, "sftp", "succeeded", SFTP_DONE_MSG);
  }

  /** Aborts without touching any superseded/missing row if restore_status is no longer running. */
  async #ensureRestoreRowStillRunning(
    operationId: string,
  ): Promise<{
    id: string;
    snapshotId: string | null;
    siteUrl: string | null;
    restoreTargetId: string | null;
    restoreSourceHostId: string | null;
  }> {
    const [row] = await this.dbClient.db
      .select({
        id: siteBackups.id,
        restoreStatus: siteBackups.restoreStatus,
        restoreTargetId: siteBackups.restoreTargetId,
        restoreSourceHostId: siteBackups.restoreSourceHostId,
        snapshotId: siteBackups.snapshotId,
        siteUrl: siteBackups.siteUrl,
      })
      .from(siteBackups)
      .where(eq(siteBackups.restoreOperationId, operationId))
      .limit(1);

    if (!row || row.restoreStatus !== "running") {
      const err = new ControlPlaneError("OPERATION_INTERRUPTED", RESTORE_INTERRUPTED_MSG);
      await this.#failRestoreStepsAndOp(operationId, RESTORE_INTERRUPTED_MSG, err.code, err.message);
      throw new BackupSettledFailure(err);
    }

    return row;
  }

  /** Aborts without touching any superseded/missing row if archive_status is no longer preparing. */
  async #ensureArchiveRowPreparing(
    operationId: string,
  ): Promise<{ id: string; snapshotId: string | null; archiveTargetId: string | null }> {
    const [row] = await this.dbClient.db
      .select({
        id: siteBackups.id,
        archiveStatus: siteBackups.archiveStatus,
        archiveTargetId: siteBackups.archiveTargetId,
        snapshotId: siteBackups.snapshotId,
      })
      .from(siteBackups)
      .where(eq(siteBackups.archiveOperationId, operationId))
      .limit(1);

    if (!row || row.archiveStatus !== "preparing") {
      const err = new ControlPlaneError("OPERATION_INTERRUPTED", ARCHIVE_INTERRUPTED_MSG);
      await this.parent.safeUpdateStep(operationId, "prepare", "failed", ARCHIVE_INTERRUPTED_MSG);
      await this.parent.failOperation(operationId, err.code, err.message);
      throw new BackupSettledFailure(err);
    }

    return row;
  }

  /**
   * Where the selected copy lives. A null id is a request queued by an older release: the legacy S3 target.
   * Archived and disabled targets still resolve, so history stays restorable.
   */
  async #dispatchTargetOf(targetId: string | null): Promise<DispatchTarget | null> {
    const db = this.dbClient.db;
    return targetId === null
      ? getBackupTarget(db, this.config.secretsMasterKey)
      : resolveDispatchTarget(db, this.config.secretsMasterKey, targetId);
  }

  /** The selected copy's snapshot and key metadata; the row's own snapshot (legacy host key) when targetId is null. */
  async #selectedCopyOf(
    row: { id: string; snapshotId: string | null },
    targetId: string | null,
  ): Promise<{
    readonly snapshotId: string;
    readonly backupKeyVersion: number | null;
    readonly backupKeyOrganizationId: string | null;
  } | null> {
    if (targetId === null) {
      return row.snapshotId
        ? {
            snapshotId: row.snapshotId,
            backupKeyVersion: null,
            backupKeyOrganizationId: null,
          }
        : null;
    }
    const copies = await listSiteBackupCopies(this.dbClient.db, [row.id]);
    const copy = copies.get(row.id)?.find((c) => c.targetId === targetId && c.status === "succeeded");
    if (!copy?.snapshotId) {
      return null;
    }
    return {
      snapshotId: copy.snapshotId,
      backupKeyVersion: copy.backupKeyVersion,
      backupKeyOrganizationId: copy.backupKeyOrganizationId,
    };
  }

  async #findRestoreSite(siteId: string): Promise<RestoreSiteRef | undefined> {
    const [site] = await this.dbClient.db
      .select({
        id: sites.id,
        organizationId: sites.organizationId,
        status: sites.status,
        siteUrl: sites.siteUrl,
        phpVersion: sites.phpVersion,
        siteType: sites.siteType,
      })
      .from(sites)
      .where(eq(sites.id, siteId))
      .limit(1);
    // The resolver alone decides: a type it does not give back is not a managed site.
    const type = site ? this.resolveSiteType(site.siteType) : null;
    if (!site || !type) return undefined;
    return { ...site, type };
  }
}

/** The key the executor gets: the resolved type's own key. */
const siteTypeOf = (site: RestoreSiteRef): SiteTypeKey => site.type.definition.key as SiteTypeKey;
