import { randomUUID } from "node:crypto";
import { PLATFORM_OPS_ORG_ID, type ChangeRequestDto } from "@hosting-panel/contracts";
import {
  and, changeRequests, eq, isNull, membershipRoles, memberships, not, organizations,
  type DatabaseExecutor,
} from "@hosting-panel/database";
import { ControlPlaneError } from "../common/control-plane.error.js";

export const reviewDeadline = (now: Date) => new Date(now.getTime() + 7 * 86_400_000);
export const requestConflict = () => new ControlPlaneError("RESOURCE_LOCKED", "Refresh the change requests before continuing.");
export const requestDenied = () => new ControlPlaneError("PERMISSION_DENIED", "This change requires administrator review.");

export async function recordCorrection(
  tx: DatabaseExecutor, reviewerId: string, field: ChangeRequestDto["field"], target: string, previousValue: string, value: string,
) {
  await tx.insert(changeRequests).values({
    id: randomUUID(), field, status: "direct", reviewerId, previousValue, value, closedAt: new Date(),
    userId: field === "organization" ? reviewerId : target,
    organizationId: field === "organization" ? target : null,
  });
}

/** Lock the organization before its owner, in the same order as customer removal. */
export async function lockRequestScope(tx: DatabaseExecutor, userId: string, organizationId: string | null) {
  const active = and(isNull(organizations.deletedAt), eq(organizations.status, "active"), not(eq(organizations.id, PLATFORM_OPS_ORG_ID)));
  const member = and(eq(memberships.userId, userId), eq(memberships.status, "active"));
  if (organizationId === null) {
    const [current] = await tx.select({ id: memberships.id }).from(organizations)
      .innerJoin(memberships, eq(memberships.organizationId, organizations.id))
      .where(and(active, member)).limit(1).for("share");
    if (!current) throw requestDenied();
    return null;
  }
  const [organization] = await tx.select({ name: organizations.name }).from(organizations)
    .where(and(active, eq(organizations.id, organizationId))).for("no key update");
  if (!organization) throw requestDenied();
  const [owner] = await tx.select({ id: memberships.id }).from(memberships)
    .innerJoin(membershipRoles, eq(membershipRoles.membershipId, memberships.id))
    .where(and(member, eq(memberships.organizationId, organizationId),
      eq(membershipRoles.roleId, "role_customer_owner"), eq(membershipRoles.scopeType, "organization"),
    )).limit(1).for("share");
  if (!owner) throw requestDenied();
  return organization.name;
}
