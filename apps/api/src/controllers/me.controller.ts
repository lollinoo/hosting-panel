import { Controller, Get, Inject, Optional, Query, Req } from "@nestjs/common";
import {
  APP_FEATURES_OFF,
  createPlatformCapabilities,
  type MeDto,
  type OrganizationSummaryDto,
  type PresetRoleName,
  type ReadMeta,
} from "@hosting-panel/contracts";
import { eq, users, type DatabaseClient } from "@hosting-panel/database";
import type { DockerExecutorPort } from "@hosting-panel/executor-contracts";
import type { HostAgentPort } from "@hosting-panel/host-agent-contracts";
import type { FastifyRequest } from "fastify";
import { APP_FEATURE_GATE_TOKEN, type AppFeatureGate } from "../app-stacks/app-feature-gate.js";
import { AuthzContextService } from "../auth/authz-context.service.js";
import { currentSupportAccess } from "../auth/support-access.service.js";
import {
  paginateItems,
  parsePaginationQuery,
  resolveRequestId,
} from "../common/control-plane.error.js";
import {
  CONTROL_PLANE_CONFIG_TOKEN,
  DATABASE_CLIENT_TOKEN,
  DOCKER_EXECUTOR_TOKEN,
  HOST_AGENT_TOKEN,
  type ControlPlaneRuntimeConfig,
} from "../tokens.js";

@Controller("v1/me")
export class MeController {
  public constructor(
    @Inject(AuthzContextService) private readonly authzService: AuthzContextService,
    @Inject(CONTROL_PLANE_CONFIG_TOKEN) private readonly config: ControlPlaneRuntimeConfig,
    @Inject(DOCKER_EXECUTOR_TOKEN) private readonly dockerExecutor: DockerExecutorPort,
    @Inject(HOST_AGENT_TOKEN) private readonly hostAgent: HostAgentPort,
    @Inject(DATABASE_CLIENT_TOKEN) private readonly dbClient: DatabaseClient,
    @Optional() @Inject(APP_FEATURE_GATE_TOKEN) private readonly appFeatures: AppFeatureGate = APP_FEATURES_OFF,
  ) {}

  @Get()
  public async getMe(@Req() req: FastifyRequest): Promise<{ data: MeDto }> {
    const auth = await this.authzService.authenticateRequest(req, { allowPasswordChangePending: true });

    const [row] = await this.dbClient.db.select().from(users).where(eq(users.id, auth.user.id)).limit(1);
    // A site-scoped owner cannot rename the organization. Binding order must not hide an organization owner.
    const owned = new Set(auth.principal.memberships
      .filter((m) => m.roleBindings.some((r) => r.roleName === "customer_owner" && r.scopeType === "organization"))
      .map((m) => m.membershipId));
    const memberships = auth.activeMembershipSummaries.map((m) => ({
      id: m.membershipId,
      organizationId: m.organization.id,
      organizationName: m.organization.name,
      organizationSlug: m.organization.slug,
      role: (owned.has(m.membershipId) ? "customer_owner" : m.roleNames.find((role) => role !== "customer_owner") ?? "customer_collaborator") as PresetRoleName,
      organizationStatus: m.organization.status,
    }));
    const isServerAdmin = row?.platformRole === "infrastructure_admin";
    const supportAccess = isServerAdmin ? await currentSupportAccess(this.dbClient.db, auth.principal) : undefined;

    return {
      data: {
        user: {
          id: auth.user.id,
          email: auth.user.email,
          name: auth.user.name,
          locale: row?.locale ?? "it",
          totpEnabled: row?.totpEnabledAt != null,
          mustChangePassword: !auth.impersonation && (row?.mustChangePassword ?? false),
          isServerAdmin,
        },
        globalRoles: (auth.principal.globalRoles ?? []) as PresetRoleName[],
        hostingAdminOrgIds: (auth.principal.hostingAdminOrgIds ?? []) as string[],
        memberships,
        platformCapabilities: createPlatformCapabilities({
          runtimeBackend: this.config.runtimeBackend,
          dockerExecutorRuntimeAvailable: this.dockerExecutor.isRuntimeAvailable,
          hostAgentRuntimeAvailable: this.hostAgent.isRuntimeAvailable,
          appFeatures: this.appFeatures,
        }),
        ...(supportAccess ? { supportAccess } : {}),
      },
    };
  }

  @Get("organizations")
  public async getMyOrganizations(
    @Req() req: FastifyRequest,
    @Query() rawQuery?: Record<string, unknown>,
  ): Promise<{
    data: OrganizationSummaryDto[];
    meta: ReadMeta;
    page: { nextCursor: string | null; hasMore: boolean };
  }> {
    const auth = await this.authzService.authenticateRequest(req);
    const pagination = parsePaginationQuery(rawQuery);

    const orgsMap = new Map<string, OrganizationSummaryDto>();
    for (const m of auth.activeMembershipSummaries) {
      if (!orgsMap.has(m.organization.id)) {
        orgsMap.set(m.organization.id, {
          id: m.organization.id,
          name: m.organization.name,
          slug: m.organization.slug,
          status: m.organization.status,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        });
      }
    }

    const orgList = Array.from(orgsMap.values()).sort((a, b) =>
      a.slug.localeCompare(b.slug),
    );

    const paginated = paginateItems(orgList, pagination);

    return {
      data: paginated.data,
      meta: {
        total: orgList.length,
        cursor: pagination.cursor ?? null,
        requestId: resolveRequestId(req),
        timestamp: new Date().toISOString(),
      },
      page: paginated.page,
    };
  }
}
