import { Body, Controller, Delete, Get, HttpCode, HttpStatus, Inject, Param, Patch, Post, Req } from "@nestjs/common";
import {
  AdminRestoreBackupInputSchema,
  RecoveryPasswordSchema,
  CreateSiteBackupInputSchema,
  isBackupAvailable,
  type AdminSiteBackupStatusDto,
  type BackupSettingsDto,
  type BackupTestResultDto,
  type SiteBackupAcceptedDto,
} from "@hosting-panel/contracts";
import { and, eq, users, resolvePanelTargets, type DatabaseClient } from "@hosting-panel/database";
import type { DockerExecutorPort } from "@hosting-panel/executor-contracts";
import { z } from "zod";
import { reserveTotpAttempt, rightCodeFields } from "../auth/attempt-limits.js";
import { checkUserTotp, saveTotpStep } from "../auth/totp-secret.js";
import { readConnection } from "../backups/cloud-connections.js";
import { panelKeyCoverage } from "../backups/backup-scheduler.service.js";
import type { FastifyRequest } from "fastify";
import { AuthzContextService } from "../auth/authz-context.service.js";
import { requireServerAdmin } from "../auth/server-admin.guard.js";
import { BackupSettingsService } from "../backups/backup-settings.service.js";
import { SiteBackupsService } from "../backups/site-backups.service.js";
import { SiteRestoreService } from "../backups/site-restore.service.js";
import { ControlPlaneError, requireIdempotencyKey } from "../common/control-plane.error.js";
import { OutboxWorkerService } from "../runtime/outbox-worker.service.js";
import { ManagedSitesService } from "../sites/managed-sites.service.js";
import { CONTROL_PLANE_CONFIG_TOKEN, DATABASE_CLIENT_TOKEN, DOCKER_EXECUTOR_TOKEN, type ControlPlaneRuntimeConfig } from "../tokens.js";

const TARGET = "backups";

const headersOf = (req: FastifyRequest): Record<string, string | string[] | undefined> =>
  req.headers as Record<string, string | string[] | undefined>;

/** Platform administrator routes for encrypted S3 backup settings and on-demand site backups. */
@Controller("v1/admin/backups")
export class AdminBackupsController {
  public constructor(
    @Inject(DATABASE_CLIENT_TOKEN) private readonly dbClient: DatabaseClient,
    @Inject(DOCKER_EXECUTOR_TOKEN) private readonly executor: DockerExecutorPort,
    @Inject(BackupSettingsService) private readonly backupSettings: BackupSettingsService,
    @Inject(SiteBackupsService) private readonly siteBackups: SiteBackupsService,
    @Inject(SiteRestoreService) private readonly siteRestore: SiteRestoreService,
    @Inject(ManagedSitesService) private readonly sitesService: ManagedSitesService,
    @Inject(OutboxWorkerService) private readonly outboxWorker: OutboxWorkerService,
    @Inject(AuthzContextService) private readonly authz: AuthzContextService,
    @Inject(CONTROL_PLANE_CONFIG_TOKEN) private readonly config: ControlPlaneRuntimeConfig,
  ) {}

  @Get("recovery")
  public async coverage(@Req() req: FastifyRequest) {
    await requireServerAdmin(this.authz, req, null, TARGET);
    const { covered, revision } = await panelKeyCoverage(this.dbClient.db);
    return { data: { covered, revision } };
  }

  @Post("recovery")
  @HttpCode(HttpStatus.OK)
  public async recovery(@Req() req: FastifyRequest, @Body() raw: unknown) {
    const auth = await requireServerAdmin(this.authz, req, null, TARGET);
    const input = z.object({ password: RecoveryPasswordSchema, code: z.string().regex(/^\d{6}$/) }).strict().safeParse(raw);
    if (!input.success) throw new ControlPlaneError("VALIDATION_ERROR", "Invalid recovery input.");
    const db = this.dbClient.db;
    const [user] = await db.select().from(users).where(eq(users.id, auth.user.id)).limit(1);
    if (!user?.totpEnabledAt) throw new ControlPlaneError("ACCOUNT_SETUP_INCOMPLETE", "Two-factor authentication required.");
    const reserved = await reserveTotpAttempt(db, user.id);
    if (!reserved) throw new ControlPlaneError("ACCOUNT_LOCKED", "Too many attempts.");
    const checked = checkUserTotp(user, input.data.code, Date.now(), this.config.secretsMasterKey);
    const audit = { action: "admin.backups.recovery", targetType: TARGET, targetId: null };
    if (!checked.ok || !await saveTotpStep(db, user.id, checked.step, rightCodeFields(reserved),
      and(eq(users.userStatus, "active"), eq(users.totpCiphertextBase64, user.totpCiphertextBase64 ?? "")))) {
      await this.authz.recordDeniedAudit(auth, req, { ...audit, organizationId: null, reason: "invalid_code" });
      throw new ControlPlaneError("TOTP_INVALID", "Invalid verification code.");
    }
    await this.authz.recordAudit(auth, req, audit);
    const destinations = [];
    for (const { targetId, kind } of await resolvePanelTargets(db)) {
      if (kind !== "cloud") continue;
      const { connection: { folder, remote } } = await readConnection(db, this.config.secretsMasterKey, targetId, null);
      const safe = "accessToken" in remote
        ? { ...remote, accessToken: "REAUTHORIZE" }
        : { ...remote, password: "REAUTHORIZE", approvedPrivate: false };
      destinations.push({ kind, targetId, folder, remote: safe });
    }
    return { data: await this.executor.backups({ action: "recoveryKit", password: input.data.password, destinations }) };
  }

  /** Returns platform backup configuration and runtime availability. */
  @Get()
  public async get(@Req() req: FastifyRequest): Promise<{ data: BackupSettingsDto }> {
    await requireServerAdmin(this.authz, req, null, TARGET);
    return { data: await this.backupSettings.get() };
  }

  /** Saves encrypted backup storage settings and schedule policy. */
  @Patch()
  public async save(
    @Req() req: FastifyRequest,
    @Body() raw: unknown,
  ): Promise<{ data: BackupSettingsDto }> {
    const auth = await requireServerAdmin(this.authz, req, null, TARGET);
    return { data: await this.backupSettings.save(raw, auth.user.id) };
  }

  /** Clears backup settings and removes stale backup records. */
  @Delete()
  public async clear(@Req() req: FastifyRequest): Promise<{ data: BackupSettingsDto }> {
    const auth = await requireServerAdmin(this.authz, req, null, TARGET);
    return { data: await this.backupSettings.clear(auth.user.id) };
  }

  /** Runs a connectivity test against the stored backup target. */
  @Post("test")
  @HttpCode(HttpStatus.OK)
  public async test(@Req() req: FastifyRequest): Promise<{ data: BackupTestResultDto }> {
    const auth = await requireServerAdmin(this.authz, req, null, TARGET);
    return { data: await this.backupSettings.test(auth.user.id) };
  }

  /** Lists per-site backup status across the existing sites of a type that can be backed up. */
  @Get("sites")
  public async listSites(@Req() req: FastifyRequest): Promise<{ data: AdminSiteBackupStatusDto[] }> {
    await requireServerAdmin(this.authz, req, null, TARGET);
    return { data: await this.backupSettings.listSites() };
  }

  /** Queues an immediate manual backup for an existing site under admin authority. */
  @Post("sites/:siteId/run")
  @HttpCode(HttpStatus.ACCEPTED)
  public async runSiteBackup(
    @Req() req: FastifyRequest,
    @Param("siteId") siteId: string,
    @Body() rawBody?: unknown,
  ): Promise<{ data: SiteBackupAcceptedDto; links: { operation: string } }> {
    const auth = await requireServerAdmin(this.authz, req, null, TARGET);
    if (!isBackupAvailable(this.config.runtimeBackend)) {
      throw new ControlPlaneError(
        "NOT_SUPPORTED",
        "Backups are only available on the linux-systemd runtime backend",
      );
    }

    const idempotencyKey = requireIdempotencyKey(headersOf(req));
    const input = CreateSiteBackupInputSchema.parse(rawBody === undefined ? {} : rawBody);

    const orgId = await this.sitesService.ownerOf(siteId);
    const site = await this.sitesService.get(siteId, orgId);
    const data = await this.siteBackups.create(
      site,
      { auth, req, actionPrefix: "admin.site.backups" },
      idempotencyKey,
      input,
    );
    this.outboxWorker.triggerAsync();

    return {
      data,
      links: {
        operation: `/v1/organizations/${site.organizationId}/operations/${data.operationId}`,
      },
    };
  }

  /** Queues a restore of a site's named or newest succeeded copy, also where nothing of the site exists. */
  @Post("sites/:siteId/restore")
  @HttpCode(HttpStatus.ACCEPTED)
  public async restoreSiteBackup(
    @Req() req: FastifyRequest,
    @Param("siteId") siteId: string,
    @Body() rawBody?: unknown,
  ): Promise<{ data: SiteBackupAcceptedDto; links: { operation: string } }> {
    const auth = await requireServerAdmin(this.authz, req, null, TARGET);
    if (!isBackupAvailable(this.config.runtimeBackend)) {
      throw new ControlPlaneError(
        "NOT_SUPPORTED",
        "Backups are only available on the linux-systemd runtime backend",
      );
    }

    const idempotencyKey = requireIdempotencyKey(headersOf(req));
    const input = AdminRestoreBackupInputSchema.parse(rawBody === undefined ? {} : rawBody);

    const orgId = await this.sitesService.ownerOf(siteId);
    const site = await this.sitesService.get(siteId, orgId);
    const data = await this.siteRestore.restoreAsAdmin(
      site,
      { auth, req, actionPrefix: "admin.site.backups" },
      input,
      idempotencyKey,
    );
    this.outboxWorker.triggerAsync();

    return {
      data,
      links: {
        operation: `/v1/organizations/${site.organizationId}/operations/${data.operationId}`,
      },
    };
  }
}
