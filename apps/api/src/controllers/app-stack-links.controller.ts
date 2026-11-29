import { Body, Controller, Delete, Get, HttpCode, HttpStatus, Inject, Param, Post, Req } from "@nestjs/common";
import { AppStackActionInputSchema, CreateAppStackLinkInputSchema, type AppStackLinksDto, type PermissionKey } from "@hosting-panel/contracts";
import type { AppStackRow } from "@hosting-panel/database";
import type { FastifyRequest } from "fastify";
import { APP_FEATURE_GATE_TOKEN, requireAppFeature, type AppFeatureGate } from "../app-stacks/app-feature-gate.js";
import { AppStackLinksService, type MayOnApplication } from "../app-stacks/app-stack-links.service.js";
import { AppStacksService, type AppStackRequestContext } from "../app-stacks/app-stacks.service.js";
import { AuthzContextService, type AuthenticatedRequestContext } from "../auth/authz-context.service.js";

/**
 * Private links between a database and an application of the same customer (ADR-0039). Synchronous like the web
 * addresses: no Idempotency-Key, no operation. A link is created from the application; either side can remove it, and
 * the caller needs `app.update` on both.
 * Order: authentication → organisation permission → capability gate → stack lookup (foreign or missing: 404) → body.
 */
@Controller("v1/organizations/:orgId/app-stacks/:stackId/links")
export class AppStackLinksController {
  public constructor(
    @Inject(AppStackLinksService) private readonly links: AppStackLinksService,
    @Inject(AppStacksService) private readonly stacks: AppStacksService,
    @Inject(AuthzContextService) private readonly authz: AuthzContextService,
    @Inject(APP_FEATURE_GATE_TOKEN) private readonly gate: AppFeatureGate,
  ) {}

  @Get()
  public async list(
    @Req() req: FastifyRequest,
    @Param("orgId") orgId: string,
    @Param("stackId") stackId: string,
  ): Promise<{ data: AppStackLinksDto }> {
    const { auth, stack } = await this.#require(req, orgId, stackId, "app.read");
    return { data: await this.links.list(stack, this.#may(auth, orgId)) };
  }

  @Post()
  @HttpCode(HttpStatus.CREATED)
  public async create(
    @Req() req: FastifyRequest,
    @Param("orgId") orgId: string,
    @Param("stackId") stackId: string,
    @Body() raw: unknown,
  ): Promise<{ data: AppStackLinksDto }> {
    const { auth, stack } = await this.#require(req, orgId, stackId, "app.update");
    const input = CreateAppStackLinkInputSchema.parse(raw ?? {});
    // The database is the second application the route names, in the body: what the caller may do with it decides
    // too, so a denied database cannot be linked to. A missing or foreign one is the same 404 as the service gives.
    const database = await this.stacks.require(orgId, input.databaseStackId);
    for (const permission of ["app.read", "app.update"] as const) {
      await this.authz.requireOrgPermission(auth, req, {
        organizationId: orgId,
        permission,
        targetType: "app_stack",
        targetId: database.id,
        resource: { id: database.id, organizationId: orgId },
      });
    }
    return { data: await this.links.create(this.#context(auth, req, orgId), stack, input, this.#may(auth, orgId)) };
  }

  @Delete(":linkId")
  public async remove(
    @Req() req: FastifyRequest,
    @Param("orgId") orgId: string,
    @Param("stackId") stackId: string,
    @Param("linkId") linkId: string,
    @Body() raw: unknown,
  ): Promise<{ data: AppStackLinksDto }> {
    const { auth, stack } = await this.#require(req, orgId, stackId, "app.update");
    AppStackActionInputSchema.parse(raw ?? {});
    // The link joins two applications and the other one decides too, as the database does for a create; it is asked before
    // anything is marked. No such link, one already being removed or one whose other application is deleted is not asked.
    const other = await this.links.otherSide(stack, linkId);
    if (other !== null) {
      await this.authz.requireOrgPermission(auth, req, {
        organizationId: orgId,
        permission: "app.update",
        targetType: "app_stack",
        targetId: other,
        resource: { id: other, organizationId: orgId },
      });
    }
    return { data: await this.links.remove(this.#context(auth, req, orgId), stack, linkId, this.#may(auth, orgId)) };
  }

  #may(auth: AuthenticatedRequestContext, orgId: string): MayOnApplication {
    // A grant or a denial given on the application counts, as it does on the routes that name it.
    return (permission, stackId) => this.authz.allowsOrgPermission(auth, orgId, permission, { id: stackId, organizationId: orgId });
  }

  async #require(
    req: FastifyRequest,
    orgId: string,
    stackId: string,
    permission: PermissionKey,
  ): Promise<{ auth: AuthenticatedRequestContext; stack: AppStackRow }> {
    const auth = await this.authz.authenticateRequest(req);
    await this.authz.requireOrgPermission(auth, req, {
      organizationId: orgId,
      permission,
      targetType: "app_stack",
      targetId: stackId,
      resource: { id: stackId, organizationId: orgId },
    });
    requireAppFeature(this.gate, "applicationStacksAvailable");
    return { auth, stack: await this.stacks.require(orgId, stackId) };
  }

  #context(auth: AuthenticatedRequestContext, req: FastifyRequest, orgId: string): AppStackRequestContext {
    return {
      organizationId: orgId,
      userId: auth.user.id,
      idempotencyKey: "",
      audit: (tx, event) => this.authz.recordAudit(auth, req, { organizationId: orgId, ...event }, tx),
    };
  }
}
