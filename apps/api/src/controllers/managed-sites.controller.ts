import { Body, Controller, Delete, Get, HttpCode, HttpStatus, Inject, Param, Patch, Post, Query, Req } from "@nestjs/common";
import { filterAuthorizedResources } from "@hosting-panel/authz";
import {
  ChangeSiteRuntimeInputSchema,
  CreateManagedSiteInputSchema,
  DeleteSiteInputSchema,
  SiteActionInputSchema,
  type CursorPage,
  type ManagedSiteDto,
  type PermissionKey,
  type SiteLogLineDto,
} from "@hosting-panel/contracts";
import type { FastifyRequest } from "fastify";
import { AuthzContextService } from "../auth/authz-context.service.js";
import { paginateItems, parsePaginationQuery, requireIdempotencyKey } from "../common/control-plane.error.js";
import { peekBody } from "../common/deferred-body-error.js";
import { OutboxWorkerService } from "../runtime/outbox-worker.service.js";
import { ManagedSitesService, type ManagedSiteAccepted } from "../sites/managed-sites.service.js";

interface ManagedSiteAcceptedEnvelope {
  readonly data: ManagedSiteAccepted;
  readonly links: { readonly operation: string };
}

const headersOf = (req: FastifyRequest) => req.headers as Record<string, string | string[] | undefined>;

@Controller("v1/organizations/:orgId/managed-sites")
export class ManagedSitesController {
  public constructor(
    @Inject(ManagedSitesService) private readonly sitesService: ManagedSitesService,
    @Inject(AuthzContextService) private readonly authzService: AuthzContextService,
    @Inject(OutboxWorkerService) private readonly outboxWorker: OutboxWorkerService,
  ) {}

  @Post()
  @HttpCode(HttpStatus.ACCEPTED)
  public async create(
    @Req() req: FastifyRequest,
    @Param("orgId") orgId: string,
    @Body() rawBody: unknown,
  ): Promise<ManagedSiteAcceptedEnvelope> {
    const auth = await this.authzService.authenticateRequest(req);
    await this.authzService.requireOrgPermission(auth, req, {
      organizationId: orgId,
      permission: "site.create",
      targetType: "site",
    });
    const idempotencyKey = requireIdempotencyKey(headersOf(req));
    const body = CreateManagedSiteInputSchema.parse(rawBody ?? {});

    // The site.create audit row is written inside the creating transaction (createSiteTransactional).
    const accepted = await this.sitesService.create({
      organizationId: orgId,
      body,
      actorId: auth.user.id,
      idempotencyKey,
      placementAccess: "customer",
    });
    this.outboxWorker.triggerAsync();
    return this.#accepted(orgId, accepted);
  }

  @Get()
  public async list(
    @Req() req: FastifyRequest,
    @Param("orgId") orgId: string,
    @Query() rawQuery?: Record<string, unknown>,
  ): Promise<{ data: ManagedSiteDto[]; page: CursorPage }> {
    const auth = await this.authzService.authenticateRequest(req);
    await this.authzService.requireOrgPermission(auth, req, {
      organizationId: orgId,
      permission: "site.read",
      targetType: "site",
    });
    const pagination = parsePaginationQuery(rawQuery);
    // The caller's rights apply to every site of the organisation before the page is cut (issue #338).
    const rows = await this.sitesService.list(orgId);
    return paginateItems(filterAuthorizedResources(auth.principal, orgId, "site.read", rows), pagination);
  }

  @Get(":siteId")
  public async get(
    @Req() req: FastifyRequest,
    @Param("orgId") orgId: string,
    @Param("siteId") siteId: string,
  ): Promise<{ data: ManagedSiteDto }> {
    const auth = await this.authzService.authenticateRequest(req);
    const site = await this.sitesService.get(siteId, orgId, { withPhpVersions: true });
    await this.authzService.requireOrgPermission(auth, req, {
      organizationId: orgId,
      permission: "site.read",
      targetType: "site",
      targetId: siteId,
      resource: { id: site.id, organizationId: site.organizationId },
    });
    return { data: site };
  }

  @Post(":siteId/actions")
  @HttpCode(HttpStatus.ACCEPTED)
  public async act(
    @Req() req: FastifyRequest,
    @Param("orgId") orgId: string,
    @Param("siteId") siteId: string,
    @Body() rawBody: unknown,
  ): Promise<ManagedSiteAcceptedEnvelope> {
    const auth = await this.authzService.authenticateRequest(req);
    const site = await this.sitesService.get(siteId, orgId);
    // Permission first (a body that fails validation must not tell a collaborator more than a 403). A malformed
    // body names no action, so it is checked against site.create, like an unknown action.
    const requested = (peekBody(rawBody) as { action?: unknown } | null | undefined)?.action;
    const permission: PermissionKey =
      requested === "stop" ? "service.stop" : requested === "start" || requested === "restart" ? "service.restart" : "site.create";
    await this.#require(auth, req, orgId, site, permission);
    const { action } = SiteActionInputSchema.parse(rawBody ?? {});
    const idempotencyKey = requireIdempotencyKey(headersOf(req));

    // The row is written with the operation, once: a failed insert queues nothing, and a repeated key adds none.
    const accepted = await this.sitesService.act(siteId, orgId, action, auth.user.id, idempotencyKey, (tx, operationId) =>
      this.authzService.recordAudit(
        auth,
        req,
        { organizationId: orgId, action: `site.${action}`, targetType: "site", targetId: siteId, details: { operationId } },
        tx,
      ),
    );
    this.outboxWorker.triggerAsync();
    return this.#accepted(orgId, accepted);
  }

  @Patch(":siteId/runtime")
  @HttpCode(HttpStatus.ACCEPTED)
  public async changeRuntime(
    @Req() req: FastifyRequest,
    @Param("orgId") orgId: string,
    @Param("siteId") siteId: string,
    @Body() rawBody: unknown,
  ): Promise<ManagedSiteAcceptedEnvelope> {
    const auth = await this.authzService.authenticateRequest(req);
    const site = await this.sitesService.get(siteId, orgId);
    await this.#require(auth, req, orgId, site, "service.deploy");
    const body = ChangeSiteRuntimeInputSchema.parse(rawBody ?? {});
    const idempotencyKey = requireIdempotencyKey(headersOf(req));

    const accepted = await this.sitesService.changeRuntime(siteId, orgId, body.phpVersion, auth.user.id, idempotencyKey, (tx, operationId) =>
      this.authzService.recordAudit(
        auth,
        req,
        {
          organizationId: orgId,
          action: "site.runtime.change",
          targetType: "site",
          targetId: siteId,
          details: { operationId, phpVersion: body.phpVersion },
        },
        tx,
      ),
    );
    this.outboxWorker.triggerAsync();
    return this.#accepted(orgId, accepted);
  }

  @Delete(":siteId")
  @HttpCode(HttpStatus.ACCEPTED)
  public async remove(
    @Req() req: FastifyRequest,
    @Param("orgId") orgId: string,
    @Param("siteId") siteId: string,
    @Body() rawBody: unknown,
  ): Promise<ManagedSiteAcceptedEnvelope> {
    const auth = await this.authzService.authenticateRequest(req);
    const site = await this.sitesService.get(siteId, orgId);
    await this.#require(auth, req, orgId, site, "site.delete");
    const body = DeleteSiteInputSchema.parse(rawBody ?? {});
    const idempotencyKey = requireIdempotencyKey(headersOf(req));

    const accepted = await this.sitesService.remove(siteId, orgId, body.confirmName, auth.user.id, idempotencyKey, (tx, operationId) =>
      this.authzService.recordAudit(
        auth,
        req,
        { organizationId: orgId, action: "site.delete", targetType: "site", targetId: siteId, details: { operationId } },
        tx,
      ),
    );
    this.outboxWorker.triggerAsync();
    return this.#accepted(orgId, accepted);
  }

  @Get(":siteId/logs")
  public async logs(
    @Req() req: FastifyRequest,
    @Param("orgId") orgId: string,
    @Param("siteId") siteId: string,
    @Query("tail") tail?: string,
  ): Promise<{ data: SiteLogLineDto[] }> {
    const auth = await this.authzService.authenticateRequest(req);
    const site = await this.sitesService.get(siteId, orgId);
    await this.#require(auth, req, orgId, site, "service.logs.read");
    return { data: await this.sitesService.logs(siteId, orgId, tail === undefined ? 200 : Number(tail)) };
  }

  async #require(
    auth: Awaited<ReturnType<AuthzContextService["authenticateRequest"]>>,
    req: FastifyRequest,
    orgId: string,
    site: ManagedSiteDto,
    permission: PermissionKey,
  ): Promise<void> {
    await this.authzService.requireOrgPermission(auth, req, {
      organizationId: orgId,
      permission,
      targetType: "site",
      targetId: site.id,
      resource: { id: site.id, organizationId: site.organizationId },
    });
  }

  #accepted(orgId: string, accepted: ManagedSiteAccepted): ManagedSiteAcceptedEnvelope {
    return {
      data: accepted,
      links: { operation: `/v1/organizations/${orgId}/operations/${accepted.operationId}` },
    };
  }
}
