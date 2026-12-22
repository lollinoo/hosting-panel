import { Body, Controller, Delete, Get, HttpCode, HttpStatus, Inject, Param, Patch, Post, Put, Req } from "@nestjs/common";
import {
  BrandingAssetSlotSchema,
  BrandingInputSchema,
  CustomerBrandingPatchSchema,
  BrandingTestEmailInputSchema,
  UploadBrandingAssetInputSchema,
  type AdminBrandingDto,
  type MailTestResult,
} from "@hosting-panel/contracts";
import type { FastifyRequest } from "fastify";
import { AuthzContextService } from "../auth/authz-context.service.js";
import { requireServerAdmin } from "../auth/server-admin.guard.js";
import { BrandingService } from "../branding/branding.service.js";
import { MailRelayService } from "../mail/mail-relay.service.js";

const TARGET = "branding";

@Controller("v1/admin/branding")
export class AdminBrandingController {
  public constructor(
    @Inject(BrandingService) private readonly branding: BrandingService,
    @Inject(MailRelayService) private readonly mailRelay: MailRelayService,
    @Inject(AuthzContextService) private readonly authz: AuthzContextService,
  ) {}

  @Get()
  public async get(@Req() req: FastifyRequest): Promise<{ data: AdminBrandingDto }> {
    await requireServerAdmin(this.authz, req, null, TARGET);
    return { data: await this.branding.getAdmin() };
  }

  @Patch()
  public async save(@Req() req: FastifyRequest, @Body() raw: unknown): Promise<{ data: AdminBrandingDto }> {
    const auth = await requireServerAdmin(this.authz, req, null, TARGET);
    const input = BrandingInputSchema.parse(raw ?? {});
    return { data: await this.branding.save(input, auth.user.id) };
  }

  @Put("assets/:slot")
  public async uploadAsset(
    @Req() req: FastifyRequest,
    @Param("slot") rawSlot: string,
    @Body() raw: unknown,
  ): Promise<{ data: AdminBrandingDto }> {
    const auth = await requireServerAdmin(this.authz, req, null, TARGET);
    const slot = BrandingAssetSlotSchema.parse(rawSlot);
    const input = UploadBrandingAssetInputSchema.parse(raw ?? {});
    return { data: await this.branding.uploadAsset(slot, input.dataBase64, auth.user.id) };
  }

  @Delete("assets/:slot")
  public async deleteAsset(
    @Req() req: FastifyRequest,
    @Param("slot") rawSlot: string,
  ): Promise<{ data: AdminBrandingDto }> {
    const auth = await requireServerAdmin(this.authz, req, null, TARGET);
    const slot = BrandingAssetSlotSchema.parse(rawSlot);
    return { data: await this.branding.deleteAsset(slot, auth.user.id) };
  }

  @Post("test-email")
  @HttpCode(HttpStatus.OK)
  public async sendTestEmail(
    @Req() req: FastifyRequest,
    @Body() raw: unknown,
  ): Promise<{ data: MailTestResult }> {
    const auth = await requireServerAdmin(this.authz, req, null, TARGET);
    const input = BrandingTestEmailInputSchema.parse(raw ?? {});
    return { data: await this.mailRelay.sendBrandedTest(input, auth.user.id) };
  }

  @Get("customers")
  public async customers(@Req() req: FastifyRequest) {
    await requireServerAdmin(this.authz, req, null, TARGET);
    return { data: await this.branding.customers() };
  }

  @Get("customers/:orgId")
  public async customer(@Req() req: FastifyRequest, @Param("orgId") orgId: string) {
    await requireServerAdmin(this.authz, req, orgId, TARGET);
    return { data: await this.branding.editor(orgId) };
  }

  @Patch("customers/:orgId")
  public async publish(@Req() req: FastifyRequest, @Param("orgId") orgId: string, @Body() raw: unknown) {
    const auth = await requireServerAdmin(this.authz, req, orgId, TARGET);
    return { data: await this.branding.publish(orgId, CustomerBrandingPatchSchema.parse(raw), auth.user.id, true) };
  }

  @Post("customers/:orgId/test-email")
  @HttpCode(HttpStatus.OK)
  public async customerTest(@Req() req: FastifyRequest, @Param("orgId") orgId: string, @Body() raw: unknown) {
    const auth = await requireServerAdmin(this.authz, req, orgId, TARGET);
    await this.branding.editor(orgId);
    return { data: await this.mailRelay.sendBrandedTest(BrandingTestEmailInputSchema.parse(raw), auth.user.id, orgId) };
  }
}
