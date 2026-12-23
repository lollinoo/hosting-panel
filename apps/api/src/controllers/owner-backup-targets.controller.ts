import { Controller, Delete, Get, Inject, Param, Req } from "@nestjs/common";
import type { FastifyRequest } from "fastify";
import { CONTROL_PLANE_CONFIG_TOKEN, type ControlPlaneRuntimeConfig } from "../tokens.js";
import { AuthzContextService } from "../auth/authz-context.service.js";
import { isBackupOwner } from "../backups/backup-owner.js";
import { BackupPoliciesService } from "../backups/backup-policies.service.js";
import { ControlPlaneError } from "../common/control-plane.error.js";

@Controller("v1/organizations/:orgId/backup-targets")
export class OwnerBackupTargetsController {
  public constructor(
    @Inject(AuthzContextService) private readonly authz: AuthzContextService,
    @Inject(CONTROL_PLANE_CONFIG_TOKEN) private readonly config: ControlPlaneRuntimeConfig,
    @Inject(BackupPoliciesService) private readonly policies: BackupPoliciesService,
  ) {}

  async #owner(req: FastifyRequest, orgId: string) {
    const auth = await this.authz.authenticateRequest(req);
    await this.authz.requireOrgPermission(auth, req, {
      organizationId: orgId, permission: "organization.members.manage", targetType: "backup_targets", refuseSupportVisit: true,
    });
    if (!isBackupOwner(auth, orgId)) throw new ControlPlaneError("PERMISSION_DENIED", "Private backup connections");
    return auth.user.id;
  }

  @Get()
  public async list(@Req() req: FastifyRequest, @Param("orgId") orgId: string) {
    await this.#owner(req, orgId);
    return { data: await this.policies.connections(orgId) };
  }

  @Delete(":targetId")
  public async disconnect(@Req() req: FastifyRequest, @Param("orgId") orgId: string, @Param("targetId") id: string) {
    const actorId = await this.#owner(req, orgId);
    return { data: await this.policies.disconnect(orgId, id, actorId, this.config.secretsMasterKey) };
  }
}
