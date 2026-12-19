import { Body, Controller, Delete, Get, HttpCode, HttpStatus, Inject, Optional, Param, Patch, Post, Put, Req } from "@nestjs/common";
import {
  AddSiteDomainInputSchema,
  AdminCreateSiteInputSchema,
  BindSiteManagedServiceRequestSchema,
  ChangeSiteOwnerInputSchema,
  ChangeSiteTemplateVersionInputSchema,
  CreateManagedServiceRequestSchema,
  DeleteSiteInputSchema,
  RestartInputSchema,
  SetDomainChallengeInputSchema,
  SiteActionInputSchema,
  type AdminSiteDto,
  type AdminSitesListDto,
  type ManagedServiceDto,
  type SiteAvailabilityDto,
  type SiteDomainsDto,
  type SiteManagedServiceBindingDto,
  type SiteMoveAcceptedDto,
} from "@hosting-panel/contracts";
import { appendAuditEvent, type DatabaseExecutor } from "@hosting-panel/database";
import type { FastifyRequest } from "fastify";
import { AuthzContextService } from "../auth/authz-context.service.js";
import { requireServerAdmin } from "../auth/server-admin.guard.js";
import {
  ControlPlaneError,
  extractClientIp,
  extractRawHeader,
  requireIdempotencyKey,
  resolveRequestId,
} from "../common/control-plane.error.js";
import { ManagedServicesService } from "../ha/managed-services.service.js";
import { OutboxWorkerService } from "../runtime/outbox-worker.service.js";
import { ManagedSitesService, type ManagedSiteAccepted } from "../sites/managed-sites.service.js";
import { SiteDomainsService, type DomainAudit } from "../sites/site-domains.service.js";
import { SiteHaService } from "../sites/site-ha.service.js";

type AuditEvent = { readonly action: string; readonly targetType: string; readonly targetId: string; readonly details: Record<string, unknown> };

const headersOf = (req: FastifyRequest) => req.headers as Record<string, string | string[] | undefined>;

@Controller("v1/admin/sites")
export class AdminSitesController {
  public constructor(
    @Inject(ManagedSitesService) private readonly sitesService: ManagedSitesService,
    @Inject(AuthzContextService) private readonly authz: AuthzContextService,
    @Inject(OutboxWorkerService) private readonly outboxWorker: OutboxWorkerService,
    @Inject(SiteDomainsService) private readonly domainsService: SiteDomainsService,
    @Inject(SiteHaService) private readonly siteHa: SiteHaService,
    @Optional() @Inject(ManagedServicesService) private readonly managedServices?: ManagedServicesService,
  ) {}

  @Get()
  public async list(@Req() req: FastifyRequest): Promise<{ data: AdminSitesListDto }> {
    await requireServerAdmin(this.authz, req, null, "site");
    return { data: await this.sitesService.listAll() };
  }

  @Get(":siteId")
  public async get(
    @Req() req: FastifyRequest,
    @Param("siteId") siteId: string,
  ): Promise<{ data: AdminSiteDto }> {
    await requireServerAdmin(this.authz, req, siteId, "site");
    return { data: await this.sitesService.getAdminSite(siteId) };
  }

  @Get(":siteId/availability")
  public async getAvailability(
    @Req() req: FastifyRequest,
    @Param("siteId") siteId: string,
  ): Promise<{ data: SiteAvailabilityDto }> {
    await requireServerAdmin(this.authz, req, siteId, "site");
    return { data: await this.siteHa.getSiteAvailability(siteId) };
  }

  @Put(":siteId/availability")
  public async configureAvailability(
    @Req() req: FastifyRequest,
    @Param("siteId") siteId: string,
    @Body() body: unknown,
  ): Promise<{ data: SiteAvailabilityDto }> {
    const auth = await requireServerAdmin(this.authz, req, siteId, "site");
    return { data: await this.siteHa.configureSiteAvailability(siteId, body, auth.user.id) };
  }

  @Post(":siteId/move")
  @HttpCode(HttpStatus.ACCEPTED)
  public async moveSite(
    @Req() req: FastifyRequest,
    @Param("siteId") siteId: string,
    @Body() body: unknown,
  ): Promise<{ data: SiteMoveAcceptedDto }> {
    const auth = await requireServerAdmin(this.authz, req, siteId, "site");
    const idempotencyKey = requireIdempotencyKey(headersOf(req));
    const accepted = await this.siteHa.enqueueMoveSite(siteId, body, auth.user.id, idempotencyKey);
    this.outboxWorker.triggerAsync();
    return { data: accepted };
  }

  @Get(":siteId/managed-services")
  public async listManagedServices(
    @Req() req: FastifyRequest,
    @Param("siteId") siteId: string,
  ): Promise<{ data: SiteManagedServiceBindingDto[] }> {
    await requireServerAdmin(this.authz, req, siteId, "site");
    if (!this.managedServices) {
      throw new ControlPlaneError("NOT_SUPPORTED", "Managed service bindings are not available.");
    }
    await this.sitesService.ownerOf(siteId);
    return { data: await this.managedServices.listSiteBindings(siteId) };
  }

  @Post(":siteId/managed-services")
  @HttpCode(HttpStatus.CREATED)
  public async bindManagedService(
    @Req() req: FastifyRequest,
    @Param("siteId") siteId: string,
    @Body() raw: unknown,
  ): Promise<{ data: SiteManagedServiceBindingDto }> {
    const auth = await requireServerAdmin(this.authz, req, siteId, "site");
    if (!this.managedServices) {
      throw new ControlPlaneError("NOT_SUPPORTED", "Managed service bindings are not available.");
    }
    const body = BindSiteManagedServiceRequestSchema.parse(raw ?? {});
    const organizationId = await this.sitesService.ownerOf(siteId);
    const binding = await this.managedServices.bindToSite({
      organizationId,
      siteId,
      managedServiceId: body.managedServiceId,
      ...(body.envPrefix !== undefined ? { envPrefix: body.envPrefix } : {}),
      actorUserId: auth.user.id,
      requestContext: {
        ipAddress: extractClientIp(req),
        userAgent: extractRawHeader(headersOf(req), "user-agent") ?? null,
        requestId: resolveRequestId(req),
      },
    });
    return { data: binding };
  }

  @Post(":siteId/external-managed-services")
  @HttpCode(HttpStatus.CREATED)
  public async createExternalManagedService(
    @Req() req: FastifyRequest,
    @Param("siteId") siteId: string,
    @Body() body: unknown,
  ): Promise<{ data: ManagedServiceDto }> {
    const auth = await requireServerAdmin(this.authz, req, siteId, "site");
    if (!this.managedServices) {
      throw new ControlPlaneError("NOT_SUPPORTED", "Managed services are not enabled.");
    }
    const organizationId = await this.sitesService.ownerOf(siteId);
    const parsed = CreateManagedServiceRequestSchema.safeParse(body ?? {});
    if (!parsed.success) {
      throw new ControlPlaneError(
        "VALIDATION_ERROR",
        "The external managed service request is invalid.",
        {
          details: parsed.error.issues.map((issue) => ({
            field: issue.path.join(".") || "body",
            reason: issue.code,
            message: issue.message,
          })),
        },
      );
    }
    if (parsed.data.mode !== "external") {
      throw new ControlPlaneError(
        "VALIDATION_ERROR",
        "Only external managed services can be created through this endpoint.",
        {
          details: [
            {
              field: "mode",
              reason: "external_mode_required",
              message: "mode must be 'external'.",
            },
          ],
        },
      );
    }
    const created = await this.managedServices.createManagedService({
      organizationId,
      actorUserId: auth.user.id,
      clusterId: parsed.data.clusterId,
      ...(parsed.data.nodePoolId !== undefined ? { nodePoolId: parsed.data.nodePoolId } : {}),
      kind: parsed.data.kind,
      name: parsed.data.name,
      haTier: parsed.data.haTier,
      mode: "external",
      ...(parsed.data.external !== undefined ? { external: parsed.data.external } : {}),
      requestContext: {
        ipAddress: extractClientIp(req),
        userAgent: extractRawHeader(headersOf(req), "user-agent") ?? null,
        requestId: resolveRequestId(req),
      },
    });
    return { data: created };
  }

  @Delete(":siteId/managed-services/:managedServiceId")
  @HttpCode(HttpStatus.OK)
  public async unbindManagedService(
    @Req() req: FastifyRequest,
    @Param("siteId") siteId: string,
    @Param("managedServiceId") managedServiceId: string,
  ): Promise<{ data: { unbound: true } }> {
    const auth = await requireServerAdmin(this.authz, req, siteId, "site");
    if (!this.managedServices) {
      throw new ControlPlaneError("NOT_SUPPORTED", "Managed service bindings are not available.");
    }
    const organizationId = await this.sitesService.ownerOf(siteId);
    await this.managedServices.unbindFromSite({
      organizationId,
      siteId,
      managedServiceId,
      actorUserId: auth.user.id,
      requestContext: {
        ipAddress: extractClientIp(req),
        userAgent: extractRawHeader(headersOf(req), "user-agent") ?? null,
        requestId: resolveRequestId(req),
      },
    });
    return { data: { unbound: true } };
  }

  @Post()
  @HttpCode(HttpStatus.ACCEPTED)
  public async create(@Req() req: FastifyRequest, @Body() raw: unknown): Promise<{ data: ManagedSiteAccepted }> {
    const auth = await requireServerAdmin(this.authz, req, null, "site");
    const idempotencyKey = requireIdempotencyKey(headersOf(req));
    const { ownerOrganizationId, ...body } = AdminCreateSiteInputSchema.parse(raw ?? {});
    const organizationId = await this.sitesService.resolveOwner(ownerOrganizationId, {
      skipDefaultAllocation: Boolean(body.hostId || body.nodePoolId),
    });
    const accepted = await this.sitesService.create({
      organizationId,
      body,
      actorId: auth.user.id,
      idempotencyKey,
      audience: "admin",
      placementAccess: "admin",
      onNew: (tx, created) => this.#audit(auth, req, tx, "admin.site.create", created.siteId, created.operationId, { owner: ownerOrganizationId }),
    });
    this.outboxWorker.triggerAsync();
    return { data: accepted };
  }

  @Post(":siteId/owner")
  @HttpCode(HttpStatus.ACCEPTED)
  public async changeOwner(
    @Req() req: FastifyRequest,
    @Param("siteId") siteId: string,
    @Body() raw: unknown,
  ): Promise<{ data: ManagedSiteAccepted }> {
    const auth = await requireServerAdmin(this.authz, req, siteId, "site");
    const idempotencyKey = requireIdempotencyKey(headersOf(req));
    const { ownerOrganizationId } = ChangeSiteOwnerInputSchema.parse(raw ?? {});
    // The customer may be gone since the first request: a repeat is answered before it is looked up.
    const replay = await this.sitesService.acceptedUnderKey(siteId, idempotencyKey, ["site.reassign"]);
    if (replay) return { data: replay };
    const from = await this.sitesService.ownerOf(siteId);
    const to = await this.sitesService.resolveOwner(ownerOrganizationId, {
      skipDefaultAllocation: ownerOrganizationId === null,
    });
    const accepted = await this.sitesService.reassign(siteId, to, auth.user.id, idempotencyKey, (tx, operationId) =>
      this.#audit(auth, req, tx, "admin.site.reassign", siteId, operationId, { from, to }),
    );
    this.outboxWorker.triggerAsync();
    return { data: accepted };
  }

  @Post(":siteId/actions")
  @HttpCode(HttpStatus.ACCEPTED)
  public async act(
    @Req() req: FastifyRequest,
    @Param("siteId") siteId: string,
    @Body() raw: unknown,
  ): Promise<{ data: ManagedSiteAccepted }> {
    const auth = await requireServerAdmin(this.authz, req, siteId, "site");
    const idempotencyKey = requireIdempotencyKey(headersOf(req));
    const { action } = SiteActionInputSchema.parse(raw ?? {});
    if (action !== "retry") {
      throw new ControlPlaneError("VALIDATION_ERROR", "Only Try again is available here. Use the site's page for the other actions.");
    }
    const accepted = await this.sitesService.adminRetry(siteId, auth.user.id, idempotencyKey, (tx, operationId) =>
      this.#audit(auth, req, tx, "admin.site.retry", siteId, operationId),
    );
    this.outboxWorker.triggerAsync();
    return { data: accepted };
  }

  /** Restarts the site's container with a reason kept in the audit row. */
  @Post(":siteId/restart")
  @HttpCode(HttpStatus.ACCEPTED)
  public async restart(
    @Req() req: FastifyRequest,
    @Param("siteId") siteId: string,
    @Body() raw: unknown,
  ): Promise<{ data: ManagedSiteAccepted }> {
    const auth = await requireServerAdmin(this.authz, req, siteId, "site");
    const idempotencyKey = requireIdempotencyKey(headersOf(req));
    const { reason } = RestartInputSchema.parse(raw ?? {});
    const owner = await this.sitesService.ownerOf(siteId);
    // The row is written with the operation, once: a failed insert queues nothing (R195 1.4).
    const accepted = await this.sitesService.act(siteId, owner, "restart", auth.user.id, idempotencyKey, (tx, operationId) =>
      appendAuditEvent(tx, {
        actorId: auth.user.id,
        actorType: "user",
        organizationId: null,
        action: "admin.site.restart",
        targetType: "site",
        targetId: siteId,
        ipAddress: extractClientIp(req),
        userAgent: extractRawHeader(headersOf(req), "user-agent"),
        details: { outcome: "succeeded", requestId: resolveRequestId(req), operationId, reason },
      }).then(() => undefined),
    );
    this.outboxWorker.triggerAsync();
    return { data: accepted };
  }

  /** Moves a site to a newer version of its own template; the audit row is written with the operation. */
  @Post(":siteId/template-version")
  @HttpCode(HttpStatus.ACCEPTED)
  public async changeTemplateVersion(
    @Req() req: FastifyRequest,
    @Param("siteId") siteId: string,
    @Body() raw: unknown,
  ): Promise<{ data: ManagedSiteAccepted }> {
    const auth = await requireServerAdmin(this.authz, req, siteId, "site");
    const idempotencyKey = requireIdempotencyKey(headersOf(req));
    const { versionId } = ChangeSiteTemplateVersionInputSchema.parse(raw ?? {});
    const owner = await this.sitesService.ownerOf(siteId);
    const accepted = await this.sitesService.changeTemplateVersion({
      siteId,
      organizationId: owner,
      versionId,
      actorId: auth.user.id,
      idempotencyKey,
      onNew: (tx, operationId, change) =>
        appendAuditEvent(tx, {
          actorId: auth.user.id,
          actorType: "user",
          organizationId: owner,
          action: "admin.site.template_version",
          targetType: "site",
          targetId: siteId,
          ipAddress: extractClientIp(req),
          userAgent: extractRawHeader(headersOf(req), "user-agent"),
          details: { outcome: "succeeded", requestId: resolveRequestId(req), operationId, ...change },
        }),
    });
    this.outboxWorker.triggerAsync();
    return { data: accepted };
  }

  @Delete(":siteId")
  @HttpCode(HttpStatus.ACCEPTED)
  public async remove(
    @Req() req: FastifyRequest,
    @Param("siteId") siteId: string,
    @Body() raw: unknown,
  ): Promise<{ data: ManagedSiteAccepted }> {
    const auth = await requireServerAdmin(this.authz, req, siteId, "site");
    const idempotencyKey = requireIdempotencyKey(headersOf(req));
    const { confirmName } = DeleteSiteInputSchema.parse(raw ?? {});
    const owner = await this.sitesService.ownerOf(siteId);
    const accepted = await this.sitesService.remove(siteId, owner, confirmName, auth.user.id, idempotencyKey, (tx, operationId) =>
      this.#audit(auth, req, tx, "admin.site.delete", siteId, operationId),
    );
    this.outboxWorker.triggerAsync();
    return { data: accepted };
  }

  @Get(":siteId/domains")
  public async listDomains(@Req() req: FastifyRequest, @Param("siteId") siteId: string): Promise<{ data: SiteDomainsDto }> {
    await requireServerAdmin(this.authz, req, siteId, "site");
    return { data: await this.domainsService.list(siteId, await this.sitesService.ownerOf(siteId)) };
  }

  @Post(":siteId/domains")
  @HttpCode(HttpStatus.CREATED)
  public async addDomain(
    @Req() req: FastifyRequest,
    @Param("siteId") siteId: string,
    @Body() raw: unknown,
  ): Promise<{ data: SiteDomainsDto }> {
    const auth = await requireServerAdmin(this.authz, req, siteId, "site");
    const owner = await this.sitesService.ownerOf(siteId);
    const input = AddSiteDomainInputSchema.parse(raw ?? {});
    const auditAdded = this.#domainAuditIn(auth, req, siteId, "admin.site.domain.add");
    const actor =
      input.tlsVersionId === undefined
        ? { auditAdded }
        : {
            requestedByUserId: auth.user.id,
            idempotencyKey: requireIdempotencyKey(headersOf(req)),
            audit: (tx: DatabaseExecutor, event: AuditEvent) =>
              this.authz.recordAudit(auth, req, { organizationId: owner, ...event }, tx),
            auditAdded,
          };
    return { data: await this.domainsService.add(siteId, owner, input, actor) };
  }

  @Delete(":siteId/domains/:domainId")
  public async removeDomain(
    @Req() req: FastifyRequest,
    @Param("siteId") siteId: string,
    @Param("domainId") domainId: string,
  ): Promise<{ data: SiteDomainsDto }> {
    const auth = await requireServerAdmin(this.authz, req, siteId, "site");
    const owner = await this.sitesService.ownerOf(siteId);
    const audit = this.#domainAuditIn(auth, req, siteId, "admin.site.domain.remove");
    return { data: await this.domainsService.remove(siteId, owner, domainId, audit) };
  }

  @Patch(":siteId/domains/:domainId")
  public async setDomainChallenge(
    @Req() req: FastifyRequest,
    @Param("siteId") siteId: string,
    @Param("domainId") domainId: string,
    @Body() raw: unknown,
  ): Promise<{ data: SiteDomainsDto }> {
    const auth = await requireServerAdmin(this.authz, req, siteId, "site");
    const owner = await this.sitesService.ownerOf(siteId);
    const { challenge } = SetDomainChallengeInputSchema.parse(raw ?? {});
    // The service calls this inside the change, and only for a change that is written.
    const audit: DomainAudit = (tx, hostnames) => this.#domainAudit(auth, req, siteId, "admin.site.domain.challenge", hostnames, { challenge }, tx);
    const { data } = await this.domainsService.setChallenge(siteId, owner, domainId, challenge, audit);
    return { data };
  }

  @Post(":siteId/domains/:domainId/primary")
  @HttpCode(HttpStatus.OK)
  public async setPrimaryDomain(
    @Req() req: FastifyRequest,
    @Param("siteId") siteId: string,
    @Param("domainId") domainId: string,
  ): Promise<{ data: SiteDomainsDto }> {
    const auth = await requireServerAdmin(this.authz, req, siteId, "site");
    const owner = await this.sitesService.ownerOf(siteId);
    const audit = this.#domainAuditIn(auth, req, siteId, "admin.site.domain.primary");
    return { data: await this.domainsService.setPrimary(siteId, owner, domainId, audit) };
  }

  @Post(":siteId/domains/:domainId/check")
  @HttpCode(HttpStatus.OK)
  public async checkDomain(
    @Req() req: FastifyRequest,
    @Param("siteId") siteId: string,
    @Param("domainId") domainId: string,
  ): Promise<{ data: SiteDomainsDto }> {
    await requireServerAdmin(this.authz, req, siteId, "site");
    return { data: await this.domainsService.check(siteId, await this.sitesService.ownerOf(siteId), domainId) };
  }

  #domainAudit(
    auth: Awaited<ReturnType<typeof requireServerAdmin>>,
    req: FastifyRequest,
    siteId: string,
    action: string,
    hostnames: string[],
    extra: Record<string, unknown> = {},
    db?: DatabaseExecutor,
  ) {
    return this.authz.recordAudit(auth, req, { action, targetType: "site", targetId: siteId, details: { hostnames, ...extra } }, db);
  }

  /** The row of a change, written by the service on the transaction that makes it, and only for what it changed. */
  #domainAuditIn(auth: Awaited<ReturnType<typeof requireServerAdmin>>, req: FastifyRequest, siteId: string, action: string): DomainAudit {
    return (tx, hostnames) => this.#domainAudit(auth, req, siteId, action, hostnames, {}, tx);
  }

  /** The row of a site operation, for the transaction that queues it: written once, with the operation. */
  #audit(
    auth: Awaited<ReturnType<typeof requireServerAdmin>>,
    req: FastifyRequest,
    tx: DatabaseExecutor,
    action: string,
    siteId: string,
    operationId: string,
    details: Record<string, unknown> = {},
  ): Promise<void> {
    return this.authz.recordAudit(auth, req, { action, targetType: "site", targetId: siteId, details: { operationId, ...details } }, tx);
  }
}
