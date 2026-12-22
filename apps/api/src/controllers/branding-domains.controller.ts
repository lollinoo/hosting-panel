import { Body, Controller, Delete, Get, HttpCode, Inject, Param, Post, Put, Req } from "@nestjs/common";
import { BrandingDomainInputSchema, BrandingDomainSchema } from "@hosting-panel/contracts";
import type { FastifyRequest } from "fastify";
import { AuthzContextService } from "../auth/authz-context.service.js";
import { requireServerAdmin } from "../auth/server-admin.guard.js";
import { BrandingDomainsService } from "../branding/branding-domains.js";

@Controller("v1/admin/branding/customers/:orgId/domain")
export class BrandingDomainsController {
  public constructor(
    @Inject(BrandingDomainsService) private readonly domains: BrandingDomainsService,
    @Inject(AuthzContextService) private readonly authz: AuthzContextService,
  ) {}

  @Get()
  public async get(@Req() req: FastifyRequest, @Param("orgId") orgId: string) {
    await requireServerAdmin(this.authz, req, orgId, "branding");
    return { data: await this.domains.get(orgId) };
  }

  @Put()
  public async put(@Req() req: FastifyRequest, @Param("orgId") orgId: string, @Body() raw: unknown) {
    const auth = await requireServerAdmin(this.authz, req, orgId, "branding");
    const input = BrandingDomainInputSchema.parse(raw);
    return { data: await this.domains.configure(orgId, input, auth.user.id) };
  }

  @Delete()
  public async disable(@Req() req: FastifyRequest, @Param("orgId") orgId: string, @Body() raw: unknown) {
    const auth = await requireServerAdmin(this.authz, req, orgId, "branding");
    const current = BrandingDomainSchema.pick({ txtValue: true }).parse(raw);
    return { data: await this.domains.configure(orgId, current, auth.user.id) };
  }

  @Post("verify")
  @HttpCode(200)
  public async verify(@Req() req: FastifyRequest, @Param("orgId") orgId: string) {
    await requireServerAdmin(this.authz, req, orgId, "branding");
    return { data: await this.domains.verify(orgId) };
  }
}
