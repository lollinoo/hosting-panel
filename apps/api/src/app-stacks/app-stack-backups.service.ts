import { Inject, Injectable, Optional } from "@nestjs/common";
import {
  APP_AUDIT_ACTIONS,
  appFirstRunInBrowser,
  isBackupAvailable,
  type AppStackBackupUnavailableReason,
  type AppStackBackupsDto,
  type DeletedAppStackBackupDto,
  type RestoreAppStackBackupInput,
} from "@hosting-panel/contracts";
import {
  appStackRecoverySource,
  deletedAppStackBackups,
  enqueueAppStackBackupTransactional,
  getAppStackIncompleteDataMark,
  appStackLiveCopyAvailable,
  listAppStackBackupCopies,
  listAppStackBackups,
  listAppStackVolumes,
  resolveAppStackBackupTargets,
  type AppStackBackupWriteResult,
  type AppStackRow,
  type AppStackWriteResult,
  type DatabaseClient,
  type HostingPanelDatabase,
} from "@hosting-panel/database";
import type { DockerExecutorPort } from "@hosting-panel/executor-contracts";
import { appRefusal, guardedApp } from "../app-templates/app-template-errors.js";
import { ControlPlaneError } from "../common/control-plane.error.js";
import { canonicalRequestHash } from "../common/request-hash.js";
import { NodeRouterService, type ResolvedSiteExecutor } from "../nodes/node-router.service.js";
import { CONTROL_PLANE_CONFIG_TOKEN, DATABASE_CLIENT_TOKEN, DOCKER_EXECUTOR_TOKEN, type ControlPlaneRuntimeConfig } from "../tokens.js";
import { appStackBackupToGoBackTo } from "./app-stack-backup-retention.js";
import { appStackBackupsAvailable } from "./app-stack-backup-runtime.js";
import { appStackBackupDto } from "./app-stack-dto.js";
import { mapAppStackError } from "./app-stack-errors.js";
import type { AppStackRequestContext } from "./app-stacks.service.js";

/** Who asks: a customer is limited per hour, a server administrator is not (ADR-0038 K8). */
export interface AppStackBackupRequester {
  readonly limited: boolean;
  readonly mayRecover?: (stackId: string) => boolean;
}

/**
 * Queued application backups and restores (ADR-0038). Only eligible copies can skip the stop.
 * Customers see availability without destination, path or snapshot details.
 */
@Injectable()
export class AppStackBackupsService {
  public constructor(
    @Inject(DATABASE_CLIENT_TOKEN) private readonly dbClient: DatabaseClient,
    @Inject(CONTROL_PLANE_CONFIG_TOKEN) private readonly config: ControlPlaneRuntimeConfig,
    @Inject(DOCKER_EXECUTOR_TOKEN) private readonly executor: DockerExecutorPort,
    @Optional() @Inject(NodeRouterService) private readonly nodeRouter?: NodeRouterService,
  ) {}

  async #resolveExecutor(stackId: string): Promise<ResolvedSiteExecutor> {
    if (!this.nodeRouter) {
      return { hostId: null, isRemote: false, executor: this.executor };
    }
    return this.nodeRouter.getExecutorForAppStack(stackId, { requireAvailable: false });
  }

  /** Newest first, with the reason «Create backup» is not offered when it is not. */
  public async list(stack: AppStackRow, mayRecover?: (stackId: string) => boolean): Promise<AppStackBackupsDto> {
    const db = this.dbClient.db;
    const scope = { organizationId: stack.organizationId, stackId: stack.id };
    const [rows, volumes, incomplete] = await Promise.all([
      listAppStackBackups(db, scope),
      listAppStackVolumes(db, scope),
      getAppStackIncompleteDataMark(db, stack.id),
    ]);
    const recovery = mayRecover ? await appStackRecoverySource(db, stack) : null;
    const source = recovery && mayRecover?.(recovery.backup.stackId) ? recovery : null;
    const visible = source ? [source.backup, ...rows] : rows;
    const copies = await listAppStackBackupCopies(db, visible.map((row) => row.id));
    const present = new Set(volumes.filter((volume) => volume.status === "present").map((volume) => volume.volumeKey));
    return {
      backups: visible.map((row) => ({
        ...appStackBackupDto(row, copies.get(row.id) ?? [], present),
        ...(source?.backup.id === row.id ? { sourceStackName: source.name } : {}),
      })),
      unavailableReason: await this.#unavailableReason(stack.id, present.size),
      goBackTo: appStackBackupToGoBackTo(rows, incomplete !== null)?.id ?? null,
      ...(await appStackLiveCopyAvailable(db, stack, [...present]) ? { liveCopy: true as const } : {}),
    };
  }

  /** Deleted stacks stay unavailable through ordinary stack routes. Only eligible copies are listed here. */
  public async deleted(organizationId: string, mayRecover: (stackId: string) => boolean): Promise<DeletedAppStackBackupDto[]> {
    if (!isBackupAvailable(this.config.runtimeBackend)) return [];
    const rows = await deletedAppStackBackups(this.dbClient.db, organizationId);
    return rows.filter(({ backup }) => mayRecover(backup.stackId)).map(({ backup, name, revision }) => ({
      id: backup.id,
      stackName: name,
      templateVersionId: revision.templateVersionId,
      startedAt: backup.startedAt.toISOString(),
      volumeKeys: backup.volumeKeys,
      sizeBytes: backup.sizeBytes,
    }));
  }

  public create(ctx: AppStackRequestContext, stack: AppStackRow, requester: AppStackBackupRequester): Promise<AppStackWriteResult> {
    return this.#enqueue(ctx, stack, requester, null, {});
  }

  /** The name is typed again, like for a delete: a restore replaces what the application holds now. */
  public restore(
    ctx: AppStackRequestContext,
    stack: AppStackRow,
    backupId: string,
    input: RestoreAppStackBackupInput,
    requester: AppStackBackupRequester,
  ): Promise<AppStackWriteResult> {
    if (input.confirmName !== stack.name) {
      const message = "Type the name of the application to confirm.";
      throw appRefusal("VALIDATION_ERROR", message, { field: "confirmName", message, reason: "confirmation_mismatch" });
    }
    return this.#enqueue(ctx, stack, requester, backupId, { backupId });
  }

  /** The destinations are the application's own (ADR-0038 K14): the customer is told only that there is none, never which. */
  async #unavailableReason(stackId: string, presentVolumes: number): Promise<AppStackBackupUnavailableReason | null> {
    if (!isBackupAvailable(this.config.runtimeBackend)) return "not_available";
    let resolved: ResolvedSiteExecutor;
    try {
      resolved = await this.#resolveExecutor(stackId);
    } catch {
      return "not_available";
    }
    if (!appStackBackupsAvailable(resolved.executor, this.config.runtimeBackend)) return "not_available";
    if (presentVolumes === 0) return "no_data";
    return (await resolveAppStackBackupTargets(this.dbClient.db, stackId)).length === 0 ? "no_destination" : null;
  }

  async #enqueue(
    ctx: AppStackRequestContext,
    stack: AppStackRow,
    requester: AppStackBackupRequester,
    sourceBackupId: string | null,
    body: Record<string, unknown>,
  ): Promise<AppStackWriteResult> {
    if (!isBackupAvailable(this.config.runtimeBackend)) {
      const message = "Application backups are not available on this server.";
      throw appRefusal("NOT_SUPPORTED", message, { message, reason: "STACK_UNSUPPORTED_FEATURE" });
    }
    const resolved = await this.#resolveExecutor(stack.id);
    if (!appStackBackupsAvailable(resolved.executor, this.config.runtimeBackend)) {
      if (resolved.isRemote && !resolved.executor.isRuntimeAvailable) {
        throw new ControlPlaneError(
          "NODE_TUNNEL_OFFLINE",
          "The server hosting this resource is temporarily unavailable. Try again in a moment.",
          { retryable: true },
        );
      }
      const message = "Application backups are not available on this server.";
      throw appRefusal("NOT_SUPPORTED", message, { message, reason: "STACK_UNSUPPORTED_FEATURE" });
    }
    const action = sourceBackupId === null ? APP_AUDIT_ACTIONS.backupCreate : APP_AUDIT_ACTIONS.backupRestore;
    const requestHash = canonicalRequestHash({ route: action, organizationId: ctx.organizationId, stackId: stack.id, body });
    const written: AppStackBackupWriteResult = await guardedApp(mapAppStackError, () =>
      this.dbClient.db.transaction(async (raw) => {
        const tx = raw as unknown as HostingPanelDatabase;
        const r = await enqueueAppStackBackupTransactional(tx, {
          organizationId: ctx.organizationId,
          stackId: stack.id,
          kind: sourceBackupId === null ? "stack.backup" : "stack.restore",
          sourceBackupId,
          requestedByUserId: ctx.userId,
          idempotencyKey: ctx.idempotencyKey,
          requestHash,
          limited: requester.limited,
          ...(requester.mayRecover ? { mayRecover: requester.mayRecover } : {}),
          // A restore of data from before the first-time setup is refused while an address is open to everyone (#374).
          protectFirstAddress: appFirstRunInBrowser(stack.templateId),
        });
        if (!r.idempotentReplay) {
          // Ids of the panel's own rows only: no destination, path or snapshot.
          await ctx.audit(tx, {
            action,
            targetType: "app_stack",
            targetId: stack.id,
            details: {
              operationId: r.operation.id,
              backupId: r.backup.id,
              ...(sourceBackupId === null ? {} : { sourceBackupId }),
              status: r.stack.status,
            },
          });
        }
        return r;
      }),
    );
    return { stack: written.stack, revision: null, deployment: null, operation: written.operation, idempotentReplay: written.idempotentReplay };
  }
}
