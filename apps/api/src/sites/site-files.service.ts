import { Inject, Injectable, Optional } from "@nestjs/common";
import {
  ERROR_CODES,
  SITE_FILE_ERROR_REASONS,
  SITE_FILE_REASON_CODES,
  isIpcNonceRefusal,
  siteTypeKeyOf,
  type ErrorCode,
  type SiteFileArchiveRequest,
  type SiteFileChunkDto,
  type SiteFileErrorReason,
  type SiteFileExtractRequest,
  type SiteFileListDto,
  type SiteFileWriteResultDto,
  type SiteTypeKey,
} from "@hosting-panel/contracts";
import {
  and,
  appendAuditEvent,
  asc,
  enqueueOperationTransactional,
  eq,
  serviceInstances,
  sites,
  type DatabaseClient,
  type DatabaseExecutor,
  type HostingPanelDatabase,
} from "@hosting-panel/database";
import type {
  DockerExecutorPort,
  SiteFilesRequest,
  SiteFilesResult,
} from "@hosting-panel/executor-contracts";
import { ControlPlaneError, IPC_NONCE_REFUSED_MESSAGE } from "../common/control-plane.error.js";
import {
  NodeRouterService,
  TunnelDockerExecutorAdapter,
  type ResolvedSiteExecutor,
} from "../nodes/node-router.service.js";
import { SITE_TYPE_FILE_REASON_MESSAGES } from "../site-types/index.js";
import {
  CONTROL_PLANE_CONFIG_TOKEN,
  DATABASE_CLIENT_TOKEN,
  DOCKER_EXECUTOR_TOKEN,
  type ControlPlaneRuntimeConfig,
} from "../tokens.js";
import type { ManagedSiteAccepted } from "./managed-sites.service.js";

const AUDIT_PATH_MAX_CHARS = 256;
const AUDIT_BATCH_PATHS_MAX = 20;

export interface SiteFilesStepDef {
  readonly key: string;
  readonly label: string;
}

export const SITE_FILES_ARCHIVE_STEPS: readonly SiteFilesStepDef[] = [
  { key: "archive_files", label: "Create the archive" },
];

export const SITE_FILES_EXTRACT_STEPS: readonly SiteFilesStepDef[] = [
  { key: "extract_files", label: "Extract the archive" },
];

export interface SiteFilesSiteRef {
  readonly id: string;
  readonly organizationId: string;
  readonly status: string;
}

export interface SiteFilesActor {
  readonly id: string;
  readonly ipAddress?: string | null;
  readonly userAgent?: string | null;
  readonly requestId?: string | null;
  readonly actionPrefix?: "site.files" | "admin.site.files";
}

export interface SiteFileWriteInput {
  readonly path: string;
  readonly uploadId: string;
  readonly offset: number;
  readonly dataBase64: string;
  readonly final: boolean;
  readonly overwrite: boolean;
}

const SITE_FILE_REASON_SET: ReadonlySet<string> = new Set(SITE_FILE_ERROR_REASONS);
const ERROR_CODE_SET: ReadonlySet<string> = new Set(ERROR_CODES);

// The type module supplies its own reasons; a test checks every reason has a message.
const SAFE_REASON_MESSAGES = {
  invalid_path: "The file path is invalid.",
  not_a_directory: "The target path is not a folder.",
  is_a_directory: "The target path is a folder, not a file.",
  upload_mismatch: "The upload chunk does not match the active transfer.",
  not_a_zip: "The selected file is not a valid zip archive.",
  archive_unsafe: "The archive contains unsafe file entries.",
  not_found: "The requested file or folder was not found.",
  exists: "A file or folder already exists at the destination.",
  protected: "This file or folder is protected and cannot be modified.",
  too_large: "The file exceeds the maximum allowed size.",
  archive_limit: "The archive exceeds the maximum allowed size or entry count.",
  disk_full: "There is not enough storage space left for this site.",
  zip_unavailable: "Archive operations are temporarily unavailable.",
  not_ready: "Site files are not available until the site finishes updating.",
  files_missing: "The files for the import are not complete. Upload them again.",
  staging_unsafe: "An earlier import is not finished. Restore a copy from Backups first.",
  dump_not_sql: "The database export is not an SQL file.",
  ...SITE_TYPE_FILE_REASON_MESSAGES,
} as Readonly<Record<SiteFileErrorReason, string>>;

const SAFE_CODE_MESSAGES: Partial<Readonly<Record<ErrorCode, string>>> = {
  VALIDATION_ERROR: "The file request is invalid.",
  NOT_FOUND: "The requested file or folder was not found.",
  ALREADY_EXISTS: "A file or folder already exists at the destination.",
  PERMISSION_DENIED: "This file action was refused.",
  QUOTA_EXCEEDED: "The site storage limit has been reached.",
  RESOURCE_LOCKED: "Another operation is currently in progress for this site.",
  NOT_SUPPORTED: "This file action is not supported.",
  HOST_POLICY_DENIED: "This file action was blocked by safety policy.",
  OPERATION_AMBIGUOUS: "The file operation outcome could not be confirmed.",
  OPERATION_INTERRUPTED: "This file operation was interrupted before it finished.",
  DOCKER_ENGINE_UNAVAILABLE: "File operations are temporarily unavailable.",
  NODE_TUNNEL_OFFLINE: "The server hosting this site is temporarily unavailable. Try again in a moment.",
};

function safeMessageForCode(code: ErrorCode): string {
  return SAFE_CODE_MESSAGES[code] ?? "The file operation failed.";
}

/** Builds a ControlPlaneError for a known R2 file error reason without leaking raw messages. */
export function siteFileReasonError(reason: SiteFileErrorReason): ControlPlaneError {
  const message = SAFE_REASON_MESSAGES[reason];
  return new ControlPlaneError(SITE_FILE_REASON_CODES[reason], message, {
    details: [{ message, reason }],
  });
}

/**
 * Maps any executor/IPC failure onto a customer-safe ControlPlaneError per ruling R2.
 * Exposes a `reason` detail ONLY when the error message matches `SITE_FILE_ERROR_REASONS`.
 */
export function mapSiteFileExecutorError(err: unknown): ControlPlaneError {
  if (err instanceof ControlPlaneError) {
    return err;
  }
  // The executor refused the API's own call for its nonce: it did nothing, and the caller's key is not at fault.
  if (isIpcNonceRefusal(err)) {
    return new ControlPlaneError("DOCKER_ENGINE_UNAVAILABLE", IPC_NONCE_REFUSED_MESSAGE, { retryable: true });
  }

  const rawMessage = err instanceof Error ? err.message : "";
  if (SITE_FILE_REASON_SET.has(rawMessage)) {
    return siteFileReasonError(rawMessage as SiteFileErrorReason);
  }

  const ambiguous =
    typeof err === "object" &&
    err !== null &&
    (err as { ambiguousOutcome?: unknown }).ambiguousOutcome === true;
  if (ambiguous) {
    return new ControlPlaneError(
      "OPERATION_AMBIGUOUS",
      safeMessageForCode("OPERATION_AMBIGUOUS"),
    );
  }

  const rawCode =
    typeof err === "object" && err !== null && "code" in err
      ? (err as { code?: unknown }).code
      : undefined;
  // An UNAUTHENTICATED here is the executor refusing the API's signature, not the customer's session.
  const code: ErrorCode =
    typeof rawCode === "string" && rawCode !== "UNAUTHENTICATED" && ERROR_CODE_SET.has(rawCode)
      ? (rawCode as ErrorCode)
      : "DOCKER_ENGINE_UNAVAILABLE";

  return new ControlPlaneError(
    code,
    safeMessageForCode(code),
    code === "NODE_TUNNEL_OFFLINE" ? { retryable: true } : undefined,
  );
}

function truncateAuditPath(path: string): string {
  return path.length <= AUDIT_PATH_MAX_CHARS ? path : path.slice(0, AUDIT_PATH_MAX_CHARS);
}

function truncateAuditPaths(paths: readonly string[]): readonly string[] {
  return paths.slice(0, AUDIT_BATCH_PATHS_MAX).map(truncateAuditPath);
}

/**
 * Verifies site readiness and runtime availability, returning the web service instance ID.
 * Shared by both sync controller operations and the async archive/extract applier.
 */
export async function resolveSiteFilesServiceId(
  db: HostingPanelDatabase,
  executor: DockerExecutorPort,
  config: ControlPlaneRuntimeConfig,
  site: SiteFilesSiteRef,
  options?: { readonly isRemote?: boolean },
): Promise<string> {
  if (site.status === "deploying" || site.status === "maintenance") {
    throw siteFileReasonError("not_ready");
  }
  if (config.runtimeBackend === "disabled") {
    throw new ControlPlaneError(
      "NOT_SUPPORTED",
      "Site file management is not available when the runtime backend is disabled.",
    );
  }
  if (!executor.isRuntimeAvailable) {
    if (options?.isRemote || executor instanceof TunnelDockerExecutorAdapter) {
      throw new ControlPlaneError(
        "NODE_TUNNEL_OFFLINE",
        SAFE_CODE_MESSAGES.NODE_TUNNEL_OFFLINE!,
        { retryable: true },
      );
    }
    throw new ControlPlaneError(
      "NOT_SUPPORTED",
      "Site file management is not available when the runtime backend is disabled.",
    );
  }

  const [service] = await db
    .select({ id: serviceInstances.id })
    .from(serviceInstances)
    .where(
      and(
        eq(serviceInstances.siteId, site.id),
        eq(serviceInstances.organizationId, site.organizationId),
      ),
    )
    .orderBy(asc(serviceInstances.createdAt), asc(serviceInstances.id))
    .limit(1);

  if (!service) {
    throw siteFileReasonError("not_ready");
  }
  return service.id;
}

/**
 * Domain service for site webroot file operations and async archive/extract queueing.
 * Methods accept `(site, actor, input)` with no HTTP/controller coupling so future admin endpoints can reuse them directly.
 */
@Injectable()
export class SiteFilesService {
  public constructor(
    @Inject(DATABASE_CLIENT_TOKEN) private readonly dbClient: DatabaseClient,
    @Inject(DOCKER_EXECUTOR_TOKEN) private readonly dockerExecutor: DockerExecutorPort,
    @Inject(CONTROL_PLANE_CONFIG_TOKEN) private readonly config: ControlPlaneRuntimeConfig,
    @Optional() @Inject(NodeRouterService) private readonly nodeRouter?: NodeRouterService,
  ) {}

  /** Lists directory entries within a managed site's webroot. */
  public async list(
    site: SiteFilesSiteRef,
    _actor: SiteFilesActor,
    input: { readonly path: string },
  ): Promise<SiteFileListDto> {
    return await this.#callExecutor(site, (serviceInstanceId) => ({
      serviceInstanceId,
      op: "list",
      path: input.path,
    }));
  }

  /** Reads a bounded byte chunk from a managed site file. */
  public async read(
    site: SiteFilesSiteRef,
    _actor: SiteFilesActor,
    input: { readonly path: string; readonly offset: number; readonly length: number },
  ): Promise<SiteFileChunkDto> {
    return await this.#callExecutor(site, (serviceInstanceId) => ({
      serviceInstanceId,
      op: "read",
      path: input.path,
      offset: input.offset,
      length: input.length,
    }));
  }

  /** Writes a chunk of an upload and records one audit row when `final` is true. */
  public async write(
    site: SiteFilesSiteRef,
    actor: SiteFilesActor,
    input: SiteFileWriteInput,
  ): Promise<SiteFileWriteResultDto> {
    const result = await this.#callExecutor(site, (serviceInstanceId) => ({
      serviceInstanceId,
      op: "write",
      path: input.path,
      uploadId: input.uploadId,
      offset: input.offset,
      dataBase64: input.dataBase64,
      final: input.final,
      overwrite: input.overwrite,
    }));

    if (input.final) {
      await this.#recordFileAudit(site, actor, "upload", {
        path: truncateAuditPath(input.path),
        size: result.received,
      });
    }
    return result;
  }

  /** Creates a folder inside the site's webroot and audits the mutation. */
  public async mkdir(
    site: SiteFilesSiteRef,
    actor: SiteFilesActor,
    input: { readonly path: string },
  ): Promise<void> {
    await this.#callExecutor(site, (serviceInstanceId) => ({
      serviceInstanceId,
      op: "mkdir",
      path: input.path,
    }));
    await this.#recordFileAudit(site, actor, "folder.create", {
      path: truncateAuditPath(input.path),
    });
  }

  /** Moves or renames a file/folder inside the site's webroot and audits the mutation. */
  public async move(
    site: SiteFilesSiteRef,
    actor: SiteFilesActor,
    input: { readonly from: string; readonly to: string },
  ): Promise<void> {
    await this.#callExecutor(site, (serviceInstanceId) => ({
      serviceInstanceId,
      op: "move",
      from: input.from,
      to: input.to,
    }));
    await this.#recordFileAudit(site, actor, "move", {
      from: truncateAuditPath(input.from),
      to: truncateAuditPath(input.to),
    });
  }

  /** Deletes one or more relative paths from the site's webroot and audits once with capped paths. */
  public async remove(
    site: SiteFilesSiteRef,
    actor: SiteFilesActor,
    input: { readonly paths: readonly string[] },
  ): Promise<void> {
    await this.#callExecutor(site, (serviceInstanceId) => ({
      serviceInstanceId,
      op: "delete",
      paths: [...input.paths],
    }));
    await this.#recordFileAudit(site, actor, "delete", {
      paths: truncateAuditPaths(input.paths),
      count: input.paths.length,
    });
  }

  /** Enqueues an asynchronous zip creation operation under the site's operation lock. */
  public async enqueueArchive(
    site: SiteFilesSiteRef,
    actor: SiteFilesActor,
    input: { readonly body: SiteFileArchiveRequest; readonly idempotencyKey: string },
  ): Promise<ManagedSiteAccepted> {
    return await this.#enqueueFileOp(site, actor, {
      kind: "site.files.archive",
      idempotencyKey: input.idempotencyKey,
      steps: SITE_FILES_ARCHIVE_STEPS,
      outboxPayload: { op: "archive", paths: input.body.paths, to: input.body.to },
      auditSuffix: "archive",
      auditDetails: {
        paths: truncateAuditPaths(input.body.paths),
        count: input.body.paths.length,
        to: truncateAuditPath(input.body.to),
      },
    });
  }

  /** Enqueues an asynchronous zip extraction operation under the site's operation lock. */
  public async enqueueExtract(
    site: SiteFilesSiteRef,
    actor: SiteFilesActor,
    input: { readonly body: SiteFileExtractRequest; readonly idempotencyKey: string },
  ): Promise<ManagedSiteAccepted> {
    return await this.#enqueueFileOp(site, actor, {
      kind: "site.files.extract",
      idempotencyKey: input.idempotencyKey,
      steps: SITE_FILES_EXTRACT_STEPS,
      outboxPayload: { op: "extract", path: input.body.path, to: input.body.to },
      auditSuffix: "extract",
      auditDetails: {
        path: truncateAuditPath(input.body.path),
        to: truncateAuditPath(input.body.to),
      },
    });
  }

  async #enqueueFileOp(
    site: SiteFilesSiteRef,
    actor: SiteFilesActor,
    spec: {
      readonly kind: "site.files.archive" | "site.files.extract";
      readonly idempotencyKey: string;
      readonly steps: readonly SiteFilesStepDef[];
      readonly outboxPayload: Record<string, unknown>;
      readonly auditSuffix: "archive" | "extract";
      readonly auditDetails: Record<string, unknown>;
    },
  ): Promise<ManagedSiteAccepted> {
    await this.#siteType(site);
    const { hostId, isRemote, executor } = await this.#resolveExecutor(site.id);
    await resolveSiteFilesServiceId(
      this.dbClient.db,
      executor,
      this.config,
      site,
      { isRemote },
    );

    // The operation and its row are saved together: a run is never queued without its row, and a repeat adds none.
    const operationId = await this.dbClient.db.transaction(async (tx) => {
      const enqueued = await enqueueOperationTransactional(tx as unknown as HostingPanelDatabase, {
        organizationId: site.organizationId,
        kind: spec.kind,
        resourceType: "site",
        resourceId: site.id,
        requestedByUserId: actor.id,
        ...(hostId ? { targetHostId: hostId } : {}),
        idempotencyKey: spec.idempotencyKey,
        lockKey: `site:${site.id}`,
        steps: [...spec.steps],
        outboxPayload: spec.outboxPayload,
      });
      if (!enqueued.idempotentReplay) {
        await this.#recordFileAudit(
          site,
          actor,
          spec.auditSuffix,
          { ...spec.auditDetails, operationId: enqueued.operation.id },
          tx,
        );
      }
      return enqueued.operation.id;
    });

    return { siteId: site.id, operationId };
  }

  async #callExecutor<R extends SiteFilesRequest>(
    site: SiteFilesSiteRef,
    buildReq: (serviceInstanceId: string) => R,
  ): Promise<SiteFilesResult<R["op"]>> {
    const siteType = await this.#siteType(site);
    const { isRemote, executor } = await this.#resolveExecutor(site.id);
    const serviceInstanceId = await resolveSiteFilesServiceId(
      this.dbClient.db,
      executor,
      this.config,
      site,
      { isRemote },
    );
    try {
      return await executor.siteFiles({ ...buildReq(serviceInstanceId), siteType });
    } catch (err) {
      throw mapSiteFileExecutorError(err);
    }
  }

  async #resolveExecutor(siteId: string): Promise<ResolvedSiteExecutor> {
    if (!this.nodeRouter) {
      return { hostId: null, isRemote: false, executor: this.dockerExecutor };
    }
    return this.nodeRouter.getExecutorForSite(siteId, { requireAvailable: false });
  }

  /** The site's known type key; a row of no known type is not a managed site. */
  async #siteType(site: SiteFilesSiteRef): Promise<SiteTypeKey> {
    const [row] = await this.dbClient.db
      .select({ siteType: sites.siteType })
      .from(sites)
      .where(and(eq(sites.id, site.id), eq(sites.organizationId, site.organizationId)));
    const siteType = siteTypeKeyOf(row?.siteType);
    if (!siteType) throw new ControlPlaneError("NOT_FOUND", "Requested organization or resource was not found.");
    return siteType;
  }

  async #recordFileAudit(
    site: SiteFilesSiteRef,
    actor: SiteFilesActor,
    actionSuffix: "upload" | "folder.create" | "move" | "delete" | "archive" | "extract",
    details: Record<string, unknown>,
    db: DatabaseExecutor = this.dbClient.db,
  ): Promise<void> {
    const prefix = actor.actionPrefix ?? "site.files";
    await appendAuditEvent(db, {
      actorId: actor.id,
      actorType: "user",
      organizationId: site.organizationId,
      action: `${prefix}.${actionSuffix}`,
      targetType: "site",
      targetId: site.id,
      ipAddress: actor.ipAddress ?? null,
      userAgent: actor.userAgent ?? null,
      details: {
        outcome: "succeeded",
        ...(actor.requestId ? { requestId: actor.requestId } : {}),
        ...details,
      },
    });
  }
}
