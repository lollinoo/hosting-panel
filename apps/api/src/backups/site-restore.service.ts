import { createHash } from "node:crypto";
import { Inject, Injectable, Optional } from "@nestjs/common";
import {
  PLATFORM_OPS_ORG_ID,
  backupArchiveFileName,
  isBackupAvailable,
  isEncryptedBackupExportAvailable,
  type AdminRestoreBackupInput,
  type BackupArchiveChunk,
  type BackupArchiveChunkDto,
  type BackupTargetKind,
  type ErrorCode,
  type PrepareDownloadInput,
  type RestoreBackupInput,
  type SiteBackupAcceptedDto,
} from "@hosting-panel/contracts";
import {
  and,
  anyUsableTarget,
  appendAuditEvent,
  clearSiteArchive,
  enqueueOperationTransactional,
  eq,
  findSiteHostInfo,
  getSiteBackup,
  heavyActionRetryAt,
  hostAllocations,
  hosts,
  isSnapshotSharedReady,
  LEGACY_BACKUP_TARGET_ID,
  listSiteBackupCopies,
  listSiteBackups,
  markSiteArchivePreparing,
  markSiteRestoreRunning,
  nodePools,
  operations,
  organizations,
  outboxEvents,
  resolveEffectiveTargets,
  siteBackups,
  sites,
  sql,
  type CopyRow,
  type DatabaseClient,
  type DatabaseExecutor,
  type HostingPanelDatabase,
  type SiteBackupRow,
} from "@hosting-panel/database";
import type { DockerExecutorPort } from "@hosting-panel/executor-contracts";
import { evaluateHostAllocationAdmission } from "@hosting-panel/policy-engine";
import {
  ControlPlaneError,
  extractClientIp,
  extractRawHeader,
  resolveRequestId,
} from "../common/control-plane.error.js";
import { NodeRouterService } from "../nodes/node-router.service.js";
import { assertNoDeleteAsked } from "../sites/delete-requested.js";
import {
  CONTROL_PLANE_CONFIG_TOKEN,
  DATABASE_CLIENT_TOKEN,
  DOCKER_EXECUTOR_TOKEN,
  type ControlPlaneRuntimeConfig,
} from "../tokens.js";
import { BACKUP_LEASE_MS } from "./site-backups-applier.js";
import {
  ADMIN_SITE_RESTORE_STEPS,
  SITE_ARCHIVE_STEPS,
  SITE_RESTORE_STEPS,
} from "./site-restore-applier.js";
import type { BackupSiteRef, SiteBackupActor } from "./site-backups.service.js";

const BACKUP_ID_PATTERN = /^bkp_[0-9a-f]{32}$/;
/** Backup statuses with something to read; `partial` arrives with two destinations (M4). */
const READABLE_STATUSES: ReadonlySet<string> = new Set(["succeeded", "partial"]);

/** Byte-range query accepted when reading a prepared backup archive chunk. */
export interface BackupArchiveReadQuery {
  readonly offset: number;
  readonly length: number;
}

function backupNotFoundError(): ControlPlaneError {
  return new ControlPlaneError("NOT_FOUND", "Backup not found");
}

function noSucceededBackupError(): ControlPlaneError {
  return new ControlPlaneError("VALIDATION_ERROR", "There is no succeeded backup of this site to restore.", {
    details: [{ field: "backupId", message: "no_succeeded_backup" }],
  });
}

function crossHostRequiresS3Error(): ControlPlaneError {
  const message = "Cross-host restore requires an S3 backup copy.";
  return new ControlPlaneError("VALIDATION_ERROR", message, {
    details: [{ field: "targetHostId", message, reason: "cross_host_requires_s3" }],
  });
}

function targetHostError(
  code: ErrorCode,
  reason: string,
  message: string,
  options?: { readonly retryable?: boolean },
): ControlPlaneError {
  return new ControlPlaneError(code, message, {
    ...(options?.retryable !== undefined ? { retryable: options.retryable } : {}),
    details: [{ field: "targetHostId", message, reason }],
  });
}

function confirmNameError(): ControlPlaneError {
  const message = "Type the exact name of the site to restore it.";
  return new ControlPlaneError("VALIDATION_ERROR", message, {
    details: [{ field: "confirmName", message }],
  });
}

function archiveGoneError(): ControlPlaneError {
  return new ControlPlaneError(
    "NOT_FOUND",
    "This download is no longer available. Prepare it again.",
    { details: [{ reason: "archive_gone", message: "archive_gone" }] },
  );
}

function archivePreparingError(): ControlPlaneError {
  return new ControlPlaneError(
    "RESOURCE_LOCKED",
    "This download is still being prepared. Try again in a moment.",
    { details: [{ reason: "archive_preparing", message: "archive_preparing" }] },
  );
}

/** Throws NOT_SUPPORTED when the configured runtime backend cannot execute site backups. */
function assertBackupRuntimeAvailable(
  runtimeBackend: ControlPlaneRuntimeConfig["runtimeBackend"],
): void {
  if (!isBackupAvailable(runtimeBackend)) {
    throw new ControlPlaneError(
      "NOT_SUPPORTED",
      "Backups are only available on the linux-systemd runtime backend",
    );
  }
}

/** Restore and download need the runtime and an idle site, not a configured destination: archived targets stay restorable. */
export function assertBackupRuntimeReady(
  runtimeBackend: ControlPlaneRuntimeConfig["runtimeBackend"],
  siteStatus: string,
): void {
  assertBackupRuntimeAvailable(runtimeBackend);
  if (siteStatus === "deploying" || siteStatus === "maintenance") {
    throw new ControlPlaneError("RESOURCE_LOCKED", "not_ready", {
      details: [{ message: "not_ready", reason: "not_ready" }],
    });
  }
}

/**
 * Backups to create: the runtime offers them, a destination is usable (the site's effective ones when `siteId` is
 * given, else any), and the site is idle.
 */
export async function assertBackupInfrastructureReady(
  db: DatabaseExecutor,
  runtimeBackend: ControlPlaneRuntimeConfig["runtimeBackend"],
  siteStatus: string,
  siteId?: string,
): Promise<void> {
  assertBackupRuntimeAvailable(runtimeBackend);

  const configured = siteId
    ? (await resolveEffectiveTargets(db, siteId)).length > 0
    : await anyUsableTarget(db);
  if (!configured) {
    throw new ControlPlaneError("VALIDATION_ERROR", "not_configured", {
      details: [{ message: "not_configured" }],
    });
  }

  assertBackupRuntimeReady(runtimeBackend, siteStatus);
}

/** The copy a restore or download reads: its target (null = the legacy S3 target of an older release) and kind. */
interface SelectedCopy {
  readonly targetId: string | null;
  readonly targetKind: BackupTargetKind | null;
}

/**
 * The requested target must hold a succeeded copy of this backup; without one, the lowest-priority succeeded copy.
 * A backup without copy rows but with a snapshot is the legacy S3 copy. Null: nothing restorable matches.
 */
function selectCopy(
  row: SiteBackupRow,
  copies: readonly CopyRow[],
  requested: string | undefined,
): SelectedCopy | null {
  if (copies.length === 0) {
    return row.snapshotId !== null && (requested === undefined || requested === LEGACY_BACKUP_TARGET_ID)
      ? { targetId: null, targetKind: "s3" }
      : null;
  }
  const succeeded = copies.filter((c) => c.status === "succeeded" && !c.archiveKeyVersion);
  const copy = requested === undefined ? succeeded[0] : succeeded.find((c) => c.targetId === requested);
  return copy ? { targetId: copy.targetId, targetKind: copy.targetKind } : null;
}

/** Canonical request identity of a restore or download: replaying a key with another backup, target, or host conflicts. */
function requestHashOf(backupId: string, targetId: string | null, targetHostId?: string): string {
  return createHash("sha256")
    .update(
      JSON.stringify(
        targetHostId !== undefined ? { backupId, targetId, targetHostId } : { backupId, targetId },
      ),
    )
    .digest("hex");
}

/** Appends a standardized user-initiated backup audit event inside or after the calling unit of work. */
export async function appendUserBackupAudit(
  db: DatabaseExecutor,
  site: Pick<BackupSiteRef, "id" | "organizationId">,
  actor: SiteBackupActor,
  actionSuffix: "create" | "restore" | "restore.requested" | "download" | "download.fetched",
  details: Record<string, unknown>,
): Promise<void> {
  const actionPrefix = actor.actionPrefix ?? "site.backups";
  await appendAuditEvent(db as unknown as HostingPanelDatabase, {
    actorId: actor.auth.user.id,
    actorType: "user",
    organizationId: site.organizationId,
    action: `${actionPrefix}.${actionSuffix}`,
    targetType: "site",
    targetId: site.id,
    ipAddress: extractClientIp(actor.req),
    userAgent: extractRawHeader(
      actor.req.headers as Record<string, string | string[] | undefined>,
      "user-agent",
    ),
    details: {
      outcome: "succeeded",
      ...details,
    },
  });
}

/** Rejects a customer's heavy action over the site's or the organisation's hourly limit; admins bypass. */
export async function assertHeavyActionAllowed(
  tx: DatabaseExecutor,
  siteId: string,
  actor: SiteBackupActor,
  op: { id: string; submittedAt: Date },
): Promise<void> {
  if (actor.actionPrefix === "admin.site.backups") {
    return;
  }
  // Serialises the organisation's count (R182.1: FOR UPDATE would conflict with the KEY SHARE of every insert).
  const [org] = await tx
    .select({ id: organizations.id })
    .from(organizations)
    .innerJoin(sites, eq(sites.organizationId, organizations.id))
    .where(eq(sites.id, siteId))
    .for("no key update", { of: organizations });
  const siteAt = await heavyActionRetryAt(tx, { siteId }, op.submittedAt, op.id);
  const orgAt = org ? await heavyActionRetryAt(tx, { organizationId: org.id }, op.submittedAt, op.id) : null;
  const retryAt = siteAt && orgAt ? (siteAt >= orgAt ? siteAt : orgAt) : (siteAt ?? orgAt);
  if (!retryAt) {
    return;
  }
  const iso = retryAt.toISOString();
  throw new ControlPlaneError(
    "QUOTA_EXCEEDED",
    retryAt === siteAt
      ? `Too many backup actions on this site; try again at ${iso}`
      : `Too many backup actions in this organisation; try again at ${iso}`,
    {
      details: [{ field: "retryAt", reason: "too_many_requests", message: iso }],
      retryAfterMs: Math.max(1_000, retryAt.getTime() - op.submittedAt.getTime()),
    },
  );
}

/** API domain service for queueing M3b backup restores, preparing downloadable archives, and reading archive chunks. */
@Injectable()
export class SiteRestoreService {
  public constructor(
    @Inject(DATABASE_CLIENT_TOKEN) private readonly dbClient: DatabaseClient,
    @Inject(DOCKER_EXECUTOR_TOKEN) private readonly dockerExecutor: DockerExecutorPort,
    @Inject(CONTROL_PLANE_CONFIG_TOKEN) private readonly config: ControlPlaneRuntimeConfig,
    @Optional() @Inject(NodeRouterService) private readonly nodeRouter?: NodeRouterService,
  ) {}

  /** Queues an asynchronous site restore from one succeeded backup after checking preconditions, confirmation, and heavy-action quota. */
  public async restore(
    site: BackupSiteRef & { name: string },
    actor: SiteBackupActor,
    backupId: string,
    input: RestoreBackupInput,
    idempotencyKey: string,
  ): Promise<SiteBackupAcceptedDto> {
    const { row, copy } = await this.#requireManagedBackup(site.id, backupId, input.targetId);
    assertBackupRuntimeReady(this.config.runtimeBackend, site.status);

    if (input.confirmName.trim() !== site.name) {
      throw confirmNameError();
    }

    return await this.#enqueueBackupAction({
      site,
      actor,
      backupId: row.id,
      copy,
      idempotencyKey,
      kind: "site.backups.restore",
      steps: SITE_RESTORE_STEPS,
      markRunning: async (tx, operationId) => {
        await markSiteRestoreRunning(tx, row.id, operationId);
        await tx.update(siteBackups).set({ restoreTargetId: copy.targetId }).where(eq(siteBackups.id, row.id));
      },
      auditSuffix: "restore",
    });
  }

  /** Queues an administrator's restore of the named or newest succeeded copy, optionally targeting another host. */
  public async restoreAsAdmin(
    site: BackupSiteRef & { name: string },
    actor: SiteBackupActor,
    input: AdminRestoreBackupInput,
    idempotencyKey: string,
  ): Promise<SiteBackupAcceptedDto> {
    const db = this.dbClient.db;
    const sourceHost = await findSiteHostInfo(db, site.id);
    const requestedTargetHostId = input.targetHostId;
    const isCrossHost =
      requestedTargetHostId !== undefined &&
      sourceHost !== null &&
      requestedTargetHostId !== sourceHost.hostId;
    const needsTargetHostValidation =
      isCrossHost || (requestedTargetHostId !== undefined && sourceHost === null);

    // A replay keeps the copy the first request chose, even when a newer one exists now.
    const replayed = await this.#replayedRestore(site, idempotencyKey);
    const backupId = input.backupId ?? replayed?.backupId ?? null;
    const preferredTargetId =
      input.targetId ??
      (replayed &&
      replayed.restoreTargetId !== null &&
      (!isCrossHost || replayed.restoreTargetKind === "s3")
        ? replayed.restoreTargetId
        : undefined);

    let found: { row: SiteBackupRow; copy: SelectedCopy } | undefined;
    let sawLocalOnly = false;

    const pickCopy = (
      candidate: SiteBackupRow,
      candidateCopies: readonly CopyRow[],
      requestedTargetId: string | undefined,
    ): { readonly copy: SelectedCopy | null; readonly localOnly: boolean } => {
      if (!READABLE_STATUSES.has(candidate.status)) {
        return { copy: null, localOnly: false };
      }
      if (!isCrossHost) {
        return { copy: selectCopy(candidate, candidateCopies, requestedTargetId), localOnly: false };
      }
      if (candidateCopies.length === 0) {
        return { copy: selectCopy(candidate, candidateCopies, requestedTargetId), localOnly: false };
      }
      const succeeded = candidateCopies.filter((c) => c.status === "succeeded" && !c.archiveKeyVersion);
      if (requestedTargetId !== undefined) {
        const matched = succeeded.find((c) => c.targetId === requestedTargetId);
        if (!matched) {
          return { copy: null, localOnly: false };
        }
        if (matched.targetKind !== "s3") {
          return { copy: null, localOnly: true };
        }
        return {
          copy: { targetId: matched.targetId, targetKind: matched.targetKind },
          localOnly: false,
        };
      }
      const s3Copy = succeeded.find((c) => c.targetKind === "s3");
      if (s3Copy) {
        return {
          copy: { targetId: s3Copy.targetId, targetKind: s3Copy.targetKind },
          localOnly: false,
        };
      }
      return { copy: null, localOnly: succeeded.length > 0 };
    };

    if (backupId !== null) {
      const row = await this.#requireBackupRow(site.id, backupId).catch(() => undefined);
      if (row) {
        const copies = (await listSiteBackupCopies(db, [row.id])).get(row.id) ?? [];
        const picked = pickCopy(row, copies, preferredTargetId);
        if (picked.copy) {
          found = { row, copy: picked.copy };
        } else if (picked.localOnly) {
          sawLocalOnly = true;
        }
      }
    } else {
      const rows = await listSiteBackups(db, site.id);
      const copies = await listSiteBackupCopies(db, rows.map((r) => r.id));
      for (const candidate of rows) {
        const picked = pickCopy(candidate, copies.get(candidate.id) ?? [], preferredTargetId);
        if (picked.copy) {
          found = { row: candidate, copy: picked.copy };
          break;
        }
        if (picked.localOnly) {
          sawLocalOnly = true;
        }
      }
    }

    if (!found) {
      if (sawLocalOnly) {
        throw crossHostRequiresS3Error();
      }
      throw noSucceededBackupError();
    }
    assertBackupRuntimeReady(this.config.runtimeBackend, site.status);
    if (input.confirmName.trim() !== site.name) {
      throw confirmNameError();
    }

    const backupRowId = found.row.id;
    const copy = found.copy;
    const expectedRequestHash = requestHashOf(backupRowId, copy.targetId, requestedTargetHostId);

    // Check existing operation for this (organizationId, idempotencyKey) BEFORE live target-host
    // checks so retries of already-accepted operations replay cleanly even if targetHostId went offline.
    if (replayed) {
      if (replayed.requestHash !== expectedRequestHash || replayed.backupId !== backupRowId) {
        throw new ControlPlaneError(
          "IDEMPOTENCY_CONFLICT",
          replayed.backupId !== backupRowId
            ? "Idempotency key was already used for a different backup"
            : "Idempotency key was already used for a different request",
        );
      }
      return {
        siteId: site.id,
        backupId: backupRowId,
        operationId: replayed.operationId,
      };
    }

    const [existingOp] = await db
      .select({
        id: operations.id,
        kind: operations.kind,
        resourceType: operations.resourceType,
        resourceId: operations.resourceId,
        requestHash: operations.requestHash,
      })
      .from(operations)
      .where(
        and(
          eq(operations.organizationId, site.organizationId),
          eq(operations.idempotencyKey, idempotencyKey),
        ),
      )
      .limit(1);
    if (existingOp) {
      if (
        existingOp.kind !== "site.backups.restore" ||
        existingOp.resourceType !== "site" ||
        existingOp.resourceId !== site.id
      ) {
        throw new ControlPlaneError(
          "IDEMPOTENCY_CONFLICT",
          "Idempotency key was already used for a different operation target",
        );
      }
      throw new ControlPlaneError(
        "IDEMPOTENCY_CONFLICT",
        existingOp.requestHash !== expectedRequestHash
          ? "Idempotency key was already used for a different request"
          : "Idempotency key was already used for a different backup",
      );
    }

    if (needsTargetHostValidation && requestedTargetHostId !== undefined) {
      await this.#assertTargetHostOnlineAndEligible(db, requestedTargetHostId);
    }

    const sourceHostId = isCrossHost ? sourceHost.hostId : null;
    return await this.#enqueueBackupAction({
      site,
      actor,
      backupId: backupRowId,
      copy,
      idempotencyKey,
      kind: "site.backups.restore",
      steps: ADMIN_SITE_RESTORE_STEPS,
      requestedTargetHostId,
      operationTargetHostId: requestedTargetHostId ?? sourceHost?.hostId ?? null,
      isCrossHost,
      sourceHostId,
      validateInTx:
        needsTargetHostValidation && requestedTargetHostId !== undefined
          ? async (tx) => {
              await this.#assertTargetHostAdmittedInTx(tx, requestedTargetHostId, site.organizationId);
            }
          : undefined,
      markRunning: async (tx, operationId) => {
        await markSiteRestoreRunning(tx, backupRowId, operationId, {
          restoreTargetId: copy.targetId,
          restoreSourceHostId: sourceHostId,
        });
      },
      auditSuffix: "restore.requested",
    });
  }

  /** Reuses an active preparing/ready archive or queues preparation of a downloadable backup zip archive. */
  public async prepareDownload(
    site: BackupSiteRef & { name: string },
    actor: SiteBackupActor,
    backupId: string,
    idempotencyKey: string,
    input: PrepareDownloadInput = {},
  ): Promise<SiteBackupAcceptedDto> {
    // Owner decision #101: no age tool yet. Refuse first: nothing is read, queued or audited, the recipient is never kept.
    if (input.format === "zip.age" && !isEncryptedBackupExportAvailable(this.config.runtimeBackend)) {
      throw new ControlPlaneError("NOT_SUPPORTED", "Encrypted backup export is not available.");
    }
    const { row, copy } = await this.#requireManagedBackup(site.id, backupId, input.targetId);
    assertBackupRuntimeReady(this.config.runtimeBackend, site.status);

    const nowMs = Date.now();
    // An archive prepared from another copy is not this request's: queue a new one.
    const isActiveArchive =
      row.archiveOperationId !== null &&
      row.archiveTargetId === copy.targetId &&
      (row.archiveStatus === "preparing" ||
        (row.archiveStatus === "ready" &&
          row.archiveReadyUntil !== null &&
          row.archiveReadyUntil.getTime() > nowMs));

    if (isActiveArchive) {
      return {
        siteId: site.id,
        backupId: row.id,
        operationId: row.archiveOperationId!,
      };
    }

    return await this.#enqueueBackupAction({
      site,
      actor,
      backupId: row.id,
      copy,
      idempotencyKey,
      kind: "site.backups.download",
      steps: SITE_ARCHIVE_STEPS,
      markRunning: async (tx, operationId) => {
        await markSiteArchivePreparing(tx, site.id, row.id, operationId);
        await tx.update(siteBackups).set({ archiveTargetId: copy.targetId }).where(eq(siteBackups.id, row.id));
      },
      auditSuffix: "download",
    });
  }

  /** Streams one byte range from a prepared backup zip archive and audits the initial chunk read. */
  public async readArchive(
    site: BackupSiteRef & { name: string },
    actor: SiteBackupActor,
    backupId: string,
    query: BackupArchiveReadQuery,
  ): Promise<BackupArchiveChunkDto> {
    assertBackupRuntimeAvailable(this.config.runtimeBackend);
    // A row with no restorable copy is the same 404 as on POST: "prepare it again" could never succeed.
    const { row } = await this.#requireManagedBackup(site.id, backupId, undefined);

    if (row.archiveStatus === "preparing") {
      throw archivePreparingError();
    }

    if (
      row.archiveStatus !== "ready" ||
      !row.archiveReadyUntil ||
      row.archiveReadyUntil.getTime() <= Date.now() ||
      !row.archiveOperationId
    ) {
      throw archiveGoneError();
    }

    let chunk: BackupArchiveChunk;
    try {
      const executor = this.nodeRouter
        ? (await this.nodeRouter.getExecutorForSite(site.id)).executor
        : this.dockerExecutor;
      chunk = await executor.backups({
        action: "readArchive",
        jobId: row.archiveOperationId,
        offset: query.offset,
        length: query.length,
      });
    } catch (err) {
      const rawCode =
        typeof err === "object" && err !== null && "code" in err
          ? (err as { code?: unknown }).code
          : undefined;
      if (rawCode === "NODE_TUNNEL_OFFLINE") {
        throw new ControlPlaneError(
          "NODE_TUNNEL_OFFLINE",
          "The server hosting this resource is temporarily unavailable. Try again in a moment.",
          {
            retryable: true,
            details: [
              {
                field: "hostId",
                message: "The selected remote server is currently unreachable.",
                reason: "node_tunnel_offline",
              },
            ],
          },
        );
      }
      if (rawCode === "NOT_FOUND") {
        // Executor lost or expired the staged file ahead of DB metadata; clear stale state lazily.
        await clearSiteArchive(this.dbClient.db, row.id, row.archiveOperationId);
        throw archiveGoneError();
      }
      if (rawCode === "RESOURCE_LOCKED") {
        throw archivePreparingError();
      }
      const ambiguous =
        (typeof err === "object" &&
          err !== null &&
          (err as { ambiguousOutcome?: unknown }).ambiguousOutcome === true) ||
        rawCode === "OPERATION_AMBIGUOUS";
      if (ambiguous) {
        throw new ControlPlaneError(
          "OPERATION_AMBIGUOUS",
          "Could not confirm the backup archive read.",
        );
      }
      if (rawCode === "VALIDATION_ERROR") {
        throw new ControlPlaneError("VALIDATION_ERROR", "The archive read range is invalid.");
      }
      throw new ControlPlaneError(
        "DOCKER_ENGINE_UNAVAILABLE",
        "Backup archive downloads are temporarily unavailable.",
      );
    }

    if (query.offset === 0) {
      await appendUserBackupAudit(this.dbClient.db, site, actor, "download.fetched", {
        requestId: resolveRequestId(actor.req),
        backupId: row.id,
        operationId: row.archiveOperationId,
        size: chunk.size,
      });
    }

    return {
      dataBase64: chunk.dataBase64,
      size: chunk.size,
      eof: chunk.eof,
      fileName: backupArchiveFileName(site.name, row.startedAt),
    };
  }

  /** A backup of this site that finished with at least one copy: succeeded or partial. */
  async #requireBackupRow(siteId: string, backupId: string): Promise<SiteBackupRow> {
    if (!BACKUP_ID_PATTERN.test(backupId)) {
      throw backupNotFoundError();
    }
    const row = await getSiteBackup(this.dbClient.db, siteId, backupId);
    if (!row || !READABLE_STATUSES.has(row.status)) {
      throw backupNotFoundError();
    }
    return row;
  }

  /** The backup and the copy to read; a foreign, failed or absent copy is the same 404 (no oracle on other targets). */
  async #requireManagedBackup(
    siteId: string,
    backupId: string,
    targetId: string | undefined,
  ): Promise<{ row: SiteBackupRow; copy: SelectedCopy }> {
    const row = await this.#requireBackupRow(siteId, backupId);
    const copies = (await listSiteBackupCopies(this.dbClient.db, [row.id])).get(row.id) ?? [];
    const copy = selectCopy(row, copies, targetId);
    if (!copy) {
      throw backupNotFoundError();
    }
    return { row, copy };
  }

  /** Checks target host existence, enrollment, readiness, worker role, and tunnel reachability (never checks source host). */
  async #assertTargetHostOnlineAndEligible(
    db: HostingPanelDatabase,
    targetHostId: string,
  ): Promise<void> {
    const [targetHost] = await db
      .select({
        id: hosts.id,
        transportMode: hosts.transportMode,
        enrollmentStatus: hosts.enrollmentStatus,
        status: hosts.status,
        nodeRoles: hosts.nodeRoles,
      })
      .from(hosts)
      .where(eq(hosts.id, targetHostId))
      .limit(1);

    if (!targetHost) {
      throw targetHostError("NOT_FOUND", "host_not_found", "The selected server was not found.");
    }
    if (targetHost.enrollmentStatus === "revoked") {
      throw targetHostError(
        "HOST_POLICY_DENIED",
        "host_revoked",
        "The selected server's enrollment has been revoked and cannot accept allocations.",
      );
    }
    if (targetHost.enrollmentStatus !== "enrolled") {
      throw targetHostError(
        "HOST_POLICY_DENIED",
        "host_not_enrolled",
        "The selected server is not enrolled and cannot host sites.",
      );
    }
    if (targetHost.status !== "ready") {
      throw targetHostError(
        "HOST_POLICY_DENIED",
        "host_not_ready",
        "The selected server is not ready for site placement.",
      );
    }
    if (!targetHost.nodeRoles.includes("worker")) {
      throw targetHostError(
        "HOST_POLICY_DENIED",
        "host_not_worker",
        "The selected server does not have the worker role and cannot host sites.",
      );
    }
    if (
      targetHost.transportMode === "remote-outbound" &&
      this.nodeRouter &&
      !this.nodeRouter.isTunnelConnected(targetHost.id, "docker-executor")
    ) {
      throw new ControlPlaneError(
        "NODE_TUNNEL_OFFLINE",
        "The server hosting this resource is temporarily unavailable. Try again in a moment.",
        {
          retryable: true,
          details: [
            {
              field: "targetHostId",
              message: "The selected remote server is currently unreachable.",
              reason: "node_tunnel_offline",
            },
          ],
        },
      );
    }
  }

  /**
   * Verifies target host & organization admission inside the enqueue transaction (matching
   * `ensureSiteHostAllocationTransactional` rules without mutating `sites.hostAllocationId` prematurely).
   */
  async #assertTargetHostAdmittedInTx(
    tx: DatabaseExecutor,
    targetHostId: string,
    organizationId: string,
  ): Promise<void> {
    const [host] = await tx
      .select()
      .from(hosts)
      .where(eq(hosts.id, targetHostId))
      .limit(1);

    if (!host) {
      throw targetHostError("NOT_FOUND", "host_not_found", "The selected server was not found.");
    }
    if (host.enrollmentStatus === "revoked") {
      throw targetHostError(
        "HOST_POLICY_DENIED",
        "host_revoked",
        "The selected server's enrollment has been revoked and cannot accept allocations.",
      );
    }
    if (host.enrollmentStatus !== "enrolled") {
      throw targetHostError(
        "HOST_POLICY_DENIED",
        "host_not_enrolled",
        "The selected server is not enrolled and cannot host sites.",
      );
    }
    if (host.status !== "ready") {
      throw targetHostError(
        "HOST_POLICY_DENIED",
        "host_not_ready",
        "The selected server is not ready for site placement.",
      );
    }
    if (!host.nodeRoles.includes("worker")) {
      throw targetHostError(
        "HOST_POLICY_DENIED",
        "host_not_worker",
        "The selected server does not have the worker role and cannot host sites.",
      );
    }

    const pool = host.nodePoolId
      ? (await tx.select().from(nodePools).where(eq(nodePools.id, host.nodePoolId)).limit(1))[0] ??
        null
      : null;

    if (pool) {
      if (pool.status !== "active") {
        throw targetHostError(
          "HOST_POLICY_DENIED",
          "pool_not_active",
          "The selected node pool is not active for site placement.",
        );
      }
      if (pool.isolationPolicy === "shared" && !isSnapshotSharedReady(host.sharedReadinessSnapshot)) {
        throw targetHostError(
          "SHARED_MODE_GATED",
          "shared_mode_gated",
          "The selected server in the shared pool is not shared-ready.",
        );
      }
      if (
        pool.isolationPolicy === "dedicated" &&
        organizationId !== PLATFORM_OPS_ORG_ID &&
        pool.dedicatedOrganizationId !== null &&
        pool.dedicatedOrganizationId !== organizationId
      ) {
        throw targetHostError(
          "DEDICATED_HOST_OCCUPIED",
          "dedicated_host_occupied",
          "The selected dedicated node pool is already assigned to another organization.",
        );
      }
    }

    const [existingActive] = await tx
      .select({ id: hostAllocations.id })
      .from(hostAllocations)
      .where(
        and(
          eq(hostAllocations.organizationId, organizationId),
          eq(hostAllocations.hostId, host.id),
          eq(hostAllocations.status, "active"),
        ),
      )
      .limit(1);
    if (existingActive) {
      return;
    }

    const existing = await tx
      .select()
      .from(hostAllocations)
      .where(eq(hostAllocations.hostId, host.id));

    const denyAdmission = (code: ErrorCode | null, message: string): never => {
      const resolvedCode = code ?? "HOST_POLICY_DENIED";
      const reason =
        resolvedCode === "DEDICATED_HOST_OCCUPIED"
          ? "dedicated_host_occupied"
          : resolvedCode === "SHARED_MODE_GATED"
            ? "shared_mode_gated"
            : "host_policy_denied";
      const safeMessage =
        resolvedCode === "DEDICATED_HOST_OCCUPIED"
          ? "The selected dedicated server is already occupied by another organization."
          : message;
      throw targetHostError(resolvedCode, reason, safeMessage);
    };

    if (pool) {
      if (pool.isolationPolicy === "shared") {
        return;
      }
      const admission = evaluateHostAllocationAdmission(host, organizationId, existing, "dedicated");
      if (!admission.admitted) {
        denyAdmission(admission.errorCode, admission.reason);
      }
      return;
    }

    const admission = evaluateHostAllocationAdmission(
      host,
      organizationId,
      existing,
      host.hostingMode,
    );
    if (!admission.admitted) {
      denyAdmission(admission.errorCode, admission.reason);
    }
  }

  /** Operation, request hash, backup id, and selected target of an earlier restore of this site queued with the same idempotency key, if any. */
  async #replayedRestore(
    site: BackupSiteRef,
    idempotencyKey: string,
  ): Promise<
    | {
        readonly operationId: string;
        readonly requestHash: string | null;
        readonly backupId: string;
        readonly restoreTargetId: string | null;
        readonly restoreTargetKind: BackupTargetKind | null;
      }
    | undefined
  > {
    const [evt] = await this.dbClient.db
      .select({
        backupId: sql<string | null>`${outboxEvents.payload}->>'backupId'`,
        operationId: operations.id,
        requestHash: operations.requestHash,
      })
      .from(outboxEvents)
      .innerJoin(operations, sql`${operations.id} = ${outboxEvents.payload}->>'operationId'`)
      .where(
        and(
          eq(operations.organizationId, site.organizationId),
          eq(operations.idempotencyKey, idempotencyKey),
          eq(operations.kind, "site.backups.restore"),
          eq(operations.resourceType, "site"),
          eq(operations.resourceId, site.id),
        ),
      )
      .limit(1);
    if (!evt?.backupId) {
      return undefined;
    }
    const [bkp] = await this.dbClient.db
      .select({ restoreTargetId: siteBackups.restoreTargetId })
      .from(siteBackups)
      .where(and(eq(siteBackups.id, evt.backupId), eq(siteBackups.restoreOperationId, evt.operationId)))
      .limit(1);
    const restoreTargetId = bkp?.restoreTargetId ?? null;
    let restoreTargetKind: BackupTargetKind | null = null;
    if (restoreTargetId !== null) {
      const copies = (await listSiteBackupCopies(this.dbClient.db, [evt.backupId])).get(evt.backupId) ?? [];
      restoreTargetKind = copies.find((c) => c.targetId === restoreTargetId)?.targetKind ?? null;
    }
    return {
      operationId: evt.operationId,
      requestHash: evt.requestHash,
      backupId: evt.backupId,
      restoreTargetId,
      restoreTargetKind,
    };
  }

  async #enqueueBackupAction(opts: {
    readonly site: BackupSiteRef & { name: string };
    readonly actor: SiteBackupActor;
    readonly backupId: string;
    readonly copy: SelectedCopy;
    readonly idempotencyKey: string;
    readonly kind: "site.backups.restore" | "site.backups.download";
    readonly steps: readonly { readonly key: string; readonly label: string }[];
    readonly markRunning: (tx: DatabaseExecutor, operationId: string) => Promise<void>;
    readonly auditSuffix: "restore" | "restore.requested" | "download";
    readonly requestedTargetHostId?: string;
    readonly operationTargetHostId?: string | null;
    readonly isCrossHost?: boolean;
    readonly sourceHostId?: string | null;
    readonly validateInTx?: (tx: DatabaseExecutor) => Promise<void>;
  }): Promise<SiteBackupAcceptedDto> {
    const operationId = await this.dbClient.db.transaction(async (tx) => {
      const t = tx as unknown as HostingPanelDatabase;
      const effectiveTargetHostId =
        opts.operationTargetHostId !== undefined
          ? opts.operationTargetHostId
          : (await findSiteHostInfo(t, opts.site.id))?.hostId ?? null;
      const enqueued = await enqueueOperationTransactional(t, {
        organizationId: opts.site.organizationId,
        kind: opts.kind,
        resourceType: "site",
        resourceId: opts.site.id,
        requestedByUserId: opts.actor.auth.user.id,
        ...(effectiveTargetHostId ? { targetHostId: effectiveTargetHostId } : {}),
        idempotencyKey: opts.idempotencyKey,
        lockKey: `site:${opts.site.id}`,
        leaseDurationMs: BACKUP_LEASE_MS,
        steps: opts.steps,
        requestHash: requestHashOf(opts.backupId, opts.copy.targetId, opts.requestedTargetHostId),
        outboxPayload: { siteId: opts.site.id, backupId: opts.backupId },
      });

      if (enqueued.idempotentReplay) {
        const [replayedEvent] = await tx
          .select({ payload: outboxEvents.payload })
          .from(outboxEvents)
          .where(
            and(
              eq(outboxEvents.aggregateId, opts.site.id),
              sql`${outboxEvents.payload}->>'operationId' = ${enqueued.operation.id}`,
            ),
          )
          .limit(1);

        const replayedBackupId =
          replayedEvent &&
          typeof replayedEvent.payload === "object" &&
          replayedEvent.payload !== null
            ? (replayedEvent.payload as { backupId?: unknown }).backupId
            : undefined;

        if (replayedBackupId !== opts.backupId) {
          throw new ControlPlaneError(
            "IDEMPOTENCY_CONFLICT",
            "Idempotency key was already used for a different backup",
          );
        }
        return enqueued.operation.id;
      }

      if (opts.validateInTx) {
        await opts.validateInTx(tx);
      }

      // A restore would start the site's container again, so a site whose delete was asked, even one that
      // failed halfway, is refused here and leaves no operation behind (R195 1.2, #322). A download only reads.
      if (opts.kind === "site.backups.restore") await assertNoDeleteAsked(tx, opts.site.id);

      // Check heavy-action quota inside the transaction so a refusal leaves no operation behind.
      await assertHeavyActionAllowed(tx, opts.site.id, opts.actor, {
        id: enqueued.operation.id,
        submittedAt: enqueued.operation.submittedAt,
      });

      await opts.markRunning(tx, enqueued.operation.id);
      await appendUserBackupAudit(tx, opts.site, opts.actor, opts.auditSuffix, {
        requestId: resolveRequestId(opts.actor.req),
        backupId: opts.backupId,
        targetId: opts.copy.targetId,
        targetKind: opts.copy.targetKind,
        operationId: enqueued.operation.id,
        ...(opts.isCrossHost
          ? {
              targetHostId: effectiveTargetHostId,
              sourceHostId: opts.sourceHostId ?? null,
            }
          : {}),
      });

      return enqueued.operation.id;
    });

    return {
      siteId: opts.site.id,
      backupId: opts.backupId,
      operationId,
    };
  }
}
