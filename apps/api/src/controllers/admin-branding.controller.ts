import { Body, Controller, Get, Inject, Patch, Req } from "@nestjs/common";
import { BrandingInputSchema, type BrandingDto } from "@hosting-panel/contracts";
import type { FastifyRequest } from "fastify";
import { AuthzContextService } from "../auth/authz-context.service.js";
import { requireServerAdmin } from "../auth/server-admin.guard.js";
import { BrandingService } from "../branding/branding.service.js";

const TARGET = "branding";

@Controller("v1/admin/branding")
export class AdminBrandingController {
  public constructor(
    @Inject(BrandingService) private readonly branding: BrandingService,
    @Inject(AuthzContextService) private readonly authz: AuthzContextService,
  ) {}

  @Get()
  public async get(@Req() req: FastifyRequest): Promise<{ data: BrandingDto }> {
    await requireServerAdmin(this.authz, req, null, TARGET);
    return { data: await this.branding.get() };
  }

  @Patch()
  public async save(@Req() req: FastifyRequest, @Body() raw: unknown): Promise<{ data: BrandingDto }> {
    const auth = await requireServerAdmin(this.authz, req, null, TARGET);
    const input = BrandingInputSchema.parse(raw ?? {});
    return { data: await this.branding.save(input, auth.user.id) };
  }
}
