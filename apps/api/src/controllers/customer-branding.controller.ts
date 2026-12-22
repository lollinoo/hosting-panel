import { Body, Controller, Get, Inject, Param, Patch, Req } from "@nestjs/common";
import { CustomerBrandingPatchSchema } from "@hosting-panel/contracts";
import type { FastifyRequest } from "fastify";
import { AuthzContextService } from "../auth/authz-context.service.js";
import { BrandingService } from "../branding/branding.service.js";
import { ownerDto } from "../branding/customer-branding.js";
import { ControlPlaneError } from "../common/control-plane.error.js";

@Controller("v1/organizations/:orgId/branding")
export class CustomerBrandingController {
  public constructor(
    @Inject(BrandingService) private readonly branding: BrandingService,
    @Inject(AuthzContextService) private readonly authz: AuthzContextService,
  ) {}

  @Get()
  public async get(@Req() req: FastifyRequest, @Param("orgId") orgId: string) {
    const auth = await this.authz.authenticateRequest(req);
    await this.authz.requireOrgPermission(auth, req, {
      organizationId: orgId, permission: "organization.read", targetType: "branding", refuseSupportVisit: true,
    });
    if (!auth.activeMembershipSummaries.some((m) => m.organization.id === orgId && m.organization.status !== "archived")) {
      throw new ControlPlaneError("NOT_FOUND", "Customer not found.");
    }
    return { data: await this.branding.get(orgId) };
  }

  private async owner(req: FastifyRequest, orgId: string) {
    const auth = await this.authz.authenticateRequest(req);
    await this.authz.requireOrgPermission(auth, req, {
      organizationId: orgId, permission: "organization.members.manage", targetType: "branding", refuseSupportVisit: true,
    });
    if (!auth.activeMembershipSummaries.some((m) => m.organization.id === orgId && m.roleNames.includes("customer_owner"))) {
      throw new ControlPlaneError("PERMISSION_DENIED", "Only the customer owner may edit delegated branding.");
    }
    return auth.user.id;
  }

  @Get("editor")
  public async editor(@Req() req: FastifyRequest, @Param("orgId") orgId: string) {
    await this.owner(req, orgId);
    return { data: ownerDto(await this.branding.editor(orgId)) };
  }

  @Patch("editor")
  public async save(@Req() req: FastifyRequest, @Param("orgId") orgId: string, @Body() raw: unknown) {
    const owner = await this.owner(req, orgId);
    return { data: ownerDto(await this.branding.publish(orgId, CustomerBrandingPatchSchema.parse(raw), owner, false)) };
  }
}
