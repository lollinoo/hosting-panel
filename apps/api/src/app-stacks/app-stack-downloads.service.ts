import { Inject, Injectable, Optional } from "@nestjs/common";
import {
  APP_STACK_ID_PATTERN,
  appStackArchiveFileName,
  isBackupAvailable,
  type AdminAppStackBackupDto,
  type AdminAppStackBackupsDto,
  type AdminAppStackDownloadAcceptedDto,
  type AppStackArchiveChunkDto,
  type BackupArchiveChunk,
  type PrepareAppStackDownloadInput,
} from "@hosting-panel/contracts";
import {
  clearAppStackArchive,
  enqueueAppStackDownloadTransactional,
  getAppStackBackup,
  listAppStackBackupCopies,
  listAppStackDownloadableBackups,
  type AppStackBackupCopyRow,
  type AppStackBackupRow,
  type DatabaseClient,
} from "@hosting-panel/database";
import type { DockerExecutorPort } from "@hosting-panel/executor-contracts";
import { appNotFound, appRefusal, guardedApp } from "../app-templates/app-template-errors.js";
import { ControlPlaneError } from "../common/control-plane.error.js";
import { canonicalRequestHash } from "../common/request-hash.js";
import { NodeRouterService, type ResolvedSiteExecutor } from "../nodes/node-router.service.js";
import { CONTROL_PLANE_CONFIG_TOKEN, DATABASE_CLIENT_TOKEN, DOCKER_EXECUTOR_TOKEN, type ControlPlaneRuntimeConfig } from "../tokens.js";
import { AdminAppStacksService } from "./admin-app-stacks.service.js";
import { appStackBackupsAvailable } from "./app-stack-backup-runtime.js";
import { mapAppStackError } from "./app-stack-errors.js";

/** One range of the archive to read. */
export interface AppStackArchiveReadQuery {
  readonly offset: number;
  readonly length: number;
}

/** Who asks and the key of the request: the server administrator's own. */
export interface AppStackDownloadRequest {
  readonly userId: string | null;
  readonly idempotencyKey: string;
}

function archivePreparingError(): ControlPlaneError {
  return new ControlPlaneError("RESOURCE_LOCKED", "This download is still being prepared. Try again in a moment.", {
    details: [{ reason: "archive_preparing", message: "archive_preparing" }],
  });
}

function archiveGoneError(): ControlPlaneError {
  return new ControlPlaneError("NOT_FOUND", "This download is no longer available. Prepare it again.", {
    details: [{ reason: "archive_gone", message: "archive_gone" }],
  });
}

function tunnelOfflineError(): ControlPlaneError {
  return new ControlPlaneError(
    "NODE_TUNNEL_OFFLINE",
    "The server hosting this resource is temporarily unavailable. Try again in a moment.",
    { retryable: true },
  );
}

/** The copy an archive is read from: the one asked for, else the first good one; none is the same 404 as no backup. */
function goodCopy(copies: readonly AppStackBackupCopyRow[], targetId: string | undefined): AppStackBackupCopyRow | null {
  const good = copies.filter((copy) => copy.status === "succeeded" && copy.snapshotId !== null);
  return (targetId === undefined ? good[0] : good.find((copy) => copy.targetId === targetId)) ?? null;
}

/** An archive the executor still holds: preparing, or ready and not past its time. */
function archiveIsActive(row: AppStackBackupRow, nowMs: number): boolean {
  if (row.archiveOperationId === null) return false;
  if (row.archiveStatus === "preparing") return true;
  return row.archiveStatus === "ready" && row.archiveReadyUntil !== null && row.archiveReadyUntil.getTime() > nowMs;
}

/**
 * The server administrator's download of one application backup as a tar archive (#61, ADR-0038 K13). It reads the
 * snapshot in the repository through the executor and never the application's volumes, so the application is not
 * stopped and keeps its status: the lock only keeps another action from starting while the archive is prepared. No
 * hourly limit applies to the administrator; the one archive kept per application, the lock and the executor-wide bound
 * on running jobs limit it.
 */
@Injectable()
export class AppStackDownloadsService {
  public constructor(
    @Inject(DATABASE_CLIENT_TOKEN) private readonly dbClient: DatabaseClient,
    @Inject(CONTROL_PLANE_CONFIG_TOKEN) private readonly config: ControlPlaneRuntimeConfig,
    @Inject(DOCKER_EXECUTOR_TOKEN) private readonly executor: DockerExecutorPort,
    @Inject(AdminAppStacksService) private readonly stacks: AdminAppStacksService,
    @Optional() @Inject(NodeRouterService) private readonly nodeRouter?: NodeRouterService,
  ) {}

  async #resolveExecutor(stackId: string): Promise<ResolvedSiteExecutor> {
    if (!this.nodeRouter) {
      return { hostId: null, isRemote: false, executor: this.executor };
    }
    return this.nodeRouter.getExecutorForAppStack(stackId, { requireAvailable: false });
  }

  /** The good backups of one application, newest first, with what each one's archive is doing. */
  public async list(stackId: string): Promise<AdminAppStackBackupsDto> {
    const { stack } = await this.stacks.require(stackId);
    let available = false;
    if (isBackupAvailable(this.config.runtimeBackend)) {
      try {
        const resolved = await this.#resolveExecutor(stack.id);
        available = appStackBackupsAvailable(resolved.executor, this.config.runtimeBackend);
      } catch {
        available = false;
      }
    }
    const rows = await listAppStackDownloadableBackups(this.dbClient.db, { organizationId: stack.organizationId, stackId: stack.id });
    const nowMs = Date.now();
    return {
      available,
      backups: rows.map(({ backup, destinations }): AdminAppStackBackupDto => {
        const active = archiveIsActive(backup, nowMs);
        return {
          id: backup.id,
          kind: backup.kind,
          startedAt: backup.startedAt.toISOString(),
          sizeBytes: backup.sizeBytes,
          destinations: destinations.map(({ targetId, name, kind }) => ({ targetId, name, kind })),
          archive:
            backup.archiveStatus === "preparing" && active
              ? { status: "preparing", readyUntil: null, problem: null }
              : backup.archiveStatus === "ready" && active
                ? { status: "ready", readyUntil: backup.archiveReadyUntil!.toISOString(), problem: null }
                : backup.archiveStatus === "failed"
                  ? { status: "failed", readyUntil: null, problem: backup.archiveProblem }
                  : null,
        };
      }),
    };
  }

  /**
   * Reuses the archive this backup already has (preparing, or ready and not past its time, from the same copy), else
   * queues its preparation. The application is not asked about: only a lock held by another action refuses.
   */
  public async prepare(
    stackId: string,
    backupId: string,
    input: PrepareAppStackDownloadInput,
    request: AppStackDownloadRequest,
  ): Promise<{ readonly organizationId: string; readonly targetId: string; readonly data: AdminAppStackDownloadAcceptedDto }> {
    this.#requireBackendAvailable();
    const { stack } = await this.stacks.require(stackId);
    await this.#requireStackExecutorAvailable(stack.id);
    const { row, copy } = await this.#requireBackup(stack.organizationId, stack.id, backupId, input.targetId);
    if (archiveIsActive(row, Date.now()) && row.archiveTargetId === copy.targetId) {
      return { organizationId: stack.organizationId, targetId: copy.targetId, data: { stackId: stack.id, backupId: row.id, operationId: row.archiveOperationId! } };
    }
    const requestHash = canonicalRequestHash({
      route: "admin.app_stack.backup.download",
      stackId: stack.id,
      backupId: row.id,
      targetId: copy.targetId,
    });
    const written = await guardedApp(mapAppStackError, () =>
      enqueueAppStackDownloadTransactional(this.dbClient.db, {
        stackId: stack.id,
        backupId: row.id,
        targetId: copy.targetId,
        requestedByUserId: request.userId,
        idempotencyKey: request.idempotencyKey,
        requestHash,
      }),
    );
    return {
      organizationId: stack.organizationId,
      targetId: copy.targetId,
      data: { stackId: stack.id, backupId: written.backup.id, operationId: written.operation.id },
    };
  }

  /** One range of the prepared archive; a preparing one is 409, one that is gone or past its time is 404. */
  public async readArchive(
    stackId: string,
    backupId: string,
    query: AppStackArchiveReadQuery,
  ): Promise<{ readonly organizationId: string; readonly operationId: string; readonly targetId: string; readonly data: AppStackArchiveChunkDto }> {
    this.#requireBackendAvailable();
    const { stack } = await this.stacks.require(stackId);
    const executor = await this.#requireStackExecutorAvailable(stack.id);
    const row = await this.#requireGoodBackup(stack.organizationId, stack.id, backupId);
    if (row.archiveStatus === "preparing" && row.archiveOperationId !== null) throw archivePreparingError();
    const operationId = row.archiveOperationId;
    const targetId = row.archiveTargetId;
    if (
      row.archiveStatus !== "ready" ||
      operationId === null ||
      targetId === null ||
      row.archiveReadyUntil === null ||
      row.archiveReadyUntil.getTime() <= Date.now()
    ) {
      if (row.archiveStatus === "ready" && operationId !== null) await clearAppStackArchive(this.dbClient.db, row.id, operationId);
      throw archiveGoneError();
    }

    let chunk: BackupArchiveChunk;
    try {
      chunk = await executor.backups({ action: "readArchive", jobId: operationId, offset: query.offset, length: query.length });
    } catch (err) {
      const code = typeof err === "object" && err !== null && "code" in err ? (err as { code?: unknown }).code : undefined;
      if (code === "NODE_TUNNEL_OFFLINE") {
        // Never clear archive metadata when the remote host is temporarily unreachable.
        throw tunnelOfflineError();
      }
      if (code === "NOT_FOUND") {
        // The executor lost or dropped the file ahead of the row: forget it now, so the page stops offering it.
        await clearAppStackArchive(this.dbClient.db, row.id, operationId);
        throw archiveGoneError();
      }
      if (code === "RESOURCE_LOCKED") throw archivePreparingError();
      const ambiguous =
        (typeof err === "object" && err !== null && (err as { ambiguousOutcome?: unknown }).ambiguousOutcome === true) ||
        code === "OPERATION_AMBIGUOUS";
      if (ambiguous) throw new ControlPlaneError("OPERATION_AMBIGUOUS", "Could not confirm the backup archive read.");
      if (code === "VALIDATION_ERROR") throw new ControlPlaneError("VALIDATION_ERROR", "The archive read range is invalid.");
      throw new ControlPlaneError("DOCKER_ENGINE_UNAVAILABLE", "Backup archive downloads are temporarily unavailable.");
    }

    return {
      organizationId: stack.organizationId,
      operationId,
      targetId,
      data: {
        dataBase64: chunk.dataBase64,
        size: chunk.size,
        eof: chunk.eof,
        fileName: appStackArchiveFileName(stack.name, row.startedAt),
      },
    };
  }

  #requireBackendAvailable(): void {
    if (!isBackupAvailable(this.config.runtimeBackend)) {
      const message = "Application backups are not available on this server.";
      throw appRefusal("NOT_SUPPORTED", message, { message, reason: "STACK_UNSUPPORTED_FEATURE" });
    }
  }

  async #requireStackExecutorAvailable(stackId: string): Promise<DockerExecutorPort> {
    const resolved = await this.#resolveExecutor(stackId);
    if (!appStackBackupsAvailable(resolved.executor, this.config.runtimeBackend)) {
      if (resolved.isRemote && !resolved.executor.isRuntimeAvailable) {
        throw tunnelOfflineError();
      }
      const message = "Application backups are not available on this server.";
      throw appRefusal("NOT_SUPPORTED", message, { message, reason: "STACK_UNSUPPORTED_FEATURE" });
    }
    return resolved.executor;
  }

  /** A backup of this application that ended good: a foreign, failed or absent one is the same 404. */
  async #requireGoodBackup(organizationId: string, stackId: string, backupId: string): Promise<AppStackBackupRow> {
    if (!APP_STACK_ID_PATTERN.test(backupId)) throw appNotFound();
    const row = await getAppStackBackup(this.dbClient.db, { organizationId, stackId, backupId });
    if (row === null || (row.status !== "succeeded" && row.status !== "partial")) throw appNotFound();
    return row;
  }

  async #requireBackup(
    organizationId: string,
    stackId: string,
    backupId: string,
    targetId: string | undefined,
  ): Promise<{ readonly row: AppStackBackupRow; readonly copy: AppStackBackupCopyRow }> {
    const row = await this.#requireGoodBackup(organizationId, stackId, backupId);
    const copy = goodCopy((await listAppStackBackupCopies(this.dbClient.db, [row.id], true)).get(row.id) ?? [], targetId);
    if (copy === null) throw appNotFound();
    return { row, copy };
  }
}
