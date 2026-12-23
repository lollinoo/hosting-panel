import type { AuthenticatedRequestContext } from "../auth/authz-context.service.js";

export function isBackupOwner(auth: AuthenticatedRequestContext, orgId: string): boolean {
  return !auth.impersonation && !!auth.principal?.memberships.some((m) =>
    m.organizationId === orgId && m.organizationStatus === "active" && m.membershipStatus === "active" &&
    m.roleBindings.some((r) => r.roleName === "customer_owner" && r.scopeType === "organization"));
}
