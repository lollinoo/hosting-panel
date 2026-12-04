import { Body, Controller, Get, HttpCode, HttpStatus, Inject, Param, Post, Put, Query, Req } from "@nestjs/common";
import {
  APP_AUDIT_ACTIONS,
  APP_AUDIT_TARGET_TYPES,
  APP_STACK_LOG_TAIL_DEFAULT,
  AdminAppStacksQuerySchema,
  AppStackLogsQuerySchema,
  PrepareAppStackDownloadInputSchema,
  SiteFileReadQuerySchema,
  type AdminAppStackBackupsDto,
  type AdminAppStackDownloadAcceptedDto,
  type AdminAppStackDto,
  type AdminAppStackRecreateAcceptedDto,
  type AdminAppStacksDto,
  type AppStackArchiveChunkDto,
  type AppStackBackupTargetsDto,
  type AppStackComponentLogsDto,
  type AppTerminalSessionDto,
} from "@hosting-panel/contracts";
import type { FastifyRequest } from "fastify";
import { AdminAppStacksService } from "../app-stacks/admin-app-stacks.service.js";
import { APP_FEATURE_GATE_TOKEN, requireAppFeature, type AppFeatureGate } from "../app-stacks/app-feature-gate.js";
import { AppStackDownloadsService } from "../app-stacks/app-stack-downloads.service.js";
import { AppTemplatesService } from "../app-templates/app-templates.service.js";
import { AuthzContextService } from "../auth/authz-context.service.js";
import { requireServerAdmin } from "../auth/server-admin.guard.js";
import { requireIdempotencyKey } from "../common/control-plane.error.js";
import { OutboxWorkerService } from "../runtime/outbox-worker.service.js";
import { AdminTerminalService } from "../terminal/admin-terminal.service.js";

type RawQuery = Record<string, string | string[] | undefined>;

const ArchiveReadQuerySchema = SiteFileReadQuerySchema.omit({ path: true });

/**
 * The server administrator's routes on customers' applications. The list and the page of one application only read;
 * what an administrator can do is read the logs of a component, open a terminal in it (ADR-0041), download one backup
 * as a tar archive (ADR-0038 K13), choose the destinations its backups go to (ADR-0038 K14) and recreate one
 * component, which is the one change they make to an application: the container of that component alone is replaced
 * and its dependants restart, nothing is deployed, stopped or deleted here, and that stays with its customer. The
 * download reads the copy in the repository, never the application.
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
    @Inject(OutboxWorkerService) private readonly outboxWorker: OutboxWorkerService,
  ) {}

  /** Read-only list for the administrator's «Applicazioni» page (ADR-0035 §9). */
  @Get()
  public async list(@Req() req: FastifyRequest, @Query() rawQuery?: RawQuery): Promise<{ data: AdminAppStacksDto }> {
    await requireServerAdmin(this.authz, req, null, "app_stack");
    requireAppFeature(this.gate, "applicationStacksAvailable");
    return { data: await this.templates.adminStacks(AdminAppStacksQuerySchema.parse(rawQuery ?? {})) };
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
}
