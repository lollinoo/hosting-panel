import { Controller, Get, Inject, Param, Query, Req, Res } from "@nestjs/common";
import { BrandingAssetSlotSchema, type BrandingDto } from "@hosting-panel/contracts";
import type { FastifyReply, FastifyRequest } from "fastify";
import { BrandingService } from "../branding/branding.service.js";

/**
 * Open on purpose, and it never reads the session: the sign-in pages and root layout show the panel's public
 * branding (name, accent, logos, favicon, sign-in copy and public links) before anyone has signed in.
 * Never exposes email template internals or Reply-To settings.
 */
@Controller("v1/branding")
export class BrandingController {
  public constructor(@Inject(BrandingService) private readonly branding: BrandingService) {}

  @Get()
  public async get(@Req() req: FastifyRequest): Promise<{ data: BrandingDto }> {
    return { data: await this.branding.get(await this.branding.resolveHost(req.headers["x-hp-panel-host"])) };
  }

  @Get("assets/:slot")
  public async getAsset(
    @Param("slot") rawSlot: string,
    @Query("org") orgId: string | undefined,
    @Query("v") version: string | undefined,
    @Req() req: FastifyRequest,
    @Res() reply: FastifyReply,
  ): Promise<void> {
    const parsedSlot = BrandingAssetSlotSchema.safeParse(rawSlot);
    if (!parsedSlot.success) {
      await reply.code(404).header("content-type", "application/json").send({
        error: { code: "NOT_FOUND", message: "Branding asset not found", details: [] },
      });
      return;
    }

    const scope = await this.branding.resolveHost(req.headers["x-hp-panel-host"]);
    const mismatch = orgId !== undefined && (!orgId || (scope && scope !== orgId));
    const asset = mismatch ? null : await this.branding.getAsset(parsedSlot.data, orgId, version);
    if (!asset || (version && version !== asset.sha256.slice(0, 16) && version !== asset.sha256)) {
      await reply.code(404).header("content-type", "application/json").send({
        error: { code: "NOT_FOUND", message: "Branding asset not found", details: [] },
      });
      return;
    }

    const etag = `"${asset.sha256}"`;
    const cacheControl =
      version && version.length > 0 ? "public, max-age=31536000, immutable" : "public, max-age=300, must-revalidate";
    const ifNoneMatch = req.headers["if-none-match"];
    if (typeof ifNoneMatch === "string" && ifNoneMatch.split(",").map((s) => s.trim()).includes(etag)) {
      await reply
        .code(304)
        .header("etag", etag)
        .header("cache-control", cacheControl)
        .header("x-content-type-options", "nosniff")
        .header("content-security-policy", "default-src 'none'; sandbox")
        .send();
      return;
    }

    const bytes = Buffer.from(asset.dataBase64, "base64");
    await reply
      .code(200)
      .header("content-type", asset.mimeType)
      .header("content-length", String(bytes.byteLength))
      .header("etag", etag)
      .header("cache-control", cacheControl)
      .header("x-content-type-options", "nosniff")
      .header("content-security-policy", "default-src 'none'; sandbox")
      .send(bytes);
  }
}
