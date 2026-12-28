import {
  CreateCustomerAccountInputSchema,
  PLATFORM_OPS_ORG_ID,
  RenameOrganizationInputSchema,
  UpdateAdminUserProfileInputSchema,
  UpdateUserProfileInputSchema,
} from "@hosting-panel/contracts";
import {
  and, eq, hostingAdminScopes, isNull, memberships, not, organizations, users,
  type DatabaseExecutor, type HostingPanelDatabase,
} from "@hosting-panel/database";
import type { FastifyRequest } from "fastify";
import type { AuthenticatedRequestContext, AuthzContextService } from "../auth/authz-context.service.js";
import { recordCorrection, requestDenied } from "../auth/change-request-records.js";
import { raiseDeferredBodyError } from "../common/deferred-body-error.js";
import { ControlPlaneError } from "../common/control-plane.error.js";

/** Removal keeps the user for audit but removes the customer's memberships. */
export async function hasCurrentCustomer(tx: DatabaseExecutor, userId: string): Promise<boolean> {
  const [customer] = await tx
    .select({ id: memberships.id })
    .from(memberships)
    .innerJoin(organizations, eq(organizations.id, memberships.organizationId))
    .where(and(eq(memberships.userId, userId), isNull(organizations.deletedAt), not(eq(organizations.id, PLATFORM_OPS_ORG_ID))))
    .limit(1);
  return !!customer;
}

/** Hosting operators without a customer identity keep their own account settings. */
export async function standaloneOperator(tx: DatabaseExecutor, userId: string) {
  const [scope] = await tx.select({ id: hostingAdminScopes.id }).from(hostingAdminScopes)
    .where(eq(hostingAdminScopes.userId, userId)).limit(1).for("share");
  return !!scope && !(await hasCurrentCustomer(tx, userId));
}

export async function requireSelfEditor(authz: AuthzContextService, req: FastifyRequest) {
  const auth = await authz.authenticateRequest(req);
  if (auth.principal.globalRoles?.includes("hosting_admin") &&
      auth.principal.memberships.every((m) => m.organizationId === PLATFORM_OPS_ORG_ID)) {
    raiseDeferredBodyError(req);
  } else {
    await authz.requirePlatformPermission(auth, req, "platform.users.manage", "user", auth.user.id);
  }
  return auth;
}

export async function updateUserProfile(
  db: HostingPanelDatabase,
  authz: AuthzContextService,
  auth: AuthenticatedRequestContext,
  req: FastifyRequest,
  raw: unknown,
  otherUserId?: string,
): Promise<boolean> {
  const self = otherUserId === undefined;
  const userId = otherUserId ?? auth.user.id;
  if (otherUserId === auth.user.id) throw new ControlPlaneError("PERMISSION_DENIED", "Use your own profile to edit your account.");
  const body = (self ? UpdateUserProfileInputSchema : UpdateAdminUserProfileInputSchema).parse(raw ?? {});
  return db.transaction(async (tx) => {
    // Serialize the comparison with other edits, without blocking the actor reference of another administrator's audit.
    const [user] = await tx.select({
      name: users.name, locale: users.locale, platformRole: users.platformRole, userStatus: users.userStatus,
    }).from(users).where(eq(users.id, userId)).for("no key update");
    if (!user) throw new ControlPlaneError("NOT_FOUND", "User not found.");
    if (self && user.userStatus !== "active") throw new ControlPlaneError("UNAUTHENTICATED", "User account is not active.");
    if (self && !user.platformRole && !(await standaloneOperator(tx, userId))) throw requestDenied();
    if (!self && user.platformRole === null) {
      if (!(await hasCurrentCustomer(tx, userId))) throw new ControlPlaneError("NOT_FOUND", "User not found.");
      CreateCustomerAccountInputSchema.shape.ownerName.parse(body.name);
    }

    const changedFields = [];
    if (body.name !== user.name) changedFields.push("name");
    if (body.locale !== undefined && body.locale !== user.locale) changedFields.push("locale");
    if (!changedFields.length) return false;
    await tx.update(users).set({ name: body.name, locale: body.locale, updatedAt: new Date() }).where(eq(users.id, userId));
    await authz.recordAudit(auth, req, {
      action: self ? "account.profile.update" : "admin.user.profile",
      targetType: "user", targetId: userId, details: { changedFields },
    }, tx);
    if (self || user.platformRole !== null || body.name === user.name) return false;
    await recordCorrection(tx, auth.user.id, "name", userId, user.name, body.name);
    return true;
  });
}

export async function renameOrganization(
  db: HostingPanelDatabase,
  authz: AuthzContextService,
  auth: AuthenticatedRequestContext,
  req: FastifyRequest,
  orgId: string,
  raw: unknown,
): Promise<boolean> {
  if (orgId === PLATFORM_OPS_ORG_ID) throw new ControlPlaneError("NOT_FOUND", "Customer not found.");
  if (!auth.principal.globalRoles?.includes("infrastructure_admin")) throw requestDenied();
  const { name } = RenameOrganizationInputSchema.parse(raw ?? {});
  return db.transaction(async (tx) => {
    const [org] = await tx.select({ name: organizations.name, status: organizations.status })
      .from(organizations).where(and(eq(organizations.id, orgId), isNull(organizations.deletedAt))).for("no key update");
    if (!org) throw new ControlPlaneError("NOT_FOUND", "Customer not found.");
    if (org.status !== "active") throw new ControlPlaneError("ORGANIZATION_SUSPENDED", "Only active organizations can be renamed.");
    if (name === org.name) return false;
    await tx.update(organizations).set({ name, updatedAt: new Date() }).where(eq(organizations.id, orgId));
    await authz.recordAudit(auth, req, {
      organizationId: orgId, action: "organization.rename",
      targetType: "organization", targetId: orgId, details: { changedFields: ["name"] },
    }, tx);
    await recordCorrection(tx, auth.user.id, "organization", orgId, org.name, name);
    return true;
  });
}
