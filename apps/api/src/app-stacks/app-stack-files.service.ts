import { Inject, Injectable, Optional } from "@nestjs/common";
import {
  APP_STACK_ID_PATTERN,
  APP_STACK_KEY_PATTERN,
  ERROR_CODES,
  SITE_FILE_ERROR_REASONS,
  appStackLockKey,
  appStackTaskQueueKey,
  isIpcNonceRefusal,
  type ErrorCode,
  type SiteFileChunkDto,
  type SiteFileErrorReason,
  type SiteFileListDto,
  type SiteFileWriteResultDto,
} from "@hosting-panel/contracts";
import {
  ACTIVE_OPERATION_LOCK_STATUSES,
  and,
  appStacks,
  eq,
  inArray,
  isNull,
  listAppStackVolumes,
  operations,
  type DatabaseClient,
} from "@hosting-panel/database";
import { isAppStackFilesExecutor, type AppStackFilesRequest, type AppStackFilesResult, type DockerExecutorPort } from "@hosting-panel/executor-contracts";
import type { FastifyRequest } from "fastify";
import { AuthzContextService, type AuthenticatedRequestContext } from "../auth/authz-context.service.js";
import { ControlPlaneError, IPC_NONCE_REFUSED_MESSAGE } from "../common/control-plane.error.js";
import { NodeRouterService } from "../nodes/node-router.service.js";
import { siteFileReasonError } from "../sites/site-files.service.js";
import { CONTROL_PLANE_CONFIG_TOKEN, DATABASE_CLIENT_TOKEN, DOCKER_EXECUTOR_TOKEN, type ControlPlaneRuntimeConfig } from "../tokens.js";
import { appNotFound } from "../app-templates/app-template-errors.js";

// The audit rows name the application, the volume's key and relative paths cut to these sizes (the sites' own); never a
// Docker name, a host path or a byte of content.
const AUDIT_PATH_MAX_CHARS = 256;
const AUDIT_BATCH_PATHS_MAX = 20;

export interface AppStackFileWriteInput {
  readonly path: string;
  readonly uploadId: string;
  readonly offset: number;
  readonly dataBase64: string;
  readonly final: boolean;
  readonly overwrite: boolean;
}

const REASON_SET: ReadonlySet<string> = new Set(SITE_FILE_ERROR_REASONS);
const ERROR_CODE_SET: ReadonlySet<string> = new Set(ERROR_CODES);

// The sites' reasons, worded for an application's volume where the site's sentence says «site».
const APP_REASON_MESSAGES: Partial<Readonly<Record<SiteFileErrorReason, string>>> = {
  disk_full: "There is not enough storage space left for this application.",
  not_ready: "The files of this application are not available right now.",
};

// Fixed public sentences: an executor's own text never reaches the client.
const CODE_MESSAGES: Partial<Readonly<Record<ErrorCode, string>>> = {
  VALIDATION_ERROR: "The file request is invalid.",
  NOT_FOUND: "The requested file or folder was not found.",
  ALREADY_EXISTS: "A file or folder already exists at the destination.",
  PERMISSION_DENIED: "This file action was refused.",
  QUOTA_EXCEEDED: "There is not enough storage space left for this application.",
  HOST_POLICY_DENIED: "This file action was blocked by safety policy.",
  OPERATION_AMBIGUOUS: "The file operation outcome could not be confirmed.",
  OPERATION_INTERRUPTED: "This file operation was interrupted before it finished.",
  NODE_TUNNEL_OFFLINE: "The server hosting this resource is temporarily unavailable. Try again in a moment.",
};

export const APP_FILES_NOT_STOPPED = "Stop the application to open its files.";
export const APP_FILES_CHANGING = "A change or a task of the application is running. Open its files when it ends.";
const APP_FILES_BUSY = "The application is not at rest, or another change of it is running. Stop it, then open its files.";
const APP_FILES_UNAVAILABLE = "The files of an application are not available right now. Try again in a few minutes.";

const notStopped = (message: string, reason: "app_not_stopped" | "app_changing") =>
  new ControlPlaneError("RESOURCE_LOCKED", message, { details: [{ reason, message }] });

/** Every executor or IPC failure as one customer-safe error; only a known file reason and a closed code come through. */
export function mapAppStackFilesError(err: unknown): ControlPlaneError {
  if (err instanceof ControlPlaneError) return err;
  if (isIpcNonceRefusal(err)) return new ControlPlaneError("DOCKER_ENGINE_UNAVAILABLE", IPC_NONCE_REFUSED_MESSAGE, { retryable: true });

  const message = err instanceof Error ? err.message : "";
  if (REASON_SET.has(message)) {
    const reason = message as SiteFileErrorReason;
    const known = siteFileReasonError(reason);
    const own = APP_REASON_MESSAGES[reason];
    return own === undefined ? known : new ControlPlaneError(known.code, own, { details: [{ message: own, reason }] });
  }
  if (typeof err === "object" && err !== null && (err as { ambiguousOutcome?: unknown }).ambiguousOutcome === true) {
    return new ControlPlaneError("OPERATION_AMBIGUOUS", CODE_MESSAGES.OPERATION_AMBIGUOUS!);
  }
  const rawCode = typeof err === "object" && err !== null && "code" in err ? (err as { code?: unknown }).code : undefined;
  // The executor refusing a running or changing application: the same answer as the API's own check.
  if (rawCode === "RESOURCE_LOCKED") return notStopped(APP_FILES_BUSY, "app_changing");
  // A missing port or an engine that cannot be reached: one answer. An UNAUTHENTICATED is the executor refusing the API's signature.
  if (rawCode === "NOT_SUPPORTED" || rawCode === "UNAUTHENTICATED") return new ControlPlaneError("DOCKER_ENGINE_UNAVAILABLE", APP_FILES_UNAVAILABLE);
  const code: ErrorCode = typeof rawCode === "string" && ERROR_CODE_SET.has(rawCode) ? (rawCode as ErrorCode) : "DOCKER_ENGINE_UNAVAILABLE";
  return new ControlPlaneError(
    code,
    CODE_MESSAGES[code] ?? "The file operation failed.",
    code === "NODE_TUNNEL_OFFLINE" ? { retryable: true } : undefined,
  );
}

const cutPath = (path: string): string => (path.length <= AUDIT_PATH_MAX_CHARS ? path : path.slice(0, AUDIT_PATH_MAX_CHARS));
const cutPaths = (paths: readonly string[]): readonly string[] => paths.slice(0, AUDIT_BATCH_PATHS_MAX).map(cutPath);

/** What the checks of the API found: the application, its customer, and its host executor. */
interface FilesTarget {
  readonly stackId: string;
  readonly organizationId: string;
  readonly volumeKey: string;
  readonly executor: DockerExecutorPort;
}

/**
 * The files of one volume of a customer's application, for a server administrator (ADR-0045). The API's checks are
 * advisory and spend nothing: the application and its volume, a running change or task, the stored status. The executor
 * decides again, from the containers themselves, and is the one that is believed.
 */
@Injectable()
export class AppStackFilesService {
  public constructor(
    @Inject(DATABASE_CLIENT_TOKEN) private readonly dbClient: DatabaseClient,
    @Inject(DOCKER_EXECUTOR_TOKEN) private readonly executor: DockerExecutorPort,
    @Inject(CONTROL_PLANE_CONFIG_TOKEN) private readonly config: ControlPlaneRuntimeConfig,
    @Inject(AuthzContextService) private readonly authz: AuthzContextService,
    @Optional() @Inject(NodeRouterService) private readonly nodeRouter?: NodeRouterService,
  ) {}

  public async list(stackId: string, volumeKey: string, input: { readonly path: string }): Promise<SiteFileListDto> {
    const target = await this.#target(stackId, volumeKey);
    return await this.#call(target, { ...refOf(target), op: "list", path: input.path });
  }

  /** A read leaves one audit row, at the first chunk: the file was opened or downloaded. */
  public async read(
    auth: AuthenticatedRequestContext,
    req: FastifyRequest,
    stackId: string,
    volumeKey: string,
    input: { readonly path: string; readonly offset: number; readonly length: number },
  ): Promise<SiteFileChunkDto> {
    const target = await this.#target(stackId, volumeKey);
    const result = await this.#call(target, { ...refOf(target), op: "read", path: input.path, offset: input.offset, length: input.length });
    if (input.offset === 0) await this.#audit(auth, req, target, "read", { path: cutPath(input.path) });
    return result;
  }

  /** One chunk of an upload; the last one leaves an audit row. */
  public async write(
    auth: AuthenticatedRequestContext,
    req: FastifyRequest,
    stackId: string,
    volumeKey: string,
    input: AppStackFileWriteInput,
  ): Promise<SiteFileWriteResultDto> {
    const target = await this.#target(stackId, volumeKey);
    const result = await this.#call(target, {
      ...refOf(target),
      op: "write",
      path: input.path,
      uploadId: input.uploadId,
      offset: input.offset,
      dataBase64: input.dataBase64,
      final: input.final,
      overwrite: input.overwrite,
    });
    if (input.final) await this.#audit(auth, req, target, "upload", { path: cutPath(input.path), size: result.received });
    return result;
  }

  public async mkdir(auth: AuthenticatedRequestContext, req: FastifyRequest, stackId: string, volumeKey: string, input: { readonly path: string }): Promise<void> {
    const target = await this.#target(stackId, volumeKey);
    await this.#call(target, { ...refOf(target), op: "mkdir", path: input.path });
    await this.#audit(auth, req, target, "folder.create", { path: cutPath(input.path) });
  }

  public async move(
    auth: AuthenticatedRequestContext,
    req: FastifyRequest,
    stackId: string,
    volumeKey: string,
    input: { readonly from: string; readonly to: string },
  ): Promise<void> {
    const target = await this.#target(stackId, volumeKey);
    await this.#call(target, { ...refOf(target), op: "move", from: input.from, to: input.to });
    await this.#audit(auth, req, target, "move", { from: cutPath(input.from), to: cutPath(input.to) });
  }

  public async remove(
    auth: AuthenticatedRequestContext,
    req: FastifyRequest,
    stackId: string,
    volumeKey: string,
    input: { readonly paths: readonly string[] },
  ): Promise<void> {
    const target = await this.#target(stackId, volumeKey);
    await this.#call(target, { ...refOf(target), op: "delete", paths: [...input.paths] });
    await this.#audit(auth, req, target, "delete", { paths: cutPaths(input.paths), count: input.paths.length });
  }

  /**
   * The checks that spend nothing, in this order: the application and its volume (a volume that is not present, an
   * unknown key and another application's look the same), the runtime, a change or a task that runs, the stored status.
   */
  async #target(stackId: string, volumeKey: string): Promise<FilesTarget> {
    if (!APP_STACK_ID_PATTERN.test(stackId) || !APP_STACK_KEY_PATTERN.test(volumeKey)) throw appNotFound();
    const db = this.dbClient.db;
    const [stack] = await db.select().from(appStacks).where(and(eq(appStacks.id, stackId), isNull(appStacks.deletedAt))).limit(1);
    if (!stack) throw appNotFound();
    const { organizationId } = stack;
    const volumes = await listAppStackVolumes(db, { organizationId, stackId });
    if (!volumes.some((v) => v.volumeKey === volumeKey && v.status === "present")) throw appNotFound();

    if (this.config.runtimeBackend === "disabled") {
      throw new ControlPlaneError("DOCKER_ENGINE_UNAVAILABLE", APP_FILES_UNAVAILABLE);
    }
    const resolved = this.nodeRouter
      ? await this.nodeRouter.getExecutorForAppStack(stackId, { requireAvailable: false })
      : { hostId: null, isRemote: false, executor: this.executor };
    if (!resolved.executor.isRuntimeAvailable) {
      if (resolved.isRemote) {
        throw new ControlPlaneError("NODE_TUNNEL_OFFLINE", CODE_MESSAGES.NODE_TUNNEL_OFFLINE!, { retryable: true });
      }
      throw new ControlPlaneError("DOCKER_ENGINE_UNAVAILABLE", APP_FILES_UNAVAILABLE);
    }
    if (!isAppStackFilesExecutor(resolved.executor)) {
      throw new ControlPlaneError("DOCKER_ENGINE_UNAVAILABLE", APP_FILES_UNAVAILABLE);
    }
    // Whatever holds the lock, or waits in the lane of the tasks: neither is a state the files may be opened in.
    const [lock] = await db
      .select({ id: operations.id })
      .from(operations)
      .where(and(inArray(operations.lockKey, [appStackLockKey(stackId), appStackTaskQueueKey(stackId)]), inArray(operations.status, [...ACTIVE_OPERATION_LOCK_STATUSES])))
      .limit(1);
    if (lock) throw notStopped(APP_FILES_CHANGING, "app_changing");
    // The stored status, not the one a page shows: «unknown» is a stale observation and not a stopped application either.
    if (stack.status !== "stopped") throw notStopped(APP_FILES_NOT_STOPPED, "app_not_stopped");
    return { stackId, organizationId, volumeKey, executor: resolved.executor };
  }

  async #call<R extends AppStackFilesRequest>(target: FilesTarget, request: R): Promise<AppStackFilesResult<R["op"]>> {
    const executor = target.executor;
    if (!isAppStackFilesExecutor(executor)) throw new ControlPlaneError("DOCKER_ENGINE_UNAVAILABLE", APP_FILES_UNAVAILABLE);
    try {
      return await executor.appStackFiles(request);
    } catch (err) {
      throw mapAppStackFilesError(err);
    }
  }

  async #audit(
    auth: AuthenticatedRequestContext,
    req: FastifyRequest,
    target: FilesTarget,
    suffix: "read" | "upload" | "folder.create" | "move" | "delete",
    details: Record<string, unknown>,
  ): Promise<void> {
    await this.authz.recordAudit(auth, req, {
      organizationId: target.organizationId,
      action: `admin.app_stack.files.${suffix}`,
      targetType: "app_stack",
      targetId: target.stackId,
      details: { volumeKey: target.volumeKey, ...details },
    });
  }
}

const refOf = (target: FilesTarget) => ({ stackId: target.stackId, organizationId: target.organizationId, volumeKey: target.volumeKey }) as const;
