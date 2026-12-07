import { Controller, Get, Inject } from "@nestjs/common";
import type { BrandingDto } from "@hosting-panel/contracts";
import { BrandingService } from "../branding/branding.service.js";

/**
 * Open on purpose, and it never reads the session: the sign-in pages show the panel's name and accent before
 * anyone has signed in. It answers these two choices and nothing else.
 */
@Controller("v1/branding")
export class BrandingController {
  public constructor(@Inject(BrandingService) private readonly branding: BrandingService) {}

  @Get()
  public async get(): Promise<{ data: BrandingDto }> {
    return { data: await this.branding.get() };
  }
}
