import { archiveObject, resolveCopy } from "./owner-archives.js";
import {
  backupTargets, beginBackupStage, hasBackupStage, finishBackupStage, stagedBackupReady, claimBackupTransfer,
  completeBackupTransfer, settlePanelBackupCopy, type PanelCopyRow,
} from "@hosting-panel/database";
import { resolveDispatchTarget } from "./cloud-connections.js";
import { targetRetention } from "./target-schedule.js";
import { Inject, Injectable, Logger, Optional } from "@nestjs/common";
import {
  BACKUP_FAILURE_CLASSES,
  DEFAULT_BACKUP_RETENTION_DAYS,
  ERROR_CODES,
  isIpcNonceRefusal,
  siteTypeKeyOf,
  type BackupJobStatus,
  type BackupKind,
  type BackupProblem,
  type BackupRepoKeyScope,
  type BackupsIpcRequest,
  type ErrorCode,
} from "@hosting-panel/contracts";
import {
  and,
  appendAuditEvent,
  asc,
  backupPolicies,
  deleteEmptySiteBackups,
  deleteSiteBackupCopies,
  eq,
  getPolicy,
  isNull,
  listRetentionCopies,
  listSiteBackupCopies,
  listSiteBackups,
  listTargetsWithCopiesForSite,
  operationSteps,
  operations,
  renewOperationLease,
  repairLegacyBackupCopies,
  setSiteBackupCopyKeyMetadata,
  settleOperation,
  settleSiteBackup,
  settleSiteBackupAggregate,
  settleSiteBackupCopy,
  siteBackups,
  sites,
  touchSiteLastWarmSyncAt,
  updateOperationStepTransactional,
  type CopyRow,
  type CopySettlement,
  type DatabaseClient,
  type HostingPanelDatabase,
} from "@hosting-panel/database";
import {
  BACKUP_RESTORE_FETCH_TIMEOUT_MS,
  BACKUP_RESTORE_FILES_TIMEOUT_MS,
  BACKUP_RESTORE_FINISH_TIMEOUT_MS,
  BACKUP_RESTORE_PREPARE_TIMEOUT_MS,
  BACKUP_RESTORE_SWITCH_TIMEOUT_MS,
  PULL_TIMEOUT_MS,
} from "@hosting-panel/docker-executor";
import type { DockerExecutorPort } from "@hosting-panel/executor-contracts";
import { ControlPlaneError } from "../common/control-plane.error.js";
import { TenantBackupKeysService } from "../ha/tenant-backup-keys.service.js";
import { NodeRouterService } from "../nodes/node-router.service.js";
import {
  RECOVERY_UNCONFIRMED_TEXT,
  closeUnconfirmedOperation,
  type RecoveryGiveUp,
  type RecoveryOutcome,
  type RecoveryReadBound,
} from "../runtime/recovery-read-bound.js";
import { resolveSiteFilesServiceId } from "../sites/site-files.service.js";
import { SiteSftpService } from "../sites/site-sftp.service.js";
import {
  CONTROL_PLANE_CONFIG_TOKEN,
  DATABASE_CLIENT_TOKEN,
  DOCKER_EXECUTOR_TOKEN,
  type ControlPlaneRuntimeConfig,
} from "../tokens.js";
import { selectExpired, type RetentionRow } from "./backup-retention.js";
import { PanelBackupApplier } from "./panel-backup-applier.js";
import { SiteRestoreApplier } from "./site-restore-applier.js";

export const BACKUP_LEASE_MS = 120_000;
export const BACKUP_POLL_MS = 5_000;
export const BACKUP_POLL_GIVE_UP_MS = 120_000;
/**
 * R120: past the summed executor limits of a backup (backup-jobs.ts repo+dump+upload+forget ≈ 3h31m). A restore has
 * its own, longer deadline: SITE_RESTORE_POLL_DEADLINE_MS.
 */
export const BACKUP_POLL_DEADLINE_MS = 6 * 3_600_000;
/**
 * R120 for a restore: the sum of the executor limits when every step takes its whole limit (3 image pulls, the
 * volume owner step and prepare under the prepare limit, the dumps and the files fetched, the gate and the switch
 * under the switch limit, files, finish = 6h47m), plus one hour, up to a whole hour. The clean-up of a same-site
 * undo_incomplete leftover is not in it: the executor answers the restore's result before it (issue #236).
 */
const HOUR_MS = 3_600_000;
export const SITE_RESTORE_POLL_DEADLINE_MS =
  Math.ceil(
    (3 * PULL_TIMEOUT_MS +
      2 * BACKUP_RESTORE_PREPARE_TIMEOUT_MS +
      2 * BACKUP_RESTORE_FETCH_TIMEOUT_MS +
      2 * BACKUP_RESTORE_SWITCH_TIMEOUT_MS +
      BACKUP_RESTORE_FILES_TIMEOUT_MS +
      BACKUP_RESTORE_FINISH_TIMEOUT_MS +
      HOUR_MS) /
      HOUR_MS,
  ) * HOUR_MS;
export const SITE_BACKUPS_INTERRUPTED = "This backup was interrupted before it finished.";
export const REMOTE_SITE_UNAVAILABLE_MSG =
  "The server hosting this site is temporarily unavailable.";
/**
 * The executor runs two backup jobs at a time for the whole server: the nightly clean-ups of applications and the
 * backups and restores customers ask for can hold both. A nightly copy (of a site, or of the panel) refused as busy is
 * asked again this often, under the same operation, so its night keeps its one backup (ADR-0038)...
 */
export const BACKUP_BUSY_RETRY_MS = 60_000;
/**
 * ...for at most this long after the first refusal of the night's one wait, then the refusal stands like any other. The
 * nightly backups of the sites and the panel copy of a run share it, every destination included: the backup lane, where
 * a backup, a restore or a download a person asks for waits its turn, is held at most this long a night.
 */
export const BACKUP_BUSY_WAIT_MS = 15 * 60_000;

/** A wait for a free job slot of the executor: its end is set by its first refusal. */
export interface BusyWait {
  until: number | null;
}

export type BackupOperationRef = Pick<
  typeof operations.$inferSelect,
  "id" | "organizationId" | "kind" | "resourceId"
> & {
  readonly targetHostId?: string | null;
};

const ERROR_CODE_SET: ReadonlySet<string> = new Set(ERROR_CODES);
const FAILURE_CLASS_SET: ReadonlySet<string> = new Set(BACKUP_FAILURE_CLASSES);
const MAX_FORGET_BATCH = 100;
/** Job ids -forget and -forget-t2 … -forget-t9 (BACKUP_JOB_ID_PATTERN). */
const MAX_RETENTION_TARGETS = 9;

/** Accepts only known executor failure classes, falling back to 'other'. @internal */
export function normalizeBackupProblem(failure: unknown): BackupProblem {
  return typeof failure === "string" && FAILURE_CLASS_SET.has(failure)
    ? (failure as BackupProblem)
    : "other";
}

interface CopyFailure {
  readonly code: ErrorCode;
  readonly message: string;
  readonly stepMessage: string;
}

const INTERRUPTED_FAILURE: CopyFailure = {
  code: "OPERATION_INTERRUPTED",
  message: SITE_BACKUPS_INTERRUPTED,
  stepMessage: SITE_BACKUPS_INTERRUPTED,
};

/** @internal */
export class BackupSettledFailure extends Error {
  public constructor(public readonly causeError: ControlPlaneError) {
    super(causeError.message);
  }
}

/** @internal */
export function isTerminalStepStatus(status: string): boolean {
  return (
    status === "succeeded" ||
    status === "failed" ||
    status === "cancelled" ||
    status === "skipped"
  );
}

/** @internal */
export function isAmbiguousError(err: unknown): boolean {
  if (err instanceof ControlPlaneError && err.code === "OPERATION_AMBIGUOUS") {
    return true;
  }
  if (typeof err !== "object" || err === null) {
    return false;
  }
  const obj = err as { code?: unknown; ambiguousOutcome?: unknown };
  return obj.code === "OPERATION_AMBIGUOUS" || obj.ambiguousOutcome === true;
}

/** @internal */
export function extractKnownErrorCode(err: unknown): ErrorCode | null {
  if (typeof err !== "object" || err === null || !("code" in err)) {
    return null;
  }
  // A nonce the executor refused is its answer to the API's own call (nothing was done), not a key used twice.
  if (isIpcNonceRefusal(err)) {
    return "DOCKER_ENGINE_UNAVAILABLE";
  }
  const candidate = (err as { code?: unknown }).code;
  return typeof candidate === "string" && ERROR_CODE_SET.has(candidate)
    ? (candidate as ErrorCode)
    : null;
}

/**
 * The resource side of closing a site backup whose copy job nobody could read (issues #183 and #201), inside the caller's
 * transaction: each copy still running fails as interrupted, as for a job the executor no longer knows, and the row
 * settles from its copies, so a copy saved before stays restorable. The worker's give-up and the break-glass unlock both
 * close with this.
 */
export async function writeSiteBackupUnconfirmed(tx: HostingPanelDatabase, backupId: string): Promise<void> {
  const copies = (await listSiteBackupCopies(tx, [backupId])).get(backupId) ?? [];
  for (const copy of copies.filter((c) => c.status === "running")) {
    await settleSiteBackupCopy(tx, copy.id, { status: "failed", problem: "interrupted" });
  }
  await settleSiteBackupAggregate(tx, backupId);
}

/** Close the operation's unfinished copies and cover legacy backups without a copy ledger. */
export async function closeInterruptedSiteBackup(tx: HostingPanelDatabase, operationId: string): Promise<void> {
  const [backup] = await tx.select({ id: siteBackups.id }).from(siteBackups).where(eq(siteBackups.operationId, operationId)).limit(1);
  if (!backup) return;
  await writeSiteBackupUnconfirmed(tx, backup.id);
  await settleSiteBackup(tx, operationId, { status: "failed", problem: "interrupted" });
}

/**
 * Moves one step of an operation, only when it exists and has not ended. The plain form of `safeUpdateStep`, for the
 * closings that run inside a transaction without an applier (the site import's, which the break-glass unlock also
 * runs).
 */
export async function updateOpenStep(
  db: HostingPanelDatabase,
  operationId: string,
  stepKey: string,
  status: "running" | "succeeded" | "failed" | "skipped" | "unknown",
  message: string,
): Promise<void> {
  const [existing] = await db
    .select({ status: operationSteps.status })
    .from(operationSteps)
    .where(and(eq(operationSteps.operationId, operationId), eq(operationSteps.key, stepKey)))
    .limit(1);
  if (!existing || isTerminalStepStatus(existing.status)) return;
  await updateOperationStepTransactional(db, operationId, stepKey, status, message);
}

/**
 * What a step says when the executor answered the call open in it and the answer could not be read (issue #429). It is
 * the one record that tells that case from an answer that never came: the worker moves a step still running to
 * unknown with its own sentence, and leaves a step that is already unknown as it is. A recovery that reads this
 * sentence knows the call has ended, so nothing of it can still run, and it does not wait for the job's time.
 */
export const STEP_ANSWER_UNREADABLE_TEXT = "The site tools answered, but the answer could not be read. The result is being checked.";

/** Executes and recovers site backup and prune operations against the executor. */
@Injectable()
export class SiteBackupsApplier {
  readonly #logger = new Logger(SiteBackupsApplier.name);
  readonly #restore: SiteRestoreApplier;
  public leaseMs = BACKUP_LEASE_MS;
  public pollMs = BACKUP_POLL_MS;
  public pollGiveUpMs = BACKUP_POLL_GIVE_UP_MS;
  public pollDeadlineMs = BACKUP_POLL_DEADLINE_MS;
  public restoreDeadlineMs = SITE_RESTORE_POLL_DEADLINE_MS;
  public busyRetryMs = BACKUP_BUSY_RETRY_MS;
  public busyWaitMs = BACKUP_BUSY_WAIT_MS;
  /** The wait the nightly backups of the sites and the panel copy share, and the run (its date) it belongs to. */
  #nightlyWait: { run: string | null; wait: BusyWait } | null = null;
  public readonly sftp: SiteSftpService | null;
  public readonly panel: PanelBackupApplier;

  public constructor(
    @Inject(DATABASE_CLIENT_TOKEN) private readonly dbClient: DatabaseClient,
    @Inject(DOCKER_EXECUTOR_TOKEN) private readonly dockerExecutor: DockerExecutorPort,
    @Inject(CONTROL_PLANE_CONFIG_TOKEN) private readonly config: ControlPlaneRuntimeConfig,
    @Optional() @Inject(SiteSftpService) sftp?: SiteSftpService,
    @Optional() @Inject(NodeRouterService) public readonly nodeRouter?: NodeRouterService,
    @Optional() @Inject(TenantBackupKeysService) private readonly tenantBackupKeys?: TenantBackupKeysService,
  ) {
    this.sftp = sftp ?? null;
    this.#restore = new SiteRestoreApplier(this, dbClient, dockerExecutor, config);
    this.panel = new PanelBackupApplier(this, dbClient, dockerExecutor, config);
  }

  /**
   * @internal Resolves the transient per-tenant encryption key and repository scope for a backup copy.
   * Returns null for legacy host-key copies (metadata columns null). Fails closed when a copy carries
   * per-tenant key metadata and TenantBackupKeysService is unavailable.
   */
  public async resolveTenantKeyForCopy(
    copy: {
      readonly backupKeyVersion: number | null;
      readonly backupKeyOrganizationId: string | null;
    },
    options?: { readonly allowDeletedOrganization?: boolean },
  ): Promise<{ readonly backupKeyOverride: string; readonly repoKeyScope: BackupRepoKeyScope } | null> {
    if (copy.backupKeyVersion === null || copy.backupKeyOrganizationId === null) {
      return null;
    }
    if (!this.tenantBackupKeys) {
      throw new ControlPlaneError(
        "INTERNAL_ERROR",
        "Backup encryption key service is unavailable.",
        {
          details: [
            {
              message: "Backup encryption key service is unavailable.",
              reason: "key_file_missing",
            },
          ],
        },
      );
    }
    const rec = await this.tenantBackupKeys.resolveDecryptedTenantBackupKeyByVersion(
      copy.backupKeyOrganizationId,
      copy.backupKeyVersion,
      options,
    );
    return {
      backupKeyOverride: rec.backupKey,
      repoKeyScope: {
        organizationId: copy.backupKeyOrganizationId,
        keyVersion: copy.backupKeyVersion,
      },
    };
  }

  /** @internal Resolves the executor that owns the given site (local fallback when no nodeRouter is wired or site is local). */
  public async executorForSite(
    siteId: string,
    options?: { readonly requireAvailable?: boolean },
    fallbackHostId?: string | null,
    localFallback: DockerExecutorPort = this.dockerExecutor,
  ): Promise<DockerExecutorPort> {
    if (!this.nodeRouter) {
      return localFallback;
    }
    const resolved = await this.nodeRouter.getExecutorForSite(siteId, options);
    if (resolved.hostId !== null || !fallbackHostId) {
      return resolved.isRemote ? resolved.executor : localFallback;
    }
    const fallbackResolved = await this.nodeRouter.resolveHostExecutor(fallbackHostId, options);
    return fallbackResolved.isRemote ? fallbackResolved.executor : localFallback;
  }

  /** Applies one queued backup, prune, restore, archive download, or panel copy operation. */
  public async apply(op: BackupOperationRef): Promise<void> {
    if (op.kind === "site.backups.restore" || op.kind === "site.backups.download") {
      await this.#restore.apply(op);
      return;
    }
    if (op.kind === "site.backups.create") {
      await this.#applyCreate(op);
      return;
    }
    if (op.kind === "site.backups.prune") {
      await this.#applyPrune(op);
      return;
    }
    if (op.kind === "panel.backups.create") {
      await this.panel.apply(op);
      return;
    }
    throw new ControlPlaneError("NOT_SUPPORTED", `Unsupported backup operation kind '${op.kind}'`);
  }

  /**
   * Reconciles an expired backup, prune, restore, or download operation without blindly replaying mutations. `reads`
   * bounds a status read that keeps failing (issue #183): without it such a read waits for ever.
   */
  public async recover(op: BackupOperationRef, reads?: RecoveryReadBound): Promise<RecoveryOutcome> {
    if (op.kind === "site.backups.restore" || op.kind === "site.backups.download") {
      return this.#restore.recover(op, reads);
    }
    if (op.kind === "panel.backups.create") {
      return this.panel.recover(op, reads);
    }
    const db = this.dbClient.db;
    const steps = await db
      .select()
      .from(operationSteps)
      .where(eq(operationSteps.operationId, op.id))
      .orderBy(asc(operationSteps.id));

    const backupStep = steps.find((step) => step.key === "backup");
    const retentionStep = steps.find((step) => step.key === "retention");

    if (op.kind === "site.backups.prune" || backupStep?.status === "succeeded") {
      if (retentionStep && !isTerminalStepStatus(retentionStep.status)) {
        await updateOperationStepTransactional(
          db,
          op.id,
          "retention",
          "succeeded",
          "Will retry next night",
        );
      }
      if (op.kind === "site.backups.create") {
        await this.#touchWarmSyncIfSucceeded({ operationId: op.id });
      }
      await this.succeedOperation(op.id);
      return "settled";
    }

    const settled = await this.#settleBackupJob(op.id, reads ?? null);
    if (settled === "pending" || settled === "unconfirmed") {
      return settled;
    }
    if (settled === "succeeded") {
      await this.succeedOperation(op.id);
    } else {
      await this.failOperation(op.id, settled.code, settled.message);
    }
    return "settled";
  }

  /**
   * Settles the copies, the backup row and the steps of an interrupted backup; the error is what the operation fails
   * with. Reads executor status per open copy job id and never starts anything (BKP-14): a copy whose job the
   * executor does not know (never started, or lost) fails as interrupted.
   */
  public async settleBackupJob(opId: string): Promise<"pending" | "succeeded" | ControlPlaneError> {
    const settled = await this.#settleBackupJob(opId, null);
    return settled === "unconfirmed" ? "pending" : settled;
  }

  /**
   * The same, for a recovery with a bound on its reads (issue #199): a copy whose status cannot be read for the whole
   * bound closes as #183 closes it and answers "unconfirmed", the operation closed with it. `alsoClose` writes what the
   * caller's own end needs in that same transaction (an import's end, its steps); it runs only then.
   */
  public async settleBackupJobWithin(
    opId: string,
    reads: RecoveryReadBound,
    alsoClose: (tx: HostingPanelDatabase) => Promise<void>,
  ): Promise<"pending" | "succeeded" | "unconfirmed" | ControlPlaneError> {
    return this.#settleBackupJob(opId, reads, alsoClose);
  }

  async #settleBackupJob(
    opId: string,
    reads: RecoveryReadBound | null,
    alsoClose?: (tx: HostingPanelDatabase) => Promise<void>,
  ): Promise<"pending" | "succeeded" | "unconfirmed" | ControlPlaneError> {
    const db = this.dbClient.db;
    const [backup] = await db
      .select({ id: siteBackups.id })
      .from(siteBackups)
      .where(eq(siteBackups.operationId, opId))
      .limit(1);
    const [op] = await db
      .select({
        organizationId: operations.organizationId,
        kind: operations.kind,
        resourceId: operations.resourceId,
        targetHostId: operations.targetHostId,
      })
      .from(operations)
      .where(eq(operations.id, opId))
      .limit(1);
    const copies = backup ? await this.#copiesOf(backup.id) : [];
    if (!backup || !op || copies.length === 0) {
      await settleSiteBackup(db, opId, { status: "failed", problem: "interrupted" });
      await this.#failSteps(opId, SITE_BACKUPS_INTERRUPTED);
      return new ControlPlaneError("OPERATION_INTERRUPTED", SITE_BACKUPS_INTERRUPTED);
    }

    let interrupted = false;
    let settledHere = false;
    // Copies run one after another: each gets its own deadline, counted from when the previous one finished.
    let copyStart: Date | null = null;
    for (const copy of copies) {
      if (copy.status !== "running") {
        copyStart = copy.finishedAt ?? copyStart;
        continue;
      }
      let statusRes: BackupJobStatus;
      try {
        const siteExecutor = await this.executorForSite(op.resourceId, undefined, op.targetHostId);
        if (await stagedBackupReady(db, copy.id)) {
          if (!await this.deliverStage({ ...op, id: opId }, copy, siteExecutor)) return "pending";
          settledHere = true;
          continue;
        }
        statusRes = await siteExecutor.backups({ action: "status", jobId: copy.jobId ?? opId });
      } catch (err) {
        const giveUp = reads?.failed(opId, err) ?? null;
        return giveUp === null ? "pending" : this.#unconfirmed(opId, backup.id, giveUp, alsoClose);
      }
      reads?.answered(opId);
      if (statusRes.state === "running") {
        if (!(await this.isPastPollDeadline(opId, copyStart ?? undefined))) {
          return "pending";
        }
        statusRes = { ...statusRes, state: "failed", failure: "timeout" };
      }
      if (await hasBackupStage(db, copy.id)) {
        const snapshot = statusRes.state === "succeeded" ? statusRes.snapshot?.snapshotId : null;
        await finishBackupStage(db, copy.id, snapshot ?? null);
        if (snapshot) return "pending";
        if (statusRes.state === "succeeded") statusRes = { ...statusRes, state: "failed", failure: null };
      }
      const outcome = this.#copyOutcome(statusRes);
      interrupted ||= outcome.interrupted;
      await this.#settleCopy(op, backup.id, copy, outcome.settlement);
      settledHere = true;
      copyStart = new Date();
    }

    const aggregate = await settleSiteBackupAggregate(db, backup.id);
    if (aggregate === "partial" && settledHere) {
      await this.#audit(op, "site.backups.partial", { backupId: backup.id });
    }
    const settled = (await listSiteBackupCopies(db, [backup.id])).get(backup.id) ?? [];
    if (aggregate === "succeeded" || (aggregate === "partial" && op.kind === "site.backups.create")) {
      if (aggregate === "succeeded" && op.kind === "site.backups.create") {
        await this.#touchWarmSyncIfSucceeded({ backupId: backup.id });
      }
      await this.safeUpdateStep(opId, "backup", "succeeded", "Backup uploaded");
      await this.safeUpdateStep(opId, "retention", "skipped", "Skipped after recovery; will run next night");
      return "succeeded";
    }
    const failedCopy = settled.find((c) => c.status !== "succeeded");
    const problem = failedCopy?.problem ?? "other";
    await this.#failSteps(opId, interrupted ? SITE_BACKUPS_INTERRUPTED : "Backup did not finish");
    if (interrupted) {
      return new ControlPlaneError("OPERATION_INTERRUPTED", SITE_BACKUPS_INTERRUPTED);
    }
    return new ControlPlaneError(
      problem === "unreachable" ? "DOCKER_ENGINE_UNAVAILABLE" : "INTERNAL_ERROR",
      "Backup did not finish.",
    );
  }

  /**
   * Closes a backup whose copy job could not be read for the whole bound (issue #183). Each copy still running fails as
   * interrupted, as a job the executor no longer knows does, and the row settles from its copies: a copy saved before
   * stays restorable. The operation fails as not confirmed, never succeeded, since a job may still run. One audit row,
   * none per copy. The released `site:<id>` lock lets another backup, restore or download of the site be asked: the
   * executor refuses each (RESOURCE_LOCKED) while the old job runs. The break-glass unlock closes the copies the same way
   * (issue #201), so a closing that finds the operation unlocked meanwhile writes nothing.
   */
  async #unconfirmed(
    opId: string,
    backupId: string,
    giveUp: RecoveryGiveUp,
    alsoClose?: (tx: HostingPanelDatabase) => Promise<void>,
  ): Promise<"pending" | "unconfirmed"> {
    const closed = await closeUnconfirmedOperation(this.dbClient.db, opId, giveUp, async (tx) => {
      await writeSiteBackupUnconfirmed(tx, backupId);
      await this.#failSteps(opId, RECOVERY_UNCONFIRMED_TEXT, tx);
      await alsoClose?.(tx);
    });
    return closed ? "unconfirmed" : "pending";
  }

  /**
   * The copies of a backup. A row an older release wrote has none: it is given its legacy-target copy here, as the boot
   * repair does, so an operation in flight across a rollback still runs and recovers.
   */
  async #copiesOf(backupId: string): Promise<CopyRow[]> {
    const db = this.dbClient.db;
    const read = async () => (await listSiteBackupCopies(db, [backupId])).get(backupId) ?? [];
    const copies = await read();
    if (copies.length > 0) {
      return copies;
    }
    await repairLegacyBackupCopies(db);
    return read();
  }

  /** Send a completed stage once, then inspect only the persisted attempt after a lost reply. */
  public async deliverStage(op: BackupOperationRef, copy: CopyRow | PanelCopyRow, executor: DockerExecutorPort): Promise<boolean> {
    const db = this.dbClient.db;
    const claim = await claimBackupTransfer(db, "backupId" in copy ? "site" : "panel", new Date(), copy.id);
    if (!claim) return false;
    const transfer = { action: "send" as const, sourceJobId: copy.jobId ?? op.id, snapshotId: claim.snapshotId };
    const jobId = claim.jobId;
    let sent = false;
    let result: BackupJobStatus | null = null;
    try {
      if (claim.poll) {
        sent = true;
        result = await executor.backups({ action: "status", jobId });
      } else {
        const [destination] = await db.select({ owner: backupTargets.organizationId }).from(backupTargets)
          .where(and(eq(backupTargets.id, copy.targetId), eq(backupTargets.enabled, true), isNull(backupTargets.archivedAt)));
        if (!destination || (destination.owner !== null && (!("backupId" in copy) || destination.owner !== op.organizationId))) {
          throw new ControlPlaneError("NOT_FOUND", "Backup destination unavailable.");
        }
        const dispatch = "backupId" in copy && op.organizationId
          ? await resolveCopy(db, this.config.secretsMasterKey, copy.targetId, copy.id, op.organizationId, false)
          : { target: await resolveDispatchTarget(db, this.config.secretsMasterKey, copy.targetId), ownerArchive: undefined };
        const target = dispatch?.target;
        if (!target || !("kind" in target) || target.kind !== "cloud") throw new Error();
        if ("backupId" in copy) {
          const [site] = await db.select({ id: sites.id, organizationId: sites.organizationId, siteType: sites.siteType, status: sites.status })
            .from(sites).where(eq(sites.id, op.resourceId));
          const siteType = siteTypeKeyOf(site?.siteType);
          if (!site || !siteType || site.organizationId !== op.organizationId ||
            (copy.backupKeyOrganizationId && copy.backupKeyOrganizationId !== site.organizationId)) throw new Error();
          const serviceInstanceId = await resolveSiteFilesServiceId(db, executor, this.config, site);
          const keys = await this.resolveTenantKeyForCopy(copy);
          sent = true;
          result = await executor.backups({
            action: "start", target, ownerArchive: dispatch?.ownerArchive, transfer, jobId, siteType, serviceInstanceId, siteId: site.id, ...keys,
          });
        } else {
          const fallback = (await getPolicy(db, "panel")).retentionDays ?? DEFAULT_BACKUP_RETENTION_DAYS;
          const retentionDays = await targetRetention(db, copy.targetId, fallback);
          sent = true;
          result = await executor.backups({
            action: "panelStart", target, transfer, jobId, retentionDays,
            masterKey: this.config.secretsMasterKey.toString("hex"),
          });
        }
      }
      if (!claim.poll && result.state === "running") result = await this.pollJobStatus(op.id, jobId, result, undefined, executor);
    } catch (error) {
      if (sent && (claim.poll || result || isAmbiguousError(error))) return false;
      if (sent && extractKnownErrorCode(error) === "RESOURCE_LOCKED") {
        result = { jobId, state: "failed", failure: "repository_locked", snapshot: null };
      }
    }
    // The next claim polls after the 30-second dispatch grace period.
    if (result?.state === "running" || (result?.state === "unknown" && !claim.poll)) return false;
    const snapshot = result?.state === "succeeded" ? result.snapshot : null;
    const problem = snapshot ? null : result?.state === "failed" ? normalizeBackupProblem(result.failure) : "interrupted";
    return db.transaction(async (tx) => {
      if (await completeBackupTransfer(tx, claim, problem, new Date()) !== "settle") return false;
      const settlement = snapshot
        ? { status: "succeeded" as const, snapshotId: snapshot.snapshotId, sizeBytes: snapshot.totalBytes }
        : { status: "failed" as const, problem };
      if ("backupId" in copy) {
        if (await settleSiteBackupCopy(tx, copy.id, settlement)) {
          await appendAuditEvent(tx, {
            actorId: null, actorType: "system", organizationId: op.organizationId,
            action: snapshot ? "site.backups.copy_succeeded" : "site.backups.copy_failed",
            targetType: "site", targetId: op.resourceId,
            details: { backupId: copy.backupId, targetId: copy.targetId, targetKind: copy.targetKind, problem },
          });
        }
      } else await settlePanelBackupCopy(tx, copy.id, settlement);
      return true;
    });
  }

  /** Maps an executor answer for one copy to what the ledger records. */
  #copyOutcome(statusRes: BackupJobStatus): { settlement: CopySettlement; interrupted: boolean } {
    if (statusRes.state === "succeeded") {
      return {
        interrupted: false,
        settlement: {
          status: "succeeded",
          snapshotId: statusRes.snapshot?.snapshotId ?? null,
          sizeBytes: statusRes.snapshot?.totalBytes ?? null,
          problem: null,
        },
      };
    }
    if (statusRes.state === "failed") {
      return {
        interrupted: false,
        settlement: { status: "failed", problem: normalizeBackupProblem(statusRes.failure) },
      };
    }
    return { interrupted: true, settlement: { status: "failed", problem: "interrupted" } };
  }

  /** Settles one running copy and records it in the audit log in the same transaction; a copy already settled changes nothing. */
  async #settleCopy(
    op: Pick<BackupOperationRef, "organizationId" | "resourceId">,
    backupId: string,
    copy: CopyRow,
    settlement: CopySettlement,
  ): Promise<void> {
    await this.dbClient.db.transaction(async (tx) => {
      if (!(await settleSiteBackupCopy(tx, copy.id, settlement))) {
        return;
      }
      await appendAuditEvent(tx as unknown as HostingPanelDatabase, {
        actorId: null,
        actorType: "system",
        organizationId: op.organizationId,
        action: settlement.status === "succeeded" ? "site.backups.copy_succeeded" : "site.backups.copy_failed",
        targetType: "site",
        targetId: op.resourceId,
        details: {
          backupId,
          targetId: copy.targetId,
          targetKind: copy.targetKind,
          problem: settlement.problem ?? null,
        },
      });
    });
  }

  /** Fails every still-running copy of the operation's backup and settles the row (a backup without copies directly). */
  async #failOpenCopies(op: BackupOperationRef, problem: BackupProblem): Promise<void> {
    const db = this.dbClient.db;
    const [backup] = await db
      .select({ id: siteBackups.id })
      .from(siteBackups)
      .where(eq(siteBackups.operationId, op.id))
      .limit(1);
    if (!backup) {
      return;
    }
    const copies = (await listSiteBackupCopies(db, [backup.id])).get(backup.id) ?? [];
    for (const copy of copies.filter((c) => c.status === "running")) {
      await this.#settleCopy(op, backup.id, copy, { status: "failed", problem });
    }
    if (copies.length === 0) {
      await settleSiteBackup(db, op.id, { status: "failed", problem });
    } else {
      await settleSiteBackupAggregate(db, backup.id);
    }
  }

  async #applyCreate(op: BackupOperationRef): Promise<void> {
    await this.runBackupStep(op);
    await this.#runRetentionStep(op);
    await this.succeedOperation(op.id);
  }

  /**
   * Takes the backup of the operation's site, copy by copy, each against the target pinned at enqueue (never the
   * current settings); then settles the row from its copies. A failed backup fails the operation and throws; a partial
   * one only for the kinds that gate a change (pre_update), a requested backup keeps what it saved.
   */
  public async runBackupStep(op: BackupOperationRef): Promise<void> {
    const db = this.dbClient.db;
    await renewOperationLease(db, op.id, this.leaseMs);
    await this.safeUpdateStep(op.id, "backup", "running", "Backing up site files and databases");

    try {
      const { id: backupId, kind } = await this.#ensureBackupRowStillRunning(op.id);

      const [site] = await db
        .select({
          id: sites.id,
          organizationId: sites.organizationId,
          status: sites.status,
          siteType: sites.siteType,
        })
        .from(sites)
        .where(eq(sites.id, op.resourceId))
        .limit(1);
      const siteType = siteTypeKeyOf(site?.siteType);
      if (!site || !siteType) {
        await this.#failOpenCopies(op, "other");
        const err = new ControlPlaneError("NOT_FOUND", "Site not found for backup");
        await this.#failStepAndOperation(op.id, err.message, err.code, err.message);
        throw new BackupSettledFailure(err);
      }

      const siteExecutor = await this.executorForSite(site.id, undefined, op.targetHostId);
      const serviceInstanceId = await resolveSiteFilesServiceId(
        db,
        siteExecutor,
        this.config,
        site,
      );

      // A nightly backup refused because the executor's job slots are taken is asked again within the one wait of its
      // run; one a person asked for, or the one taken before an update of the site, is refused at once.
      const busyWait = kind === "nightly" ? await this.nightlyBusyWait() : null;
      const failures: CopyFailure[] = [];
      for (const copy of (await this.#copiesOf(backupId)).filter((c) => c.status === "running")) {
        await this.#ensureBackupRowStillRunning(op.id);
        const failure = await this.#runCopy(
          op,
          backupId,
          copy,
          {
            siteId: site.id,
            organizationId: site.organizationId,
            serviceInstanceId,
            siteType,
          },
          busyWait,
          siteExecutor,
        );
        if (failure) {
          failures.push(failure);
        }
      }

      let pending = false;
      for (const copy of await this.#copiesOf(backupId)) {
        if (copy.status === "running" && await stagedBackupReady(db, copy.id)) {
          if (!await this.deliverStage(op, copy, siteExecutor)) pending = true;
        }
      }
      if (pending) throw new ControlPlaneError("OPERATION_AMBIGUOUS", "Cloud transfer pending.");
      const aggregate = await settleSiteBackupAggregate(db, backupId);
      if (aggregate === "succeeded") {
        if (op.kind === "site.backups.create" && kind === "warm_sync") {
          await this.#touchWarmSyncIfSucceeded({ backupId });
        }
        await this.safeUpdateStep(op.id, "backup", "succeeded", "Backup uploaded");
      } else if (aggregate === "partial") {
        await this.#audit(op, "site.backups.partial", { backupId });
        if (op.kind !== "site.backups.create") {
          const err = new ControlPlaneError("INTERNAL_ERROR", "Backup did not finish.");
          await this.#failStepAndOperation(op.id, "Backup did not finish", err.code, err.message);
          throw new BackupSettledFailure(err);
        }
        await this.safeUpdateStep(op.id, "backup", "succeeded", "Backup saved on some destinations");
      } else {
        if (aggregate !== "failed") {
          await this.#failOpenCopies(op, "interrupted");
        }
        const failure = failures[0] ?? INTERRUPTED_FAILURE;
        const err = new ControlPlaneError(failure.code, failure.message);
        await this.#failStepAndOperation(op.id, failure.stepMessage, failure.code, failure.message);
        throw new BackupSettledFailure(err);
      }
    } catch (err) {
      if (err instanceof BackupSettledFailure) {
        throw err.causeError;
      }
      if (isAmbiguousError(err)) {
        // Leave the copies running so OutboxWorker moves the op to unknown for recover().
        throw new ControlPlaneError(
          "OPERATION_AMBIGUOUS",
          "Backup outcome is unknown; recovery will check job status.",
        );
      }
      const code = extractKnownErrorCode(err) ?? "INTERNAL_ERROR";
      const problem: BackupProblem = code === "RESOURCE_LOCKED" ? "site_busy" : "other";
      await this.#failOpenCopies(op, problem);
      const safeMessage =
        code === "NODE_TUNNEL_OFFLINE"
          ? REMOTE_SITE_UNAVAILABLE_MSG
          : err instanceof ControlPlaneError
            ? err.message
            : "Backup did not finish.";
      await this.#failStepAndOperation(op.id, safeMessage, code, safeMessage);
      throw code === "NODE_TUNNEL_OFFLINE"
        ? new ControlPlaneError(code, safeMessage, { retryable: true })
        : err instanceof ControlPlaneError
          ? err
          : new ControlPlaneError(code, safeMessage);
    }
  }

  /** Runs one copy against its own target and settles it; null when it succeeded. An ambiguous outcome is rethrown. */
  async #runCopy(
    op: BackupOperationRef,
    backupId: string,
    copy: CopyRow,
    job: {
      siteId: string;
      organizationId: string;
      serviceInstanceId: string;
      siteType: NonNullable<ReturnType<typeof siteTypeKeyOf>>;
    },
    busyWait: BusyWait | null,
    siteExecutor: DockerExecutorPort,
  ): Promise<CopyFailure | null> {
    const dispatch = await resolveCopy(this.dbClient.db, this.config.secretsMasterKey, copy.targetId,
      copy.id, job.organizationId, false);
    if (!dispatch) {
      await this.#settleCopy(op, backupId, copy, { status: "failed", problem: "other" });
      return {
        code: "VALIDATION_ERROR",
        message: "not_configured",
        stepMessage: "Backup target is not configured",
      };
    }
    let statusRes: BackupJobStatus;
    try {
      const jobId = copy.jobId ?? op.id;
      let tenantKeyFields:
        | { readonly backupKeyOverride: string; readonly repoKeyScope: BackupRepoKeyScope }
        | undefined;
      if (this.tenantBackupKeys) {
        const keyRec = await this.tenantBackupKeys.ensureAndResolveLatestTenantBackupKey(job.organizationId);
        // CRITICAL CRASH-RECOVERY RULE: persist copy key metadata BEFORE dispatching to the executor
        // so crash recovery, restores, downloads, and retention always know which key encrypted this copy.
        await setSiteBackupCopyKeyMetadata(this.dbClient.db, copy.id, {
          keyVersion: keyRec.keyVersion,
          organizationId: job.organizationId,
        });
        tenantKeyFields = {
          backupKeyOverride: keyRec.backupKey,
          repoKeyScope: {
            organizationId: job.organizationId,
            keyVersion: keyRec.keyVersion,
          },
        };
      }
      const stage = op.kind === "site.backups.create" && copy.targetKind === "cloud";
      if (stage) await beginBackupStage(this.dbClient.db, copy.id, "site", op.id);
      const req: Extract<BackupsIpcRequest, { action: "start" }> = {
        ...(stage ? { transfer: { action: "stage" as const } } : {}),
        action: "start",
        jobId,
        siteId: job.siteId,
        serviceInstanceId: job.serviceInstanceId,
        siteType: job.siteType,
        target: dispatch.target,
        ...(copy.archiveImport ? { ownerImport: copy.archiveImport } : {}),
        ...(tenantKeyFields ?? {}),
      };
      const startRes =
        busyWait === null
          ? await siteExecutor.backups(req)
          : await this.startWhenFree(op.id, req, busyWait, siteExecutor);
      statusRes = await this.pollJobStatus(op.id, jobId, startRes, undefined, siteExecutor);
    } catch (err) {
      if (isAmbiguousError(err)) {
        throw err;
      }
      const code = extractKnownErrorCode(err) ?? "INTERNAL_ERROR";
      const message =
        code === "NODE_TUNNEL_OFFLINE"
          ? REMOTE_SITE_UNAVAILABLE_MSG
          : err instanceof ControlPlaneError
            ? err.message
            : "Backup did not finish.";
      await this.#settleCopy(op, backupId, copy, {
        status: "failed",
        problem: code === "RESOURCE_LOCKED" ? "site_busy" : "other",
      });
      return { code, message, stepMessage: message };
    }
    if (await hasBackupStage(this.dbClient.db, copy.id)) {
      const snapshot = statusRes.state === "succeeded" ? statusRes.snapshot?.snapshotId : null;
      await finishBackupStage(this.dbClient.db, copy.id, snapshot ?? null);
      if (snapshot) return null;
      if (statusRes.state === "succeeded") throw new ControlPlaneError("INTERNAL_ERROR", "Missing stage snapshot.");
    }
    const { settlement, interrupted } = this.#copyOutcome(statusRes);
    await this.#settleCopy(op, backupId, copy, settlement);
    if (settlement.status === "succeeded") {
      return null;
    }
    if (interrupted) {
      return INTERRUPTED_FAILURE;
    }
    const code: ErrorCode =
      settlement.problem === "unreachable" ? "DOCKER_ENGINE_UNAVAILABLE" : "INTERNAL_ERROR";
    return { code, message: "Backup did not finish.", stepMessage: "Backup did not finish" };
  }

  async #audit(op: Pick<BackupOperationRef, "organizationId" | "resourceId">, action: string, details: Record<string, unknown>): Promise<void> {
    await appendAuditEvent(this.dbClient.db, {
      actorId: null,
      actorType: "system",
      organizationId: op.organizationId,
      action,
      targetType: "site",
      targetId: op.resourceId,
      details,
    });
  }

  /** Monotonically advances sites.last_warm_sync_at only for succeeded warm_sync backups. */
  async #touchWarmSyncIfSucceeded(
    lookup: { readonly backupId: string } | { readonly operationId: string },
  ): Promise<void> {
    const predicate =
      "backupId" in lookup
        ? eq(siteBackups.id, lookup.backupId)
        : eq(siteBackups.operationId, lookup.operationId);
    const [row] = await this.dbClient.db
      .select({
        siteId: siteBackups.siteId,
        kind: siteBackups.kind,
        status: siteBackups.status,
        finishedAt: siteBackups.finishedAt,
      })
      .from(siteBackups)
      .where(predicate)
      .limit(1);
    if (row && row.kind === "warm_sync" && row.status === "succeeded") {
      await touchSiteLastWarmSyncAt(this.dbClient.db, row.siteId, row.finishedAt ?? new Date());
    }
  }

  /** Fails the operation as interrupted when its backup row is gone or no longer running; returns the row's id and kind. */
  async #ensureBackupRowStillRunning(operationId: string): Promise<{ id: string; kind: BackupKind }> {
    const [backupRow] = await this.dbClient.db
      .select({ id: siteBackups.id, status: siteBackups.status, kind: siteBackups.kind })
      .from(siteBackups)
      .where(eq(siteBackups.operationId, operationId))
      .limit(1);
    if (backupRow?.status !== "running") {
      const err = new ControlPlaneError("OPERATION_INTERRUPTED", SITE_BACKUPS_INTERRUPTED);
      await this.#failStepAndOperation(operationId, SITE_BACKUPS_INTERRUPTED, err.code, err.message);
      throw new BackupSettledFailure(err);
    }
    return { id: backupRow.id, kind: backupRow.kind };
  }

  /**
   * @internal The one wait of a run's nightly backups, of the sites and of the panel; the run is named by its date (the
   * default_site policy's).
   */
  public async nightlyBusyWait(): Promise<BusyWait> {
    const [policy] = await this.dbClient.db
      .select({ run: backupPolicies.lastNightlyRunOn })
      .from(backupPolicies)
      .where(and(eq(backupPolicies.scope, "default_site"), isNull(backupPolicies.siteId)))
      .limit(1);
    const run = policy?.run ?? null;
    if (this.#nightlyWait === null || this.#nightlyWait.run !== run) this.#nightlyWait = { run, wait: { until: null } };
    return this.#nightlyWait.wait;
  }

  /** @internal A job start, asked again under a renewed lease while the executor refuses it as busy, until the wait is over. */
  public async startWhenFree(
    operationId: string,
    req: Extract<BackupsIpcRequest, { action: "start" | "panelStart" }>,
    wait: BusyWait,
    executor?: DockerExecutorPort,
  ): Promise<BackupJobStatus> {
    const targetExecutor =
      executor ??
      (req.action === "start" ? await this.executorForSite(req.siteId) : this.dockerExecutor);
    for (;;) {
      try {
        return await targetExecutor.backups(req);
      } catch (err) {
        if (extractKnownErrorCode(err) !== "RESOURCE_LOCKED") throw err;
        wait.until ??= Date.now() + this.busyWaitMs;
        if (Date.now() >= wait.until) throw err;
      }
      await renewOperationLease(this.dbClient.db, operationId, this.leaseMs);
      await this.#delay(this.busyRetryMs);
    }
  }

  async #applyPrune(op: BackupOperationRef): Promise<void> {
    await renewOperationLease(this.dbClient.db, op.id, this.leaseMs);
    await this.#runRetentionStep(op);
    await this.succeedOperation(op.id);
  }

  /**
   * Retention runs once per target that holds copies of the site, over that target's copies only: it never forgets
   * the last good copies on a target because another target has newer ones, and forgets only on the target that
   * holds the snapshot. A logical backup goes only when its last copy is gone (BKP-09).
   */
  async #runRetentionStep(op: BackupOperationRef): Promise<void> {
    const db = this.dbClient.db;
    await renewOperationLease(db, op.id, this.leaseMs);
    await this.safeUpdateStep(op.id, "retention", "running", "Removing old backups");

    let retry = false;
    try {
      const retentionDays =
        (await getPolicy(db, "default_site")).retentionDays ?? DEFAULT_BACKUP_RETENTION_DAYS;
      const [siteRow] = await db
        .select({ id: sites.id })
        .from(sites)
        .where(eq(sites.id, op.resourceId))
        .limit(1);
      // A release rolled back by hp-update can leave copy-less rows: give them their legacy copy first, so their
      // snapshots are forgotten on the legacy target instead of being orphaned (idempotent, never deletes).
      await repairLegacyBackupCopies(db);
      const rows = await listSiteBackups(db, op.resourceId);
      const rowsById = new Map(rows.map((row) => [row.id, row]));
      const siteExists = Boolean(siteRow);

      // Every forget group across targets needs its own executor job id (a repeated id answers the cached status):
      // -forget, -forget-t2 … -forget-t9. Groups past the ninth wait for the next run.
      let forgetIndex = 0;
      const allocateForgetSuffix = (): string | null => {
        if (forgetIndex >= MAX_RETENTION_TARGETS) {
          return null;
        }
        forgetIndex += 1;
        return forgetIndex === 1 ? "-forget" : `-forget-t${String(forgetIndex)}`;
      };
      const targetIds = await listTargetsWithCopiesForSite(db, op.resourceId);
      for (const targetId of targetIds) {
        try {
          const targetRetry = await this.#retainTarget(op, targetId, {
            retentionDays: await targetRetention(db, targetId, retentionDays),
            siteExists,
            rowsById,
            allocateForgetSuffix,
          });
          if (targetRetry) {
            retry = true;
          }
        } catch (err) {
          if (isAmbiguousError(err)) {
            throw err;
          }
          retry = true;
          const code = extractKnownErrorCode(err) ?? "RETENTION_ERROR";
          // Never log secrets, snapshot IDs, or host paths from retention failures.
          this.#logger.warn(`Retention step skipped for ${op.id} (${code}); will retry next night`);
        }
      }

      // Rows with no copy (written by an older release, nothing to forget) expire like failed ones.
      const withCopies = await listSiteBackupCopies(db, [...rowsById.keys()]);
      const copyless = rows.filter((row) => !withCopies.has(row.id) && row.status !== "running");
      const { drop } = selectExpired(
        copyless.map((row) => ({ ...row, snapshotId: null })),
        new Date(),
        retentionDays,
        siteExists,
      );
      await this.#removeCopies(
        [],
        drop.map((row) => row.id),
        rowsById,
        op.resourceId,
        op.targetHostId,
      );
    } catch (err) {
      if (isAmbiguousError(err)) {
        throw err;
      }
      retry = true;
      const code = extractKnownErrorCode(err) ?? "RETENTION_ERROR";
      this.#logger.warn(`Retention step skipped for ${op.id} (${code}); will retry next night`);
    }
    await this.safeUpdateStep(
      op.id,
      "retention",
      "succeeded",
      retry ? "Will retry next night" : "Old backups checked",
    );
  }

  async #retainTarget(
    op: BackupOperationRef,
    targetId: string,
    ctx: {
      retentionDays: number;
      siteExists: boolean;
      rowsById: ReadonlyMap<string, typeof siteBackups.$inferSelect>;
      allocateForgetSuffix: () => string | null;
    },
  ): Promise<boolean> {
    const db = this.dbClient.db;
    const copies = await listRetentionCopies(db, op.resourceId, targetId);
    const byCopyId = new Map(copies.map((copy) => [copy.copyId, copy]));
    // A running or unknown copy is never touched; a missing one is dropped, its snapshot is not in the repository.
    const rows: RetentionRow[] = copies.map((copy) => ({
      id: copy.copyId,
      kind: copy.kind as BackupKind,
      status:
        copy.status === "succeeded"
          ? "succeeded"
          : copy.status === "running" || copy.status === "unknown"
            ? "running"
            : "failed",
      snapshotId: copy.status === "missing" ? null : copy.snapshotId,
      startedAt: copy.startedAt,
    }));
    const { forget, drop } = selectExpired(rows, new Date(), ctx.retentionDays, ctx.siteExists);
    const backupIdsOf = (list: readonly RetentionRow[]): string[] =>
      list.map((row) => byCopyId.get(row.id)!.backupId);

    await this.#removeCopies(
      drop.map((row) => row.id),
      backupIdsOf(drop),
      ctx.rowsById,
      op.resourceId,
      op.targetHostId,
    );

    const batch = forget
      .slice(0, MAX_FORGET_BATCH)
      .filter((row): row is RetentionRow & { snapshotId: string } => typeof row.snapshotId === "string" && row.snapshotId.length > 0);
    if (batch.length === 0) {
      return false;
    }

    // Group expired copies by (backupKeyOrganizationId, backupKeyVersion) because each key scope lives in its own restic repo.
    const groups = new Map<
      string,
      {
        readonly backupKeyOrganizationId: string | null;
        readonly backupKeyVersion: number | null;
        readonly rows: Array<RetentionRow & { snapshotId: string }>;
      }
    >();
    for (const row of batch) {
      const copy = byCopyId.get(row.id)!;
      const orgId = copy.backupKeyOrganizationId ?? null;
      const keyVersion = copy.backupKeyVersion ?? null;
      const groupKey = `${orgId ?? ""}:${String(keyVersion ?? 0)}`;
      let group = groups.get(groupKey);
      if (!group) {
        group = {
          backupKeyOrganizationId: orgId,
          backupKeyVersion: keyVersion,
          rows: [],
        };
        groups.set(groupKey, group);
      }
      group.rows.push(row);
    }

    const exclusive = batch.some((row) => byCopyId.get(row.id)?.archiveKeyVersion);
    const target = await resolveDispatchTarget(db, this.config.secretsMasterKey, targetId,
      exclusive ? op.organizationId ?? undefined : undefined);
    if (!target) {
      throw new ControlPlaneError("VALIDATION_ERROR", "not_configured");
    }
    const siteExecutor = await this.executorForSite(op.resourceId, undefined, op.targetHostId);

    let needsRetry = false;
    for (const group of groups.values()) {
      const forgetSuffix = ctx.allocateForgetSuffix();
      if (forgetSuffix === null) {
        needsRetry = true;
        break;
      }
      try {
        const tenantKey = await this.resolveTenantKeyForCopy(
          {
            backupKeyOrganizationId: group.backupKeyOrganizationId,
            backupKeyVersion: group.backupKeyVersion,
          },
          { allowDeletedOrganization: true },
        );
        const forgetJobId = `${op.id}${forgetSuffix}`;
        const startForget = await siteExecutor.backups({
          action: "forget",
          jobId: forgetJobId,
          siteId: op.resourceId,
          target,
          snapshotIds: group.rows.map((row) => row.snapshotId),
          ...(exclusive ? { ownerObjects: group.rows.map((row) =>
            archiveObject(row.id, byCopyId.get(row.id)!.archiveKeyVersion!)) } : {}),
          ...(tenantKey ?? {}),
        });
        const forgetStatus = await this.pollJobStatus(op.id, forgetJobId, startForget, undefined, siteExecutor);
        if (forgetStatus.state !== "succeeded") {
          throw new ControlPlaneError("INTERNAL_ERROR", "retention_forget_failed");
        }
        await this.#removeCopies(
          group.rows.map((row) => row.id),
          backupIdsOf(group.rows),
          ctx.rowsById,
          op.resourceId,
          op.targetHostId,
        );
      } catch (err) {
        if (isAmbiguousError(err)) {
          throw err;
        }
        needsRetry = true;
        const code = extractKnownErrorCode(err) ?? "RETENTION_ERROR";
        this.#logger.warn(`Retention forget group skipped for ${op.id} (${code}); will retry next night`);
      }
    }
    return needsRetry;
  }

  /** @internal */
  public async pollJobStatus(
    operationId: string,
    jobId: string,
    initial: BackupJobStatus,
    deadlineMs: number = this.pollDeadlineMs,
    executor?: DockerExecutorPort,
  ): Promise<BackupJobStatus> {
    let targetExecutor = executor;
    if (!targetExecutor) {
      if (this.nodeRouter) {
        const [opRow] = await this.dbClient.db
          .select({
            kind: operations.kind,
            resourceType: operations.resourceType,
            resourceId: operations.resourceId,
            targetHostId: operations.targetHostId,
          })
          .from(operations)
          .where(eq(operations.id, operationId))
          .limit(1);
        if (opRow && opRow.kind !== "panel.backups.create" && opRow.resourceType === "site") {
          if (opRow.targetHostId) {
            const resolved = await this.nodeRouter.resolveHostExecutor(opRow.targetHostId, {
              requireAvailable: false,
            });
            targetExecutor = resolved.isRemote ? resolved.executor : this.dockerExecutor;
          } else {
            targetExecutor = await this.executorForSite(
              opRow.resourceId,
              { requireAvailable: false },
              opRow.targetHostId,
            );
          }
        } else {
          targetExecutor = this.dockerExecutor;
        }
      } else {
        targetExecutor = this.dockerExecutor;
      }
    }
    let statusRes = initial;
    let pollErrorSinceMs: number | null = null;
    let firstPoll = true;
    const startedMs = Date.now();

    while (statusRes.state === "running") {
      await this.#renewLeaseOrAmbiguous(operationId);
      // First status poll executes without waiting so synchronous executors finish at once.
      if (!firstPoll && this.pollMs > 0) {
        await this.#delay(this.pollMs);
        await this.#renewLeaseOrAmbiguous(operationId);
      }
      firstPoll = false;

      try {
        statusRes = await targetExecutor.backups({ action: "status", jobId });
        pollErrorSinceMs = null;
      } catch {
        const nowMs = Date.now();
        pollErrorSinceMs ??= nowMs;
        if (nowMs - pollErrorSinceMs >= this.pollGiveUpMs) {
          throw new ControlPlaneError(
            "OPERATION_AMBIGUOUS",
            "Backup status polling timed out while executor was unreachable",
          );
        }
        if (this.pollMs <= 0) {
          await this.#delay(1);
        }
      }
      if (statusRes.state === "running" && Date.now() - startedMs >= deadlineMs) {
        throw new ControlPlaneError("OPERATION_AMBIGUOUS", "Backup job is still running past the poll deadline");
      }
    }

    return statusRes;
  }

  /** @internal R120: true when the operation (or `since`, when a later copy started after it) began longer ago than the poll deadline. */
  public async isPastPollDeadline(
    operationId: string,
    since?: Date,
    deadlineMs: number = this.pollDeadlineMs,
  ): Promise<boolean> {
    const [row] = await this.dbClient.db
      .select({ startedAt: operations.startedAt, submittedAt: operations.submittedAt })
      .from(operations)
      .where(eq(operations.id, operationId))
      .limit(1);
    const from = since ?? row?.startedAt ?? row?.submittedAt;
    return from !== undefined && Date.now() - from.getTime() > deadlineMs;
  }

  /** @internal */
  public async safeUpdateStep(
    operationId: string,
    stepKey: string,
    status: "running" | "succeeded" | "failed" | "skipped",
    message: string,
    db: HostingPanelDatabase = this.dbClient.db,
  ): Promise<void> {
    await updateOpenStep(db, operationId, stepKey, status, message);
  }

  /**
   * Writes {@link STEP_ANSWER_UNREADABLE_TEXT} on the step the unreadable answer came in, as unknown, before the
   * applier raises the error to the worker. A mark that is not written leaves a recovery to wait, which is the safe
   * side: the failure to write it never replaces the error that is raised.
   */
  public async markStepAnswerUnreadable(operationId: string, stepKey: string): Promise<void> {
    await updateOpenStep(this.dbClient.db, operationId, stepKey, "unknown", STEP_ANSWER_UNREADABLE_TEXT).catch(() => undefined);
  }

  async #failStepAndOperation(
    operationId: string,
    stepMessage: string,
    errorCode: ErrorCode,
    errorMessage: string,
  ): Promise<void> {
    await this.#failSteps(operationId, stepMessage);
    await this.failOperation(operationId, errorCode, errorMessage);
  }

  async #failSteps(operationId: string, stepMessage: string, db: HostingPanelDatabase = this.dbClient.db): Promise<void> {
    await this.safeUpdateStep(operationId, "backup", "failed", stepMessage, db);
    await this.safeUpdateStep(
      operationId,
      "retention",
      "skipped",
      "Skipped because backup did not finish",
      db,
    );
  }

  /** @internal */
  public async succeedOperation(operationId: string): Promise<void> {
    await settleOperation(this.dbClient.db, operationId, { status: "succeeded" });
  }

  /** @internal */
  public async failOperation(
    operationId: string,
    errorCode: ErrorCode,
    errorMessage: string,
  ): Promise<void> {
    await settleOperation(this.dbClient.db, operationId, { status: "failed", errorCode, errorMessage });
  }

  /**
   * Deletes the given copies and, in the same transaction, the logical backups left with none: a crash between the
   * two steps must not leave an empty row for the boot repair to attach a phantom copy to. The archive prepared for a
   * backup about to go is released first.
   */
  async #removeCopies(
    copyIds: readonly string[],
    backupIds: readonly string[],
    rowsById: ReadonlyMap<string, typeof siteBackups.$inferSelect>,
    siteId?: string,
    targetHostId?: string | null,
  ): Promise<void> {
    if (copyIds.length === 0 && backupIds.length === 0) {
      return;
    }
    const ids = [...new Set(backupIds)];
    const removing = new Set(copyIds);
    const remaining = await listSiteBackupCopies(this.dbClient.db, ids);
    for (const id of ids.filter((x) => (remaining.get(x) ?? []).every((c) => removing.has(c.id)))) {
      const row = rowsById.get(id);
      if (row && row.archiveStatus !== null && row.archiveOperationId !== null) {
        try {
          const siteExecutor = siteId
            ? await this.executorForSite(siteId, undefined, targetHostId)
            : this.dockerExecutor;
          await siteExecutor.backups({
            action: "discardArchive",
            jobId: row.archiveOperationId,
          });
        } catch {
          // Executor expires uncollected archives after 60 minutes anyway; do not block retention.
        }
      }
    }
    await this.dbClient.db.transaction(async (tx) => {
      await deleteSiteBackupCopies(tx, [...copyIds]);
      await deleteEmptySiteBackups(tx, ids);
    });
  }

  /** Converts lease-renewal failures during polling into ambiguous operation errors. */
  async #renewLeaseOrAmbiguous(operationId: string): Promise<void> {
    try {
      await renewOperationLease(this.dbClient.db, operationId, this.leaseMs);
    } catch {
      throw new ControlPlaneError(
        "OPERATION_AMBIGUOUS",
        "Could not renew backup operation lease while polling",
      );
    }
  }

  #delay(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
}
