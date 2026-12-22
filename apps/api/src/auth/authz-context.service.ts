import { Inject, Injectable } from "@nestjs/common";
import {
  evaluatePolicy,
  type AuthorizationDecision,
  type AuthorizationResourceTarget,
  type MembershipRoleBinding,
  type PrincipalContext,
  type ResourceGrantRecord,
  type SupportAccessGrantRecord,
  type TenantMembershipContext,
} from "@hosting-panel/authz";
import {
  type PermissionKey,
  type PresetRoleName,
} from "@hosting-panel/contracts";
import {
  and,
  appendAuditEvent,
  authRateLimits,
  eq,
  hostingAdminScopes,
  inArray,
  isNotNull,
  membershipRoles,
  memberships,
  organizations,
  recordAuthRateLimitHit,
  resourceGrants,
  rolePermissions,
  setImpersonationAudit,
  roles,
  sql,
  supportAccessGrants,
  users,
  type DatabaseClient,
  type DatabaseExecutor,
} from "@hosting-panel/database";
import type { FastifyRequest } from "fastify";
import {
  ControlPlaneError,
  extractClientIp,
  extractRawHeader,
  resolveRequestId,
} from "../common/control-plane.error.js";
import { raiseDeferredBodyError } from "../common/deferred-body-error.js";
import { DATABASE_CLIENT_TOKEN } from "../tokens.js";
import { readImpersonation } from "./impersonation.service.js";
import { brandingDomainOrganization } from "../branding/branding-domains.js";
import { panelHostOrganization } from "./panel-host.js";
import { OidcService, type PanelDomain, type VerifiedJwtClaims } from "./oidc.service.js";

export interface UserRow {
  readonly id: string;
  readonly email: string;
  readonly name: string;
  readonly userStatus: string;
}

export interface OrganizationRow {
  readonly id: string;
  readonly name: string;
  readonly slug: string;
  readonly status: "active" | "suspended" | "archived";
}

export interface AuthenticatedMembershipSummary {
  readonly membershipId: string;
  readonly organization: OrganizationRow;
  readonly roleNames: readonly string[];
}

export interface AuthenticatedRequestContext {
  readonly user: UserRow;
  readonly claims: VerifiedJwtClaims;
  readonly impersonation?: { operatorUserId: string; id: string };
  readonly principal: PrincipalContext;
  readonly activeMembershipSummaries: readonly AuthenticatedMembershipSummary[];
}

export interface AuthenticateOptions {
  /** Only GET /v1/me, POST /v1/me/password and POST /v1/auth/revoke pass this (#8). */
  readonly allowPasswordChangePending?: boolean;
}

// Rows of refused requests per actor and minute: above the ~55 of one sweep of every admin route.
const DENIED_ROWS_PER_MINUTE = 120;
const DENIED_ACTORS_MAX = 10_000;
const DENIED_RATE_LIMIT_PREFIX = "authz:denied:";

@Injectable()
export class AuthzContextService {
  // Fallback window map if DB rate-limit store is unavailable; `.clear()` also clears persisted denied buckets for tests.
  private readonly deniedWindows: Map<string, { start: number; count: number }>;
  #lastMono: number | null = null;
  #lastWall: number | null = null;
  #pendingDbClear: Promise<void> | null = null;

  public constructor(
    @Inject(DATABASE_CLIENT_TOKEN) private readonly dbClient: DatabaseClient,
    @Inject(OidcService) private readonly oidcService: OidcService,
  ) {
    const clearDb = (): void => {
      this.#lastMono = null;
      this.#lastWall = null;
      const promise = this.#clearDbDeniedBuckets().finally(() => {
        if (this.#pendingDbClear === promise) {
          this.#pendingDbClear = null;
        }
      });
      this.#pendingDbClear = promise;
    };
    const windows = new Map<string, { start: number; count: number }>();
    const baseClear = windows.clear.bind(windows);
    windows.clear = (): void => {
      baseClear();
      clearDb();
    };
    this.deniedWindows = windows;
  }

  public async authenticateRequest(
    req: FastifyRequest,
    options: AuthenticateOptions = {},
  ): Promise<AuthenticatedRequestContext> {
    const authHeader = extractRawHeader(
      req.headers as Record<string, string | string[] | undefined>,
      "authorization",
    );
    const claims = await this.oidcService.verifyAuthorizationHeader(authHeader);

    const domain = claims.rawPayload.panelDomain as PanelDomain | undefined;
    const host = req.headers["x-hp-panel-host"];
    if (domain) {
      if ((host !== undefined && host !== domain.hostname) ||
          await brandingDomainOrganization(this.dbClient.db, domain.hostname) !== domain.organizationId) {
        throw new ControlPlaneError("UNAUTHENTICATED", "Panel address no longer available.");
      }
      const route = req.routeOptions.url;
      if (route?.startsWith("/v1/organizations/:orgId")) {
        if ((req.params as { orgId: string }).orgId !== domain.organizationId) {
          throw new ControlPlaneError("NOT_FOUND", "Organization not found.");
        }
      } else if (route !== "/v1/me" && !route?.startsWith("/v1/me/") && route !== "/v1/auth/revoke") {
        throw new ControlPlaneError("PERMISSION_DENIED", "Unavailable on this panel address.");
      }
    } else if (host !== undefined && await panelHostOrganization(this.dbClient.db, host)) {
      throw new ControlPlaneError("UNAUTHENTICATED", "Session for another panel address.");
    }

    const visit = claims.rawPayload.impersonationId !== undefined
      ? await readImpersonation(this.dbClient.db, claims)
      : undefined;
    if (visit) {
      setImpersonationAudit({
        operatorUserId: visit.operatorId, impersonatedUserId: visit.userId,
        impersonationId: visit.id, organizationId: visit.organizationId,
      });
      // Only the customer console, its organization and ending this grant are reachable.
      const route = req.routeOptions.url;
      if (route?.startsWith("/v1/organizations/:orgId") && !route.startsWith("/v1/organizations/:orgId/notifications") && route !== "/v1/organizations/:orgId/branding/editor") {
        if ((req.params as { orgId: string }).orgId !== visit.organizationId) {
          throw new ControlPlaneError("NOT_FOUND", "Organization not found.");
        }
      } else if (route !== "/v1/me" && route !== "/v1/me/organizations" && route !== "/v1/auth/revoke") {
        throw new ControlPlaneError("PERMISSION_DENIED", "Unavailable during impersonation.");
      }
    }

    const [userById] = await this.dbClient.db
      .select()
      .from(users)
      .where(eq(users.id, claims.subject))
      .limit(1);

    let user = userById;
    if (!user && !domain && !visit && claims.email) {
      const [userByEmail] = await this.dbClient.db
        .select()
        .from(users)
        .where(eq(users.email, claims.email))
        .limit(1);
      user = userByEmail;
    }

    if (!user) {
      throw new ControlPlaneError(
        "UNAUTHENTICATED",
        "Authenticated principal does not correspond to a registered user.",
      );
    }

    if (user.userStatus !== "active") {
      throw new ControlPlaneError("UNAUTHENTICATED", "User account is not active.");
    }

    // #8: a temporary password opens only the three exempt routes; no audit row, it is not a permission decision.
    if (user.mustChangePassword && !visit && !options.allowPasswordChangePending && !isBreakGlass(claims)) {
      throw new ControlPlaneError("PASSWORD_CHANGE_REQUIRED", "Change the temporary password first.");
    }

    const loaded = await this.loadPrincipalContextForUser(user, visit?.membershipId, domain?.organizationId);
    if (domain && (user.platformRole || loaded.activeMembershipSummaries[0]?.organization.status !== "active")) {
      throw new ControlPlaneError("UNAUTHENTICATED", "Panel membership no longer available.");
    }
    if (visit && (user.platformRole || loaded.principal.globalRoles?.length || loaded.activeMembershipSummaries[0]?.organization.id !== visit.organizationId)) {
      throw new ControlPlaneError("UNAUTHENTICATED", "Impersonation is no longer available.");
    }
    return {
      user: {
        id: user.id,
        email: user.email,
        name: user.name,
        userStatus: user.userStatus,
      },
      claims,
      ...(visit ? { impersonation: { operatorUserId: visit.operatorId, id: visit.id } } : {}),
      principal: loaded.principal,
      activeMembershipSummaries: loaded.activeMembershipSummaries,
    };
  }

  public async loadPrincipalContextForUser(user: {
    readonly id: string;
    readonly email: string;
    readonly name: string;
    readonly userStatus: string;
    readonly platformRole: "infrastructure_admin" | null;
  }, membershipId?: string, panelOrgId?: string): Promise<{
    readonly principal: PrincipalContext;
    readonly activeMembershipSummaries: readonly AuthenticatedMembershipSummary[];
  }> {
    const db = this.dbClient.db;

    // Load global roles and hosting admin scopes
    const globalRoles: PresetRoleName[] = [];
    if (user.platformRole === "infrastructure_admin") {
      globalRoles.push("infrastructure_admin");
    }

    const adminScopes = panelOrgId ? [] : await db
      .select()
      .from(hostingAdminScopes)
      .where(eq(hostingAdminScopes.userId, user.id));

    const hostingAdminOrgIds: string[] = [];
    if (adminScopes.length > 0) {
      globalRoles.push("hosting_admin");
      for (const scope of adminScopes) {
        if (scope.organizationId) {
          hostingAdminOrgIds.push(scope.organizationId);
        }
      }
    }

    // Load memberships
    const userMemberships = await db
      .select({
        membership: memberships,
        organization: organizations,
      })
      .from(memberships)
      .innerJoin(organizations, eq(memberships.organizationId, organizations.id))
      .where(and(eq(memberships.userId, user.id), membershipId ? eq(memberships.id, membershipId) : undefined,
        panelOrgId ? eq(memberships.organizationId, panelOrgId) : undefined));

    const membershipIds = userMemberships.map((row) => row.membership.id);

    const assignedRolesRows =
      membershipIds.length > 0
        ? await db
            .select({
              membershipRole: membershipRoles,
              role: roles,
            })
            .from(membershipRoles)
            .innerJoin(roles, eq(membershipRoles.roleId, roles.id))
            .where(inArray(membershipRoles.membershipId, membershipIds))
        : [];

    const roleIds = [...new Set(assignedRolesRows.map((row) => row.role.id))];
    const rolePermRows =
      roleIds.length > 0
        ? await db
            .select()
            .from(rolePermissions)
            .where(inArray(rolePermissions.roleId, roleIds))
        : [];

    const permsByRoleId = new Map<
      string,
      Array<{ readonly permission: PermissionKey; readonly effect: "allow" | "deny" }>
    >();
    for (const rp of rolePermRows) {
      const list = permsByRoleId.get(rp.roleId) ?? [];
      list.push({ permission: rp.permissionKey, effect: "allow" });
      permsByRoleId.set(rp.roleId, list);
    }

    // Load resource grants
    const userGrants = await db
      .select()
      .from(resourceGrants)
      .where(eq(resourceGrants.principalUserId, user.id));

    const grantsByOrg = new Map<string, ResourceGrantRecord[]>();
    for (const g of userGrants) {
      const list = grantsByOrg.get(g.organizationId) ?? [];
      list.push({
        id: g.id,
        organizationId: g.organizationId,
        principalUserId: g.principalUserId,
        resourceId: g.resourceId,
        permission: g.permission,
        effect: g.effect,
        expiresAt: g.expiresAt ? g.expiresAt.toISOString() : null,
      });
      grantsByOrg.set(g.organizationId, list);
    }

    // Load support access grants
    const supportGrantRows = membershipId || panelOrgId ? [] : await db
      .select()
      .from(supportAccessGrants)
      .where(eq(supportAccessGrants.operatorUserId, user.id));

    const supportGrantRecords: SupportAccessGrantRecord[] = supportGrantRows.map((sg) => ({
      id: sg.id,
      organizationId: sg.organizationId,
      operatorUserId: sg.operatorUserId,
      approvedByUserId: sg.approvedByUserId,
      permissions: sg.permissions,
      expiresAt: sg.expiresAt.toISOString(),
    }));

    const tenantMemberships: TenantMembershipContext[] = [];
    const activeMembershipSummaries: AuthenticatedMembershipSummary[] = [];

    for (const item of userMemberships) {
      const matchingAssigned = assignedRolesRows.filter(
        (ar) => ar.membershipRole.membershipId === item.membership.id,
      );

      const bindings: MembershipRoleBinding[] = matchingAssigned.map((ar) => ({
        roleName: ar.role.name,
        permissions: permsByRoleId.get(ar.role.id) ?? [],
        scopeType: ar.membershipRole.scopeType as "organization" | "resource",
        scopeResourceId: ar.membershipRole.scopeResourceId,
      }));

      tenantMemberships.push({
        membershipId: item.membership.id,
        organizationId: item.organization.id,
        organizationStatus: item.organization.status,
        membershipStatus: item.membership.status as "active" | "invited" | "suspended" | "revoked",
        roleBindings: bindings,
        resourceGrants: grantsByOrg.get(item.organization.id) ?? [],
      });

      if (item.membership.status === "active") {
        const distinctRoleNames = [
          ...new Set(matchingAssigned.map((ar) => ar.role.name)),
        ];
        activeMembershipSummaries.push({
          membershipId: item.membership.id,
          organization: {
            id: item.organization.id,
            name: item.organization.name,
            slug: item.organization.slug,
            status: item.organization.status,
          },
          roleNames: distinctRoleNames,
        });
      }
    }

    activeMembershipSummaries.sort((a, b) =>
      a.organization.slug.localeCompare(b.organization.slug),
    );

    const principal: PrincipalContext = {
      userId: user.id,
      email: user.email,
      userStatus: user.userStatus === "active" ? "active" : "suspended",
      globalRoles: [...new Set(globalRoles)],
      hostingAdminOrgIds,
      memberships: tenantMemberships,
      supportGrants: supportGrantRecords,
    };

    return {
      principal,
      activeMembershipSummaries,
    };
  }

  public async requirePlatformPermission(
    auth: AuthenticatedRequestContext,
    req: FastifyRequest,
    permission: PermissionKey,
    targetType: string = "platform",
    targetId: string | null = null,
  ): Promise<void> {
    const decision = evaluatePolicy({
      principal: auth.principal,
      permission,
      now: new Date(),
    });

    if (!decision.allowed) {
      await this.recordDeniedAudit(auth, req, {
        organizationId: null,
        action: permission,
        targetType,
        targetId,
        reason: decision.reason,
      });
      throw new ControlPlaneError(
        decision.errorCode ?? "PERMISSION_DENIED",
        `Platform permission '${permission}' denied.`,
      );
    }
    raiseDeferredBodyError(req);
  }

  public async requireOrgPermission(
    auth: AuthenticatedRequestContext,
    req: FastifyRequest,
    input: {
      readonly organizationId: string;
      readonly permission: PermissionKey;
      readonly targetType: string;
      readonly targetId?: string | null;
      readonly resource?: AuthorizationResourceTarget;
      /** The route is no visit's even when a visit carries the key: a visit is refused as one without the key. */
      readonly refuseSupportVisit?: boolean;
    },
  ): Promise<AuthorizationDecision> {
    const evaluated = evaluatePolicy({
      principal: auth.principal,
      permission: input.permission,
      organizationId: input.organizationId,
      resource: input.resource,
      now: new Date(),
    });
    const decision: AuthorizationDecision =
      input.refuseSupportVisit && evaluated.viaSupportGrant
        ? { allowed: false, httpStatus: 403, errorCode: "PERMISSION_DENIED", reason: "SUPPORT_ACCESS_PERMISSION_DENIED" }
        : evaluated;

    if (!decision.allowed) {
      if (decision.httpStatus === 403) {
        await this.recordDeniedAudit(auth, req, {
          organizationId: input.organizationId,
          action: input.permission,
          targetType: input.targetType,
          targetId: input.targetId ?? input.resource?.id ?? null,
          reason: decision.reason,
        });

        throw new ControlPlaneError(
          decision.errorCode ?? "PERMISSION_DENIED",
          decision.reason === "ORGANIZATION_SUSPENDED"
            ? "Mutating operations are disabled while the organization is commercially suspended."
            : `Permission '${input.permission}' was denied by policy.`,
        );
      }

      // 404 anti-BOLA
      throw new ControlPlaneError(
        "NOT_FOUND",
        "Requested organization or resource was not found.",
      );
    }

    // Allowed without a membership of the customer (a server administrator, a support visit): a customer that was removed
    // is not found, whoever asks. A member of a live customer holds a membership, and the removal deleted every one.
    if (!auth.principal.memberships.some((m) => m.organizationId === input.organizationId)) {
      const [removed] = await this.dbClient.db
        .select({ id: organizations.id })
        .from(organizations)
        .where(and(eq(organizations.id, input.organizationId), isNotNull(organizations.deletedAt)))
        .limit(1);
      if (removed) throw new ControlPlaneError("NOT_FOUND", "Requested organization or resource was not found.");
    }

    raiseDeferredBodyError(req);
    return decision;
  }

  /**
   * The decision requireOrgPermission takes, with no audit row and no error: what a page may offer this caller.
   * With `resource` a grant or a denial given on that resource counts, as it does on its own routes.
   */
  public allowsOrgPermission(
    auth: AuthenticatedRequestContext,
    organizationId: string,
    permission: PermissionKey,
    resource?: AuthorizationResourceTarget,
  ): boolean {
    return evaluatePolicy({ principal: auth.principal, permission, organizationId, resource, now: new Date() }).allowed;
  }

  public async recordDeniedAudit(
    auth: AuthenticatedRequestContext,
    req: FastifyRequest,
    input: {
      readonly organizationId: string | null;
      readonly action: string;
      readonly targetType: string;
      readonly targetId: string | null;
      readonly reason: string;
      readonly details?: Record<string, unknown>;
    },
  ): Promise<void> {
    if (!(await this.isDeniedRowAllowed(auth.impersonation?.operatorUserId ?? auth.user.id))) return;
    await appendAuditEvent(this.dbClient.db, {
      actorId: auth.user.id,
      actorType: "user",
      organizationId: input.organizationId,
      action: input.action,
      targetType: input.targetType,
      // R202 5: a raw path value may hold U+0000, which the database refuses; the denied row must still be written.
      targetId: input.targetId?.replaceAll("\u0000", "\uFFFD") ?? null,
      ipAddress: extractClientIp(req),
      userAgent: extractRawHeader(
        req.headers as Record<string, string | string[] | undefined>,
        "user-agent",
      ),
      details: {
        outcome: "denied",
        reason: input.reason,
        requestId: resolveRequestId(req),
        ...(input.details ?? {}),
      },
    });
  }

  async #clearDbDeniedBuckets(): Promise<void> {
    try {
      await this.dbClient.db
        .delete(authRateLimits)
        .where(sql`${authRateLimits.bucketKey} LIKE ${`${DENIED_RATE_LIMIT_PREFIX}%`}`);
    } catch {
      // Ignore if DB is closed or unavailable during test teardown/fallback
    }
  }

  #monotonicWallTimeMs(): number {
    const wall = Date.now();
    const mono = performance.now();
    if (this.#lastMono === null || this.#lastWall === null || mono < this.#lastMono) {
      this.#lastMono = mono;
      this.#lastWall = wall;
      return wall;
    }
    const deltaMono = mono - this.#lastMono;
    const nextWall = Math.max(wall, this.#lastWall + deltaMono);
    this.#lastMono = mono;
    this.#lastWall = nextWall;
    return nextWall;
  }

  public async isDeniedRowAllowed(actorId: string): Promise<boolean> {
    if (this.#pendingDbClear !== null) {
      await this.#pendingDbClear;
    }
    try {
      const result = await recordAuthRateLimitHit(this.dbClient.db, {
        bucketKey: `${DENIED_RATE_LIMIT_PREFIX}${actorId}`,
        windowMs: 60_000,
        maxHits: DENIED_ROWS_PER_MINUTE,
        now: new Date(this.#monotonicWallTimeMs()),
      });
      // R207 a.6: the first row the cap drops in a window leaves one trace, nothing of the request.
      if (result.hitCount === DENIED_ROWS_PER_MINUTE + 1) {
        console.warn(JSON.stringify({ event: "audit_denied_rows_capped", actorId }));
      }
      return result.allowed;
    } catch {
      return this.#deniedRowAllowed(actorId);
    }
  }

  /**
   * Counts a denied row for the actor; false once 120 were written in its current minute. The minute is measured with
   * a clock that never goes back (`performance.now()`): a wall clock that ran ahead and was set right would keep it open.
   */
  #deniedRowAllowed(actorId: string): boolean {
    const now = performance.now();
    let window = this.deniedWindows.get(actorId);
    if (!window || now - window.start >= 60_000) {
      this.deniedWindows.delete(actorId);
      // The map is bounded: the oldest window goes first.
      if (this.deniedWindows.size >= DENIED_ACTORS_MAX) this.deniedWindows.delete(this.deniedWindows.keys().next().value!);
      window = { start: now, count: 0 };
      this.deniedWindows.set(actorId, window);
    }
    window.count += 1;
    // R207 a.6: the first row the cap drops in a window leaves one trace, nothing of the request.
    if (window.count === DENIED_ROWS_PER_MINUTE + 1) console.warn(JSON.stringify({ event: "audit_denied_rows_capped", actorId }));
    return window.count <= DENIED_ROWS_PER_MINUTE;
  }

  public async recordAudit(
    auth: AuthenticatedRequestContext | null,
    req: FastifyRequest,
    input: {
      readonly organizationId?: string | null;
      readonly action: string;
      readonly targetType: string;
      readonly targetId?: string | null;
      readonly details?: Record<string, unknown>;
    },
    db: DatabaseExecutor = this.dbClient.db,
  ): Promise<void> {
    await appendAuditEvent(db, {
      actorId: auth?.user.id ?? null,
      actorType: "user",
      organizationId: input.organizationId ?? null,
      action: input.action,
      targetType: input.targetType,
      targetId: input.targetId ?? null,
      ipAddress: extractClientIp(req),
      userAgent: extractRawHeader(
        req.headers as Record<string, string | string[] | undefined>,
        "user-agent",
      ),
      details: {
        outcome: "succeeded",
        requestId: resolveRequestId(req),
        ...(input.details ?? {}),
      },
    });
  }
}

/** Only a shell on the server mints a break-glass token, for 5 minutes, and recovery must not depend on the flag. */
function isBreakGlass(claims: VerifiedJwtClaims): boolean {
  const amr = claims.rawPayload.amr;
  return Array.isArray(amr) && amr.includes("breakglass");
}
