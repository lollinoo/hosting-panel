import {
  CreateCustomerAccountInputSchema,
  PLATFORM_OPS_ORG_ID,
  RenameOrganizationInputSchema,
  UpdateAdminUserProfileInputSchema,
  UpdateUserProfileInputSchema,
} from "@hosting-panel/contracts";
import {
  and, eq, isNull, membershipRoles, memberships, not, organizations, users,
  type DatabaseExecutor, type HostingPanelDatabase,
} from "@hosting-panel/database";
import type { FastifyRequest } from "fastify";
import type { AuthenticatedRequestContext, AuthzContextService } from "../auth/authz-context.service.js";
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

export async function updateUserProfile(
  db: HostingPanelDatabase,
  authz: AuthzContextService,
  auth: AuthenticatedRequestContext,
  req: FastifyRequest,
  raw: unknown,
  otherUserId?: string,
): Promise<void> {
  const self = otherUserId === undefined;
  const userId = otherUserId ?? auth.user.id;
  if (otherUserId === auth.user.id) throw new ControlPlaneError("PERMISSION_DENIED", "Use your own profile to edit your account.");
  const body = (self ? UpdateUserProfileInputSchema : UpdateAdminUserProfileInputSchema).parse(raw ?? {});
  await db.transaction(async (tx) => {
    // Serialize the comparison with other edits, without blocking the actor reference of another administrator's audit.
    const [user] = await tx.select({
      name: users.name, locale: users.locale, platformRole: users.platformRole, userStatus: users.userStatus,
    }).from(users).where(eq(users.id, userId)).for("no key update");
    if (!user) throw new ControlPlaneError("NOT_FOUND", "User not found.");
    if (self && user.userStatus !== "active") throw new ControlPlaneError("UNAUTHENTICATED", "User account is not active.");
    if (user.platformRole === null && !(self && auth.principal.globalRoles?.includes("hosting_admin"))) {
      if (!(await hasCurrentCustomer(tx, userId))) throw new ControlPlaneError("NOT_FOUND", "User not found.");
      CreateCustomerAccountInputSchema.shape.ownerName.parse(body.name);
    }

    const changedFields = [];
    if (body.name !== user.name) changedFields.push("name");
    if (body.locale !== undefined && body.locale !== user.locale) changedFields.push("locale");
    if (!changedFields.length) return;
    await tx.update(users).set({ name: body.name, locale: body.locale, updatedAt: new Date() }).where(eq(users.id, userId));
    await authz.recordAudit(auth, req, {
      action: self ? "account.profile.update" : "admin.user.profile",
      targetType: "user", targetId: userId, details: { changedFields },
    }, tx);
  });
}

export async function renameOrganization(
  db: HostingPanelDatabase,
  authz: AuthzContextService,
  auth: AuthenticatedRequestContext,
  req: FastifyRequest,
  orgId: string,
  raw: unknown,
): Promise<void> {
  if (orgId === PLATFORM_OPS_ORG_ID) throw new ControlPlaneError("NOT_FOUND", "Customer not found.");
  const { name } = RenameOrganizationInputSchema.parse(raw ?? {});
  await db.transaction(async (tx) => {
    const [org] = await tx.select({ name: organizations.name, status: organizations.status })
      .from(organizations).where(and(eq(organizations.id, orgId), isNull(organizations.deletedAt))).for("no key update");
    if (!org) throw new ControlPlaneError("NOT_FOUND", "Customer not found.");
    if (org.status !== "active") throw new ControlPlaneError("ORGANIZATION_SUSPENDED", "Only active organizations can be renamed.");
    if (!auth.principal.globalRoles?.includes("infrastructure_admin")) {
      const [owner] = await tx.select({ id: memberships.id }).from(memberships)
        .innerJoin(membershipRoles, eq(membershipRoles.membershipId, memberships.id))
        .where(and(
          eq(memberships.organizationId, orgId), eq(memberships.userId, auth.user.id), eq(memberships.status, "active"),
          eq(membershipRoles.roleId, "role_customer_owner"), eq(membershipRoles.scopeType, "organization"),
        )).limit(1).for("share");
      if (!owner) throw new ControlPlaneError("PERMISSION_DENIED", "Only an owner can rename this organization.");
    }
    if (name === org.name) return;
    await tx.update(organizations).set({ name, updatedAt: new Date() }).where(eq(organizations.id, orgId));
    await authz.recordAudit(auth, req, {
      organizationId: orgId, action: "organization.rename",
      targetType: "organization", targetId: orgId, details: { changedFields: ["name"] },
    }, tx);
  });
}
