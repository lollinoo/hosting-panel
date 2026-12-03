import { Body, Controller, Delete, Get, HttpCode, HttpStatus, Inject, Param, Post, Req } from "@nestjs/common";
import { AddSiteDomainInputSchema, type PermissionKey, type SiteDomainsDto } from "@hosting-panel/contracts";
import type { DatabaseExecutor } from "@hosting-panel/database";
import type { FastifyRequest } from "fastify";
import { requireIdempotencyKey } from "../common/control-plane.error.js";
import { AuthzContextService } from "../auth/authz-context.service.js";
import { ManagedSitesService } from "../sites/managed-sites.service.js";
import { SiteDomainsService, type DomainAudit } from "../sites/site-domains.service.js";

const headersOf = (req: FastifyRequest) => req.headers as Record<string, string | string[] | undefined>;

type Auth = Awaited<ReturnType<AuthzContextService["authenticateRequest"]>>;
type AuditEvent = { readonly action: string; readonly targetType: string; readonly targetId: string; readonly details: Record<string, unknown> };

/** No Idempotency-Key: every call is idempotent by design, except an add on an imported certificate (`tlsVersionId`), which queues an operation. */
@Controller("v1/organizations/:orgId/managed-sites/:siteId/domains")
export class SiteDomainsController {
  public constructor(
    @Inject(SiteDomainsService) private readonly domainsService: SiteDomainsService,
    @Inject(ManagedSitesService) private readonly sitesService: ManagedSitesService,
    @Inject(AuthzContextService) private readonly authzService: AuthzContextService,
  ) {}

  @Get()
  public async list(
    @Req() req: FastifyRequest,
    @Param("orgId") orgId: string,
    @Param("siteId") siteId: string,
  ): Promise<{ data: SiteDomainsDto }> {
    await this.#require(req, orgId, siteId, "site.read");
    return { data: await this.domainsService.list(siteId, orgId) };
  }

  @Post()
  @HttpCode(HttpStatus.CREATED)
  public async add(
    @Req() req: FastifyRequest,
    @Param("orgId") orgId: string,
    @Param("siteId") siteId: string,
    @Body() raw: unknown,
  ): Promise<{ data: SiteDomainsDto }> {
    const auth = await this.#require(req, orgId, siteId, "site.update");
    const input = AddSiteDomainInputSchema.parse(raw ?? {});
    // Naming an imported certificate assigns it: that needs the certificate permission, not only site.update.
    if (input.tlsVersionId !== undefined) await this.#require(req, orgId, siteId, "site.certificates.manage");
    const auditAdded = this.#auditIn(auth, req, orgId, siteId, "site.domain.add");
    const actor =
      input.tlsVersionId === undefined
        ? { auditAdded }
        : {
            requestedByUserId: auth.user.id,
            idempotencyKey: requireIdempotencyKey(headersOf(req)),
            audit: (tx: DatabaseExecutor, event: AuditEvent) =>
              this.authzService.recordAudit(auth, req, { organizationId: orgId, ...event }, tx),
            auditAdded,
          };
    return { data: await this.domainsService.add(siteId, orgId, input, actor) };
  }

  @Delete(":domainId")
  public async remove(
    @Req() req: FastifyRequest,
    @Param("orgId") orgId: string,
    @Param("siteId") siteId: string,
    @Param("domainId") domainId: string,
  ): Promise<{ data: SiteDomainsDto }> {
    const auth = await this.#require(req, orgId, siteId, "site.update");
    const audit = this.#auditIn(auth, req, orgId, siteId, "site.domain.remove");
    return { data: await this.domainsService.remove(siteId, orgId, domainId, audit) };
  }

  @Post(":domainId/primary")
  @HttpCode(HttpStatus.OK)
  public async setPrimary(
    @Req() req: FastifyRequest,
    @Param("orgId") orgId: string,
    @Param("siteId") siteId: string,
    @Param("domainId") domainId: string,
  ): Promise<{ data: SiteDomainsDto }> {
    const auth = await this.#require(req, orgId, siteId, "site.update");
    const audit = this.#auditIn(auth, req, orgId, siteId, "site.domain.primary");
    return { data: await this.domainsService.setPrimary(siteId, orgId, domainId, audit) };
  }

  @Post(":domainId/check")
  @HttpCode(HttpStatus.OK)
  public async check(
    @Req() req: FastifyRequest,
    @Param("orgId") orgId: string,
    @Param("siteId") siteId: string,
    @Param("domainId") domainId: string,
  ): Promise<{ data: SiteDomainsDto }> {
    await this.#require(req, orgId, siteId, "site.read");
    return { data: await this.domainsService.check(siteId, orgId, domainId) };
  }

  /** Another organization's site is a 404 before any permission check. */
  async #require(req: FastifyRequest, orgId: string, siteId: string, permission: PermissionKey): Promise<Auth> {
    const auth = await this.authzService.authenticateRequest(req);
    const site = await this.sitesService.get(siteId, orgId);
    await this.authzService.requireOrgPermission(auth, req, {
      organizationId: orgId,
      permission,
      targetType: "site",
      targetId: site.id,
      resource: { id: site.id, organizationId: site.organizationId },
    });
    return auth;
  }

  /** The row of a change, written by the service on the transaction that makes it, and only for what it changed. */
  #auditIn(auth: Auth, req: FastifyRequest, orgId: string, siteId: string, action: string): DomainAudit {
    return (tx, hostnames) =>
      this.authzService.recordAudit(
        auth,
        req,
        { organizationId: orgId, action, targetType: "site", targetId: siteId, details: { hostnames } },
        tx,
      );
  }
}
