import { Body, Controller, Get, HttpCode, HttpStatus, Inject, Param, Post, Put, Query, Req, Res } from "@nestjs/common";
import {
  APP_AUDIT_ACTIONS,
  APP_AUDIT_TARGET_TYPES,
  APP_STACK_LOG_TAIL_DEFAULT,
  APP_STACK_SECRET_MIN_LENGTH,
  AdminAppStacksQuerySchema,
  AdminCreateAppStackInputSchema,
  AppStackLogsQuerySchema,
  DeployAppStackInputSchema,
  PrepareAppStackDownloadInputSchema,
  SetAppStackSecretInputSchema,
  SiteFileDeleteRequestSchema,
  SiteFileFolderRequestSchema,
  SiteFileListQuerySchema,
  SiteFileMoveRequestSchema,
  SiteFileReadQuerySchema,
  SiteFileWriteRequestSchema,
  type AdminAppStackBackupsDto,
  type AdminAppStackDownloadAcceptedDto,
  type AdminAppStackDto,
  type AdminAppStackRecreateAcceptedDto,
  type AdminAppStacksDto,
  type AppStackAcceptedEnvelope,
  type AppStackArchiveChunkDto,
  type AppStackBackupTargetsDto,
  type AppStackComponentLogsDto,
  type AppStackSecretStateDto,
  type AppTerminalSessionDto,
  type SiteFileChunkDto,
  type SiteFileListDto,
  type SiteFileWriteResultDto,
} from "@hosting-panel/contracts";
import type { FastifyReply, FastifyRequest } from "fastify";
import { AdminAppStacksService } from "../app-stacks/admin-app-stacks.service.js";
import { APP_FEATURE_GATE_TOKEN, requireAppFeature, type AppFeatureGate } from "../app-stacks/app-feature-gate.js";
import { appStackAcceptedEnvelope } from "../app-stacks/app-stack-dto.js";
import { AppStackDownloadsService } from "../app-stacks/app-stack-downloads.service.js";
import { AppStackFilesService } from "../app-stacks/app-stack-files.service.js";
import { appRefusal } from "../app-templates/app-template-errors.js";
import { AppTemplatesService } from "../app-templates/app-templates.service.js";
import { AuthzContextService, type AuthenticatedRequestContext } from "../auth/authz-context.service.js";
import { requireServerAdmin } from "../auth/server-admin.guard.js";
import { requireIdempotencyKey } from "../common/control-plane.error.js";
import { OutboxWorkerService } from "../runtime/outbox-worker.service.js";
import { AdminTerminalService } from "../terminal/admin-terminal.service.js";

type RawQuery = Record<string, string | string[] | undefined>;

const ArchiveReadQuerySchema = SiteFileReadQuerySchema.omit({ path: true });

/**
 * The server administrator's routes on customers' applications. Besides reading the list, a stack page and component logs,
 * an administrator can create an application for an existing customer (including setting secrets on the draft and starting its
 * initial deploy), open a terminal in a component (ADR-0041), download one backup as a tar archive (ADR-0038 K13), choose
 * backup destinations (ADR-0038 K14), open the files of a volume of a stopped application (ADR-0045) and recreate one
 * component. Stopping, upgrading, rotating secrets of live stacks, or deleting stays with the customer.
 */
@Controller("v1/admin/app-stacks")
export class AdminAppStacksController {
  public constructor(
    @Inject(AppTemplatesService) private readonly templates: AppTemplatesService,
    @Inject(AuthzContextService) private readonly authz: AuthzContextService,
    @Inject(APP_FEATURE_GATE_TOKEN) private readonly gate: AppFeatureGate,
    @Inject(AdminAppStacksService) private readonly stacks: AdminAppStacksService,
    @Inject(AdminTerminalService) private readonly terminal: AdminTerminalService,
    @Inject(AppStackDownloadsService) private readonly downloads: AppStackDownloadsService,
    @Inject(AppStackFilesService) private readonly files: AppStackFilesService,
    @Inject(OutboxWorkerService) private readonly outboxWorker: OutboxWorkerService,
  ) {}

  /** Read-only list for the administrator's «Applicazioni» page (ADR-0035 §9). */
  @Get()
  public async list(@Req() req: FastifyRequest, @Query() rawQuery?: RawQuery): Promise<{ data: AdminAppStacksDto }> {
    await requireServerAdmin(this.authz, req, null, "app_stack");
    requireAppFeature(this.gate, "applicationStacksAvailable");
    return { data: await this.templates.adminStacks(AdminAppStacksQuerySchema.parse(rawQuery ?? {})) };
  }

  /** Creates an application stack for a chosen customer: 202 when the first deploy is queued, 201 for a draft awaiting secrets. */
  @Post()
  public async create(@Req() req: FastifyRequest, @Res() reply: FastifyReply, @Body() raw: unknown): Promise<FastifyReply> {
    const auth = await requireServerAdmin(this.authz, req, null, "app_stack");
    requireAppFeature(this.gate, "applicationStacksAvailable");
    const idempotencyKey = requireIdempotencyKey(req.headers as Record<string, string | string[] | undefined>);
    const input = AdminCreateAppStackInputSchema.parse(raw ?? {});
    const { organizationId, result } = await this.stacks.create(input, {
      userId: auth.user.id,
      idempotencyKey,
      audit: (orgId) => (tx, event) => this.authz.recordAudit(auth, req, { organizationId: orgId, ...event }, tx),
    });
    if (!result.idempotentReplay) {
      await this.authz.recordAudit(auth, req, {
        organizationId,
        action: "admin.app_stack.create",
        targetType: "app_stack",
        targetId: result.stack.id,
        details: { operationId: result.operation?.id ?? null },
      });
      if (result.operation) this.outboxWorker.triggerAsync();
    }
    const envelope = appStackAcceptedEnvelope(organizationId, result);
    return reply.status(result.operation ? HttpStatus.ACCEPTED : HttpStatus.CREATED).send(envelope);
  }

  /** Write-only secret setup for a draft application before its initial deploy; refuses already-deployed stacks. */
  @Post(":stackId/secrets")
  @HttpCode(HttpStatus.OK)
  public async setDraftSecret(
    @Req() req: FastifyRequest,
    @Param("stackId") stackId: string,
    @Body() raw: unknown,
  ): Promise<{ data: AppStackSecretStateDto }> {
    const auth = await requireServerAdmin(this.authz, req, stackId, "app_stack");
    requireAppFeature(this.gate, "applicationStacksAvailable");
    const parsed = SetAppStackSecretInputSchema.safeParse(raw ?? {});
    if (!parsed.success) {
      if (parsed.error.issues.some((issue) => issue.path[0] === "value" && issue.code === "too_small")) {
        const message = `This value is too short: at least ${String(APP_STACK_SECRET_MIN_LENGTH)} characters.`;
        throw appRefusal("VALIDATION_ERROR", message, { field: "value", message, reason: "value_too_short" });
      }
      throw parsed.error;
    }
    return {
      data: await this.stacks.setDraftSecret(stackId, parsed.data, {
        userId: auth.user.id,
        audit: (orgId) => (tx, event) => this.authz.recordAudit(auth, req, { organizationId: orgId, ...event }, tx),
      }),
    };
  }

  /** Queues the initial deploy of a draft application after its secrets have been set; refuses non-draft stacks (replays still succeed). */
  @Post(":stackId/deploy")
  @HttpCode(HttpStatus.ACCEPTED)
  public async deployDraft(
    @Req() req: FastifyRequest,
    @Param("stackId") stackId: string,
    @Body() raw: unknown,
  ): Promise<AppStackAcceptedEnvelope> {
    const auth = await requireServerAdmin(this.authz, req, stackId, "app_stack");
    requireAppFeature(this.gate, "applicationStacksAvailable");
    const idempotencyKey = requireIdempotencyKey(req.headers as Record<string, string | string[] | undefined>);
    const input = DeployAppStackInputSchema.parse(raw ?? {});
    const { organizationId, result } = await this.stacks.deployDraft(stackId, input, {
      userId: auth.user.id,
      idempotencyKey,
      audit: (orgId) => (tx, event) => this.authz.recordAudit(auth, req, { organizationId: orgId, ...event }, tx),
    });
    if (!result.idempotentReplay && result.operation) this.outboxWorker.triggerAsync();
    return appStackAcceptedEnvelope(organizationId, result, { announceReplay: true });
  }

  /** The page of one customer's application: its customer and its components. */
  @Get(":stackId")
  public async detail(@Req() req: FastifyRequest, @Param("stackId") stackId: string): Promise<{ data: AdminAppStackDto }> {
    await requireServerAdmin(this.authz, req, stackId, "app_stack");
    requireAppFeature(this.gate, "applicationStacksAvailable");
    return { data: await this.stacks.detail(stackId) };
  }

  /** The last lines of one component, masked like the customer's; every read leaves an audit row. */
  @Get(":stackId/components/:componentKey/logs")
  public async logs(
    @Req() req: FastifyRequest,
    @Param("stackId") stackId: string,
    @Param("componentKey") componentKey: string,
    @Query() rawQuery?: RawQuery,
  ): Promise<{ data: AppStackComponentLogsDto }> {
    const auth = await requireServerAdmin(this.authz, req, stackId, "app_stack");
    requireAppFeature(this.gate, "applicationStacksAvailable");
    const tail = AppStackLogsQuerySchema.parse(rawQuery ?? {}).tail ?? APP_STACK_LOG_TAIL_DEFAULT;
    const { organizationId, logs } = await this.stacks.logs(stackId, componentKey, tail);
    await this.authz.recordAudit(auth, req, {
      organizationId,
      action: "admin.app_stack.logs.read",
      targetType: "app_stack",
      targetId: stackId,
      details: { componentKey, tail },
    });
    return { data: logs };
  }

  /** The destinations chosen for one application, in priority order; null = the default destinations. Ids only. */
  @Get(":stackId/backup-targets")
  public async backupTargets(@Req() req: FastifyRequest, @Param("stackId") stackId: string): Promise<{ data: AppStackBackupTargetsDto }> {
    await requireServerAdmin(this.authz, req, stackId, "app_stack");
    requireAppFeature(this.gate, "applicationStacksAvailable");
    return { data: await this.stacks.backupTargets(stackId) };
  }

  /** Chooses one or two destinations (or null: the default ones); the change and its audit row are one transaction. */
  @Put(":stackId/backup-targets")
  @HttpCode(HttpStatus.OK)
  public async setBackupTargets(
    @Req() req: FastifyRequest,
    @Param("stackId") stackId: string,
    @Body() body: unknown,
  ): Promise<{ data: AppStackBackupTargetsDto }> {
    const auth = await requireServerAdmin(this.authz, req, stackId, "app_stack");
    requireAppFeature(this.gate, "applicationStacksAvailable");
    return {
      data: await this.stacks.setBackupTargets(stackId, body, (tx, organizationId, targetIds) =>
        this.authz.recordAudit(
          auth,
          req,
          {
            organizationId,
            action: APP_AUDIT_ACTIONS.backupTargetsChange,
            targetType: APP_AUDIT_TARGET_TYPES.stack,
            targetId: stackId,
            // Ids only: no name, endpoint, bucket or path of a destination.
            details: { targetIds },
          },
          tx,
        ),
      ),
    };
  }

  /** Opens a terminal session in the container of one component, after a fresh six-digit code. */
  @Post(":stackId/components/:componentKey/terminal")
  @HttpCode(201)
  public async openTerminal(
    @Req() req: FastifyRequest,
    @Param("stackId") stackId: string,
    @Param("componentKey") componentKey: string,
    @Body() body: unknown,
  ): Promise<{ data: AppTerminalSessionDto }> {
    const auth = await requireServerAdmin(this.authz, req, stackId, "app_stack");
    requireAppFeature(this.gate, "applicationStacksAvailable");
    return { data: await this.terminal.openInComponent(auth, req, stackId, componentKey, body) };
  }

  /**
   * Replaces the container of one standard component of a running application, after the administrator typed its key.
   * Only this press queues it (HARNESS L13): the observer and the reconciler never recreate anything.
   */
  @Post(":stackId/components/:componentKey/recreate")
  @HttpCode(202)
  public async recreate(
    @Req() req: FastifyRequest,
    @Param("stackId") stackId: string,
    @Param("componentKey") componentKey: string,
    @Body() rawBody?: unknown,
  ): Promise<{ data: AdminAppStackRecreateAcceptedDto }> {
    const auth = await requireServerAdmin(this.authz, req, stackId, "app_stack");
    requireAppFeature(this.gate, "applicationStacksAvailable");
    const idempotencyKey = requireIdempotencyKey(req.headers as Record<string, string | string[] | undefined>);
    const { organizationId, replay, data } = await this.stacks.recreate(stackId, componentKey, rawBody, {
      userId: auth.user.id,
      idempotencyKey,
      // The operation's own row (`app.stack.recreate_component`), in the customer's organisation and in its transaction.
      audit: (orgId) => (tx, event) => this.authz.recordAudit(auth, req, { organizationId: orgId, ...event }, tx),
    });
    if (!replay) {
      // Ids of the panel's own rows only: never a container, a path or a value.
      await this.authz.recordAudit(auth, req, {
        organizationId,
        action: "admin.app_stack.component.recreate",
        targetType: "app_stack",
        targetId: stackId,
        details: { componentKey, operationId: data.operationId },
      });
      this.outboxWorker.triggerAsync();
    }
    return { data };
  }

  /** The application's good backups, newest first, with what the archive of each one is doing. */
  @Get(":stackId/backups")
  public async backups(@Req() req: FastifyRequest, @Param("stackId") stackId: string): Promise<{ data: AdminAppStackBackupsDto }> {
    await requireServerAdmin(this.authz, req, stackId, "app_stack");
    requireAppFeature(this.gate, "applicationStacksAvailable");
    return { data: await this.downloads.list(stackId) };
  }

  /** Prepares the tar archive of one backup; asking again while it is kept answers with the same operation. */
  @Post(":stackId/backups/:backupId/download")
  @HttpCode(202)
  public async prepareDownload(
    @Req() req: FastifyRequest,
    @Param("stackId") stackId: string,
    @Param("backupId") backupId: string,
    @Body() rawBody?: unknown,
  ): Promise<{ data: AdminAppStackDownloadAcceptedDto }> {
    const auth = await requireServerAdmin(this.authz, req, stackId, "app_stack");
    requireAppFeature(this.gate, "applicationStacksAvailable");
    const idempotencyKey = requireIdempotencyKey(req.headers as Record<string, string | string[] | undefined>);
    const input = PrepareAppStackDownloadInputSchema.parse(rawBody === undefined ? {} : rawBody);
    const { organizationId, targetId, data } = await this.downloads.prepare(stackId, backupId, input, {
      userId: auth.user.id,
      idempotencyKey,
    });
    // Ids of the panel's own rows only: never a destination's address, a path or a snapshot.
    await this.authz.recordAudit(auth, req, {
      organizationId,
      action: "admin.app_stack.backup.download",
      targetType: "app_stack",
      targetId: stackId,
      details: { backupId, targetId, operationId: data.operationId },
    });
    this.outboxWorker.triggerAsync();
    return { data };
  }

  /** One range of the prepared archive; the first one leaves an audit row. */
  @Get(":stackId/backups/:backupId/download")
  @HttpCode(200)
  public async readDownload(
    @Req() req: FastifyRequest,
    @Param("stackId") stackId: string,
    @Param("backupId") backupId: string,
    @Query() rawQuery?: RawQuery,
  ): Promise<{ data: AppStackArchiveChunkDto }> {
    const auth = await requireServerAdmin(this.authz, req, stackId, "app_stack");
    requireAppFeature(this.gate, "applicationStacksAvailable");
    const query = ArchiveReadQuerySchema.parse(rawQuery ?? {});
    const { organizationId, operationId, targetId, data } = await this.downloads.readArchive(stackId, backupId, query);
    if (query.offset === 0) {
      await this.authz.recordAudit(auth, req, {
        organizationId,
        action: "admin.app_stack.backup.download.fetched",
        targetType: "app_stack",
        targetId: stackId,
        details: { backupId, targetId, operationId },
      });
    }
    return { data };
  }

  /** The entries of one folder of a volume of a stopped application. */
  @Get(":stackId/volumes/:volumeKey/files")
  @HttpCode(HttpStatus.OK)
  public async listFiles(
    @Req() req: FastifyRequest,
    @Param("stackId") stackId: string,
    @Param("volumeKey") volumeKey: string,
    @Query() rawQuery?: RawQuery,
  ): Promise<{ data: SiteFileListDto }> {
    await this.#authorizeFiles(req, stackId);
    const query = SiteFileListQuerySchema.parse(rawQuery ?? {});
    return { data: await this.files.list(stackId, volumeKey, query) };
  }

  /** One range of a file; the first one leaves an audit row. */
  @Get(":stackId/volumes/:volumeKey/files/content")
  @HttpCode(HttpStatus.OK)
  public async readFile(
    @Req() req: FastifyRequest,
    @Param("stackId") stackId: string,
    @Param("volumeKey") volumeKey: string,
    @Query() rawQuery?: RawQuery,
  ): Promise<{ data: SiteFileChunkDto }> {
    const auth = await this.#authorizeFiles(req, stackId);
    const query = SiteFileReadQuerySchema.parse(rawQuery ?? {});
    return { data: await this.files.read(auth, req, stackId, volumeKey, query) };
  }

  /** One chunk of an upload or of an edited file; the last one leaves an audit row. */
  @Put(":stackId/volumes/:volumeKey/files/content")
  @HttpCode(HttpStatus.OK)
  public async writeFile(
    @Req() req: FastifyRequest,
    @Param("stackId") stackId: string,
    @Param("volumeKey") volumeKey: string,
    @Body() rawBody?: unknown,
  ): Promise<{ data: SiteFileWriteResultDto }> {
    const auth = await this.#authorizeFiles(req, stackId);
    const body = SiteFileWriteRequestSchema.parse(rawBody ?? {});
    return { data: await this.files.write(auth, req, stackId, volumeKey, body) };
  }

  @Post(":stackId/volumes/:volumeKey/files/folders")
  @HttpCode(HttpStatus.NO_CONTENT)
  public async createFolder(
    @Req() req: FastifyRequest,
    @Param("stackId") stackId: string,
    @Param("volumeKey") volumeKey: string,
    @Body() rawBody?: unknown,
  ): Promise<void> {
    const auth = await this.#authorizeFiles(req, stackId);
    await this.files.mkdir(auth, req, stackId, volumeKey, SiteFileFolderRequestSchema.parse(rawBody ?? {}));
  }

  @Post(":stackId/volumes/:volumeKey/files/move")
  @HttpCode(HttpStatus.NO_CONTENT)
  public async moveFile(
    @Req() req: FastifyRequest,
    @Param("stackId") stackId: string,
    @Param("volumeKey") volumeKey: string,
    @Body() rawBody?: unknown,
  ): Promise<void> {
    const auth = await this.#authorizeFiles(req, stackId);
    await this.files.move(auth, req, stackId, volumeKey, SiteFileMoveRequestSchema.parse(rawBody ?? {}));
  }

  @Post(":stackId/volumes/:volumeKey/files/delete")
  @HttpCode(HttpStatus.NO_CONTENT)
  public async deleteFiles(
    @Req() req: FastifyRequest,
    @Param("stackId") stackId: string,
    @Param("volumeKey") volumeKey: string,
    @Body() rawBody?: unknown,
  ): Promise<void> {
    const auth = await this.#authorizeFiles(req, stackId);
    await this.files.remove(auth, req, stackId, volumeKey, SiteFileDeleteRequestSchema.parse(rawBody ?? {}));
  }

  /** The guard of every files route, as the logs' and the terminal's: a server administrator, and the applications feature on. */
  async #authorizeFiles(req: FastifyRequest, stackId: string): Promise<AuthenticatedRequestContext> {
    const auth = await requireServerAdmin(this.authz, req, stackId, "app_stack");
    requireAppFeature(this.gate, "applicationStacksAvailable");
    return auth;
  }
}
