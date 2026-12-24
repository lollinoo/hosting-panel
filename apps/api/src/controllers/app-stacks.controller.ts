import { Body, Controller, Delete, Get, HttpCode, HttpStatus, Inject, Param, Post, Put, Query, Req, Res } from "@nestjs/common";
import {
  APP_STACK_KIND_PERMISSIONS,
  APP_STACK_LOG_TAIL_DEFAULT,
  APP_STACK_SECRET_MIN_LENGTH,
  AppStackActionInputSchema,
  AppStackListQuerySchema,
  AppStackLogsQuerySchema,
  AppTemplateParameterKeySchema,
  CreateAppStackBackupInputSchema,
  SetAppStackBackupTargetsInputSchema,
  CreateAppStackInputSchema,
  DeleteAppStackInputSchema,
  DeployAppStackInputSchema,
  InstallDeletedAppStackBackupInputSchema,
  type DeletedAppStackBackupDto,
  PlanAppStackInputSchema,
  RestoreAppStackBackupInputSchema,
  RollbackAppStackInputSchema,
  SetAppStackSecretInputSchema,
  UpdateAppStackBackupScheduleInputSchema,
  UpgradeAppStackInputSchema,
  type AppStackAcceptedEnvelope,
  type AppStackBackupScheduleDto,
  type AppStackBackupsDto,
  type AppStackComponentHealthDto,
  type AppStackComponentLogsDto,
  type AppStackDeploymentDto,
  type AppStackDetailDto,
  type AppStackPlanDiffDto,
  type AppStackSecretStateDto,
  type AppStackSummaryDto,
  type CursorPage,
  type PermissionKey,
  type ReadMeta,
  type UpgradeAppStackInput,
} from "@hosting-panel/contracts";
import type { AppStackRow, AppStackWriteResult } from "@hosting-panel/database";
import type { FastifyReply, FastifyRequest } from "fastify";
import { APP_FEATURE_GATE_TOKEN, requireAppFeature, type AppFeatureGate } from "../app-stacks/app-feature-gate.js";
import { AppStackBackupScheduleService } from "../app-stacks/app-stack-backup-schedule.service.js";
import { AppStackBackupsService, type AppStackBackupRequester } from "../app-stacks/app-stack-backups.service.js";
import { appStackAcceptedEnvelope } from "../app-stacks/app-stack-dto.js";
import { AppStacksService, type AppStackRequestContext } from "../app-stacks/app-stacks.service.js";
import { appRefusal } from "../app-templates/app-template-errors.js";
import { AuthzContextService, type AuthenticatedRequestContext } from "../auth/authz-context.service.js";
import { ask } from "../auth/operation-read-rules.js";
import { isBackupOwner } from "../backups/backup-owner.js";
import { BackupPoliciesService } from "../backups/backup-policies.service.js";
import { ControlPlaneError, parsePaginationQuery, requireIdempotencyKey, resolveRequestId, type PaginationParams } from "../common/control-plane.error.js";
import { peekBody } from "../common/deferred-body-error.js";
import { OutboxWorkerService } from "../runtime/outbox-worker.service.js";

type RawQuery = Record<string, unknown> | undefined;
type Listed<T> = { data: T[]; meta: ReadMeta; page: CursorPage };
const headersOf = (req: FastifyRequest) => req.headers as Record<string, string | string[] | undefined>;

/** A page shows this one by its reason: a shorter value is one the log reader could not mask (BUG-43). */
function valueTooShort(field: string) {
  const message = `This value is too short: at least ${String(APP_STACK_SECRET_MIN_LENGTH)} characters.`;
  return appRefusal("VALIDATION_ERROR", message, { field, message, reason: "value_too_short" });
}

/** The upgrade body; a private value too short to mask is refused at its key (`secrets.<key>`), never echoed. */
function parseUpgrade(raw: unknown): UpgradeAppStackInput {
  const parsed = UpgradeAppStackInputSchema.safeParse(raw ?? {});
  if (parsed.success) return parsed.data;
  for (const issue of parsed.error.issues) {
    const [list, index, name] = issue.path;
    if (list !== "secrets" || typeof index !== "number" || name !== "value" || issue.code !== "too_small") continue;
    const entry = (raw as { readonly secrets?: readonly { readonly parameterKey?: unknown }[] } | null | undefined)?.secrets?.[index];
    const key = AppTemplateParameterKeySchema.safeParse(entry?.parameterKey);
    if (key.success) throw valueTooShort(`secrets.${key.data}`);
  }
  throw parsed.error;
}

/**
 * Customer application stacks (ADR-0035). Order on every route: authentication → organisation permission (a non-member
 * gets 404, a member without the key 403) → capability gate → Idempotency-Key (routes that queue work) → stack lookup
 * (a foreign, missing or deleted stack is 404) → body. Routes that queue work answer 202 with `links.operation`.
 */
@Controller("v1/organizations/:orgId/app-stacks")
export class AppStacksController {
  public constructor(
    @Inject(AppStacksService) private readonly stacks: AppStacksService,
    @Inject(AppStackBackupsService) private readonly backups: AppStackBackupsService,
    @Inject(BackupPoliciesService) private readonly policies: BackupPoliciesService,
    @Inject(AppStackBackupScheduleService) private readonly backupSchedule: AppStackBackupScheduleService,
    @Inject(AuthzContextService) private readonly authz: AuthzContextService,
    @Inject(OutboxWorkerService) private readonly outboxWorker: OutboxWorkerService,
    @Inject(APP_FEATURE_GATE_TOKEN) private readonly gate: AppFeatureGate,
  ) {}

  /** 202 when the first deploy is queued, 201 for a draft (secrets are set before its first deploy). */
  @Post()
  public async create(
    @Req() req: FastifyRequest,
    @Res() reply: FastifyReply,
    @Param("orgId") orgId: string,
    @Body() raw: unknown,
  ): Promise<FastifyReply> {
    const auth = await this.#guard(req, orgId, "app.create", null);
    const ctx = this.#context(auth, req, orgId, requireIdempotencyKey(headersOf(req)));
    const r = await this.stacks.create(ctx, CreateAppStackInputSchema.parse(raw ?? {}), { placementAccess: "customer" });
    return reply.status(r.operation ? HttpStatus.ACCEPTED : HttpStatus.CREATED).send(this.#accepted(orgId, r));
  }

  @Get()
  public async list(@Req() req: FastifyRequest, @Param("orgId") orgId: string, @Query() rawQuery?: RawQuery): Promise<Listed<AppStackSummaryDto>> {
    const auth = await this.#guard(req, orgId, "app.read", null);
    // The guard asks for the whole organisation; the applications the caller is denied are left out, as for operations.
    const { refused } = ask(this.authz, auth, orgId, "app.read", await this.stacks.liveIds(orgId));
    return this.#listed(req, rawQuery, (page) => this.stacks.list(orgId, page, refused));
  }

  @Get("deleted-backups")
  public async deletedBackups(
    @Req() req: FastifyRequest,
    @Param("orgId") orgId: string,
  ): Promise<{ data: DeletedAppStackBackupDto[] }> {
    const auth = await this.#guard(req, orgId, "app.read", null);
    return { data: await this.backups.deleted(orgId, this.#mayRecover(auth, orgId)) };
  }

  @Post("deleted-backups/:backupId/install")
  @HttpCode(HttpStatus.ACCEPTED)
  public async installDeletedBackup(
    @Req() req: FastifyRequest,
    @Param("orgId") orgId: string,
    @Param("backupId") backupId: string,
    @Body() raw: unknown,
  ): Promise<AppStackAcceptedEnvelope> {
    const auth = await this.#guard(req, orgId, "app.create", null);
    const ctx = this.#context(auth, req, orgId, requireIdempotencyKey(headersOf(req)));
    const input = InstallDeletedAppStackBackupInputSchema.parse(raw ?? {});
    const result = await this.stacks.installDeletedBackup(ctx, backupId, input, this.#mayRecover(auth, orgId));
    return this.#accepted(orgId, result, { announceReplay: true });
  }

  @Get(":stackId")
  public async get(
    @Req() req: FastifyRequest,
    @Param("orgId") orgId: string,
    @Param("stackId") stackId: string,
  ): Promise<{ data: AppStackDetailDto }> {
    const auth = await this.#guard(req, orgId, "app.read", stackId);
    const stack = await this.stacks.require(orgId, stackId);
    // The actions on offer are this caller's: the permission each route asks, decided as its guard decides.
    const resource = { id: stack.id, organizationId: orgId };
    return { data: await this.stacks.detail(stack, (permission) => this.authz.allowsOrgPermission(auth, orgId, permission, resource)) };
  }

  /** Writes nothing: the diff whose `planHash` an upgrade or rollback must send back; secrets appear by name only. */
  @Post(":stackId/plan")
  @HttpCode(HttpStatus.OK)
  public async plan(
    @Req() req: FastifyRequest,
    @Param("orgId") orgId: string,
    @Param("stackId") stackId: string,
    @Body() raw: unknown,
  ): Promise<{ data: AppStackPlanDiffDto }> {
    const stack = await this.#read(req, orgId, stackId, "app.update");
    return { data: await this.stacks.plan(stack, PlanAppStackInputSchema.parse(raw ?? {})) };
  }

  /**
   * Builds a new revision only when the plan or the given settings changed (a rotated secret changes the plan). Settings
   * in the body also need `app.update` (spec §8).
   */
  @Post(":stackId/deploy")
  @HttpCode(HttpStatus.ACCEPTED)
  public deploy(
    @Req() req: FastifyRequest,
    @Param("orgId") orgId: string,
    @Param("stackId") stackId: string,
    @Body() raw: unknown,
  ): Promise<AppStackAcceptedEnvelope> {
    const body = peekBody(raw);
    const settings = typeof body === "object" && body !== null && "parameters" in body;
    const permission = APP_STACK_KIND_PERMISSIONS["stack.deploy"];
    return this.#queue(req, orgId, stackId, settings ? [permission, "app.update"] : permission, (ctx, stack) =>
      this.stacks.deploy(ctx, stack, DeployAppStackInputSchema.parse(raw ?? {})),
    );
  }

  @Post(":stackId/start")
  @HttpCode(HttpStatus.ACCEPTED)
  public start(@Req() req: FastifyRequest, @Param("orgId") orgId: string, @Param("stackId") stackId: string, @Body() raw: unknown) {
    return this.#act(req, orgId, stackId, raw, "stack.start");
  }

  @Post(":stackId/stop")
  @HttpCode(HttpStatus.ACCEPTED)
  public stop(@Req() req: FastifyRequest, @Param("orgId") orgId: string, @Param("stackId") stackId: string, @Body() raw: unknown) {
    return this.#act(req, orgId, stackId, raw, "stack.stop");
  }

  @Post(":stackId/restart")
  @HttpCode(HttpStatus.ACCEPTED)
  public restart(@Req() req: FastifyRequest, @Param("orgId") orgId: string, @Param("stackId") stackId: string, @Body() raw: unknown) {
    return this.#act(req, orgId, stackId, raw, "stack.restart");
  }

  @Post(":stackId/upgrade")
  @HttpCode(HttpStatus.ACCEPTED)
  public upgrade(
    @Req() req: FastifyRequest,
    @Param("orgId") orgId: string,
    @Param("stackId") stackId: string,
    @Body() raw: unknown,
  ): Promise<AppStackAcceptedEnvelope> {
    return this.#queue(req, orgId, stackId, APP_STACK_KIND_PERMISSIONS["stack.upgrade"], (ctx, stack) =>
      this.stacks.upgrade(ctx, stack, parseUpgrade(raw)),
    );
  }

  @Post(":stackId/rollback")
  @HttpCode(HttpStatus.ACCEPTED)
  public rollback(
    @Req() req: FastifyRequest,
    @Param("orgId") orgId: string,
    @Param("stackId") stackId: string,
    @Body() raw: unknown,
  ): Promise<AppStackAcceptedEnvelope> {
    return this.#queue(req, orgId, stackId, APP_STACK_KIND_PERMISSIONS["stack.rollback"], (ctx, stack) =>
      this.stacks.rollback(ctx, stack, RollbackAppStackInputSchema.parse(raw ?? {})),
    );
  }

  /** The name must be typed exactly; volumes are kept unless `destroyData` is true. */
  @Delete(":stackId")
  @HttpCode(HttpStatus.ACCEPTED)
  public remove(
    @Req() req: FastifyRequest,
    @Param("orgId") orgId: string,
    @Param("stackId") stackId: string,
    @Body() raw: unknown,
  ): Promise<AppStackAcceptedEnvelope> {
    return this.#queue(req, orgId, stackId, APP_STACK_KIND_PERMISSIONS["stack.delete"], (ctx, stack) =>
      this.stacks.remove(ctx, stack, DeleteAppStackInputSchema.parse(raw ?? {})),
    );
  }

  @Get(":stackId/deployments")
  public async deployments(
    @Req() req: FastifyRequest,
    @Param("orgId") orgId: string,
    @Param("stackId") stackId: string,
    @Query() rawQuery?: RawQuery,
  ): Promise<Listed<AppStackDeploymentDto>> {
    const stack = await this.#read(req, orgId, stackId, "app.read");
    return this.#listed(req, rawQuery, (page) => this.stacks.deployments(stack, page));
  }

  @Get(":stackId/components/:componentKey/logs")
  public async logs(
    @Req() req: FastifyRequest,
    @Param("orgId") orgId: string,
    @Param("stackId") stackId: string,
    @Param("componentKey") componentKey: string,
    @Query() rawQuery?: RawQuery,
  ): Promise<{ data: AppStackComponentLogsDto }> {
    const stack = await this.#read(req, orgId, stackId, "app.read");
    const { tail } = AppStackLogsQuerySchema.parse(rawQuery ?? {});
    return { data: await this.stacks.logs(stack, componentKey, tail ?? APP_STACK_LOG_TAIL_DEFAULT) };
  }

  @Get(":stackId/components/:componentKey/health")
  public async health(
    @Req() req: FastifyRequest,
    @Param("orgId") orgId: string,
    @Param("stackId") stackId: string,
    @Param("componentKey") componentKey: string,
  ): Promise<{ data: AppStackComponentHealthDto }> {
    const stack = await this.#read(req, orgId, stackId, "app.read");
    return { data: await this.stacks.health(stack, componentKey) };
  }

  /** Write-only: the answer says that a value is set, never which. Queues nothing; the next deploy uses it. */
  @Post(":stackId/secrets")
  @HttpCode(HttpStatus.OK)
  public async setSecret(
    @Req() req: FastifyRequest,
    @Param("orgId") orgId: string,
    @Param("stackId") stackId: string,
    @Body() raw: unknown,
  ): Promise<{ data: AppStackSecretStateDto }> {
    const auth = await this.#guard(req, orgId, "app.update", stackId);
    const stack = await this.stacks.require(orgId, stackId);
    const parsed = SetAppStackSecretInputSchema.safeParse(raw ?? {});
    if (!parsed.success) {
      if (parsed.error.issues.some((issue) => issue.path[0] === "value" && issue.code === "too_small")) throw valueTooShort("value");
      throw parsed.error;
    }
    return { data: await this.stacks.setSecret(this.#context(auth, req, orgId, ""), stack, parsed.data) };
  }

  /** Backups of the application, newest first (ADR-0038): whether each copy is good, never where it is. */
  @Get(":stackId/backups")
  public async listBackups(
    @Req() req: FastifyRequest,
    @Param("orgId") orgId: string,
    @Param("stackId") stackId: string,
  ): Promise<{ data: AppStackBackupsDto }> {
    const auth = await this.#guard(req, orgId, "app.read", stackId);
    const stack = await this.stacks.require(orgId, stackId);
    return { data: await this.backups.list(stack, this.#mayRecover(auth, orgId)) };
  }

  /** Whether the application is saved every night, the last night that skipped it and why, and whether this caller may change it. */
  @Get(":stackId/backup-targets")
  public async destinations(@Req() req: FastifyRequest, @Param("orgId") orgId: string, @Param("stackId") stackId: string) {
    await this.#backupOwner(req, orgId, stackId);
    return { data: await this.policies.destinations(orgId, stackId) };
  }

  @Put(":stackId/backup-targets")
  public async setDestinations(@Req() req: FastifyRequest, @Param("orgId") orgId: string,
    @Param("stackId") stackId: string, @Body() raw: unknown) {
    const actorId = await this.#backupOwner(req, orgId, stackId);
    const { targetIds } = SetAppStackBackupTargetsInputSchema.parse(raw);
    return { data: await this.policies.destinations(orgId, stackId, { actorId, targetIds }) };
  }

  async #backupOwner(req: FastifyRequest, orgId: string, stackId: string) {
    const auth = await this.#guard(req, orgId, APP_STACK_KIND_PERMISSIONS["stack.backup"], stackId);
    if (!isBackupOwner(auth, orgId)) throw new ControlPlaneError("PERMISSION_DENIED", "Private backup policy");
    await this.stacks.require(orgId, stackId);
    return auth.user.id;
  }

  @Get(":stackId/backup-schedule")
  public async getBackupSchedule(
    @Req() req: FastifyRequest,
    @Param("orgId") orgId: string,
    @Param("stackId") stackId: string,
  ): Promise<{ data: AppStackBackupScheduleDto }> {
    const auth = await this.#guard(req, orgId, "app.read", stackId);
    const stack = await this.stacks.require(orgId, stackId);
    return { data: await this.backupSchedule.read(stack, this.#mayControl(auth, orgId, stack)) };
  }

  /** Off until someone who may control the application turns it on; the change is audited. */
  @Put(":stackId/backup-schedule")
  @HttpCode(HttpStatus.OK)
  public async setBackupSchedule(
    @Req() req: FastifyRequest,
    @Param("orgId") orgId: string,
    @Param("stackId") stackId: string,
    @Body() raw: unknown,
  ): Promise<{ data: AppStackBackupScheduleDto }> {
    const auth = await this.#guard(req, orgId, APP_STACK_KIND_PERMISSIONS["stack.backup"], stackId);
    const stack = await this.stacks.require(orgId, stackId);
    const input = UpdateAppStackBackupScheduleInputSchema.parse(raw ?? {});
    const ctx = this.#context(auth, req, orgId, "");
    return { data: await this.backupSchedule.set(ctx, stack, input.enabled, this.#mayControl(auth, orgId, stack)) };
  }

  /** The application is stopped for the copy and started again afterwards; one that was stopped stays stopped. */
  @Post(":stackId/backups")
  @HttpCode(HttpStatus.ACCEPTED)
  public async createBackup(
    @Req() req: FastifyRequest,
    @Param("orgId") orgId: string,
    @Param("stackId") stackId: string,
    @Body() raw: unknown,
  ): Promise<AppStackAcceptedEnvelope> {
    return this.#queueBackup(req, orgId, stackId, "stack.backup", (ctx, stack, requester) => {
      CreateAppStackBackupInputSchema.parse(raw ?? {});
      return this.backups.create(ctx, stack, requester);
    });
  }

  /** The target name is typed again and its current data are saved first. */
  @Post(":stackId/backups/:backupId/restore")
  @HttpCode(HttpStatus.ACCEPTED)
  public async restoreBackup(
    @Req() req: FastifyRequest,
    @Param("orgId") orgId: string,
    @Param("stackId") stackId: string,
    @Param("backupId") backupId: string,
    @Body() raw: unknown,
  ): Promise<AppStackAcceptedEnvelope> {
    return this.#queueBackup(req, orgId, stackId, "stack.restore", (ctx, stack, requester) =>
      this.backups.restore(ctx, stack, backupId, RestoreAppStackBackupInputSchema.parse(raw ?? {}), requester),
    );
  }

  #act(req: FastifyRequest, orgId: string, stackId: string, raw: unknown, kind: "stack.start" | "stack.stop" | "stack.restart") {
    return this.#queue(req, orgId, stackId, APP_STACK_KIND_PERMISSIONS[kind], (ctx, stack) => {
      AppStackActionInputSchema.parse(raw ?? {});
      return this.stacks.act(ctx, stack, kind);
    });
  }

  async #queue(
    req: FastifyRequest,
    orgId: string,
    stackId: string,
    permission: PermissionKey | readonly PermissionKey[],
    run: (ctx: AppStackRequestContext, stack: AppStackRow) => Promise<AppStackWriteResult>,
  ): Promise<AppStackAcceptedEnvelope> {
    const auth = await this.#guard(req, orgId, permission, stackId);
    const ctx = this.#context(auth, req, orgId, requireIdempotencyKey(headersOf(req)));
    return this.#accepted(orgId, await run(ctx, await this.stacks.require(orgId, stackId)));
  }

  /** Like #queue; the hourly limit is the customer's, a server administrator is not counted (ADR-0038 K8). */
  async #queueBackup(
    req: FastifyRequest,
    orgId: string,
    stackId: string,
    kind: "stack.backup" | "stack.restore",
    run: (ctx: AppStackRequestContext, stack: AppStackRow, requester: AppStackBackupRequester) => Promise<AppStackWriteResult>,
  ): Promise<AppStackAcceptedEnvelope> {
    const auth = await this.#guard(req, orgId, APP_STACK_KIND_PERMISSIONS[kind], stackId);
    const ctx = this.#context(auth, req, orgId, requireIdempotencyKey(headersOf(req)));
    const stack = await this.stacks.require(orgId, stackId);
    const limited = !(auth.principal.globalRoles ?? []).includes("infrastructure_admin");
    return this.#accepted(orgId, await run(ctx, stack, { limited, mayRecover: this.#mayRecover(auth, orgId) }), { announceReplay: true });
  }

  #mayRecover(auth: AuthenticatedRequestContext, orgId: string) {
    return (id: string) => {
      const resource = { id, organizationId: orgId };
      return this.authz.allowsOrgPermission(auth, orgId, "app.read", resource)
        && this.authz.allowsOrgPermission(auth, orgId, "app.control", resource);
    };
  }

  /** The permission the backup routes ask, decided as their guard decides (a suspended organization has none). */
  #mayControl(auth: AuthenticatedRequestContext, orgId: string, stack: AppStackRow): boolean {
    return this.authz.allowsOrgPermission(auth, orgId, APP_STACK_KIND_PERMISSIONS["stack.backup"], { id: stack.id, organizationId: orgId });
  }

  async #read(req: FastifyRequest, orgId: string, stackId: string, permission: PermissionKey): Promise<AppStackRow> {
    await this.#guard(req, orgId, permission, stackId);
    return this.stacks.require(orgId, stackId);
  }

  async #guard(
    req: FastifyRequest,
    orgId: string,
    permission: PermissionKey | readonly PermissionKey[],
    stackId: string | null,
  ): Promise<AuthenticatedRequestContext> {
    const auth = await this.authz.authenticateRequest(req);
    for (const key of [permission].flat()) {
      await this.authz.requireOrgPermission(auth, req, {
        organizationId: orgId,
        permission: key,
        targetType: "app_stack",
        // A grant or a denial given on this application decides, as on the sites' routes.
        ...(stackId === null ? {} : { targetId: stackId, resource: { id: stackId, organizationId: orgId } }),
      });
    }
    requireAppFeature(this.gate, "applicationStacksAvailable");
    return auth;
  }

  #context(auth: AuthenticatedRequestContext, req: FastifyRequest, orgId: string, idempotencyKey: string): AppStackRequestContext {
    return {
      organizationId: orgId,
      userId: auth.user.id,
      idempotencyKey,
      audit: (tx, event) => this.authz.recordAudit(auth, req, { organizationId: orgId, ...event }, tx),
    };
  }

  /** After commit: a replay or a draft queues nothing new. `announceReplay`: see `appStackAcceptedEnvelope`. */
  #accepted(orgId: string, r: AppStackWriteResult, options: { readonly announceReplay?: boolean } = {}): AppStackAcceptedEnvelope {
    if (!r.idempotentReplay && r.operation) this.outboxWorker.triggerAsync();
    return appStackAcceptedEnvelope(orgId, r, options);
  }

  async #listed<T>(
    req: FastifyRequest,
    rawQuery: RawQuery,
    load: (page: PaginationParams) => Promise<{ data: T[]; total: number; page: CursorPage }>,
  ): Promise<Listed<T>> {
    AppStackListQuerySchema.parse(rawQuery ?? {});
    const pagination = parsePaginationQuery(rawQuery);
    const { data, total, page } = await load(pagination);
    return {
      data,
      meta: { total, cursor: pagination.cursor ?? null, requestId: resolveRequestId(req), timestamp: new Date().toISOString() },
      page,
    };
  }
}
