import {
  CUSTOMER_REMOVAL_BLOCKERS,
  OPERATION_TERMINAL_STATUSES,
  PLATFORM_OPS_ORG_ID,
  type CustomerRemovalBlocker,
} from "@hosting-panel/contracts";
import {
  and,
  appStacks,
  encryptedSecrets,
  eq,
  hostAllocations,
  hostingAdminScopes,
  inArray,
  isNull,
  memberships,
  not,
  notificationChannels,
  operations,
  organizations,
  quotaReservations,
  resourceGrants,
  resourceQuotas,
  sites,
  sql,
  supportAccessGrants,
  tlsCertificates,
  userSessions,
  users,
  type HostingPanelDatabase,
} from "@hosting-panel/database";
import { ControlPlaneError } from "../common/control-plane.error.js";

/** What a customer still holding something that runs is told, in the words of the screen that shows it. */
const BLOCKER_TEXT: Readonly<Record<CustomerRemovalBlocker, string>> = {
  has_sites: "This customer still has sites. Delete the sites first, then remove the customer.",
  has_applications: "This customer still has applications. Delete the applications first, then remove the customer.",
  has_certificates: "This customer still has certificates. Delete the certificates first, then remove the customer.",
  operation_open: "An operation of this customer is still running or waiting. Wait until it ends, then remove the customer.",
};

const NOT_FOUND = "Customer not found.";
const WRONG_NAME = "Type the exact name of the customer to remove it.";

export interface CustomerRemoval {
  readonly organizationName: string;
  /** Every person who had a membership of the customer. */
  readonly memberUserIds: readonly string[];
  /** The ones among them that were disabled: they belong to no other live customer. */
  readonly disabledUserIds: readonly string[];
}

/**
 * Removes a customer inside the caller's transaction and writes nothing outside it (the audit row is the caller's, in the
 * same transaction). The organization row stays, marked, so the audit rows that name it keep it; users stay too, as their
 * audit rows and authorship columns name them. The row is locked first, so a site, an application or a certificate being
 * created for the customer either lands before the check below or finds the customer gone.
 */
export async function removeCustomerTransactional(
  tx: HostingPanelDatabase,
  input: { readonly organizationId: string; readonly confirmName: string },
): Promise<CustomerRemoval> {
  const orgId = input.organizationId;
  const [org] = await tx
    .select({ id: organizations.id, name: organizations.name })
    .from(organizations)
    .where(and(eq(organizations.id, orgId), isNull(organizations.deletedAt)))
    .for("update");
  if (!org || org.id === PLATFORM_OPS_ORG_ID) throw new ControlPlaneError("NOT_FOUND", NOT_FOUND);
  if (input.confirmName.trim() !== org.name) {
    throw new ControlPlaneError("VALIDATION_ERROR", WRONG_NAME, { details: [{ field: "confirmName", message: WRONG_NAME }] });
  }

  const present = async (query: PromiseLike<{ n: number }[]>): Promise<boolean> => ((await query)[0]?.n ?? 0) > 0;
  const n = sql<number>`count(*)::int`;
  const holds: Record<CustomerRemovalBlocker, boolean> = {
    has_sites: await present(tx.select({ n }).from(sites).where(eq(sites.organizationId, orgId))),
    // A deleted application stays as a row marked deleted: it holds nothing and goes with the customer.
    has_applications: await present(
      tx.select({ n }).from(appStacks).where(and(eq(appStacks.organizationId, orgId), isNull(appStacks.deletedAt))),
    ),
    // A certificate keeps its private key: it is removed on its own, never left behind in a tombstone.
    has_certificates: await present(tx.select({ n }).from(tlsCertificates).where(eq(tlsCertificates.organizationId, orgId))),
    operation_open: await present(
      tx
        .select({ n })
        .from(operations)
        .where(and(eq(operations.organizationId, orgId), not(inArray(operations.status, [...OPERATION_TERMINAL_STATUSES])))),
    ),
  };
  const blockers = CUSTOMER_REMOVAL_BLOCKERS.filter((reason) => holds[reason]);
  if (blockers.length > 0) {
    throw new ControlPlaneError("RESOURCE_LOCKED", blockers.map((reason) => BLOCKER_TEXT[reason]).join(" "), {
      details: blockers.map((reason) => ({ field: "organizationId", message: BLOCKER_TEXT[reason], reason })),
    });
  }

  const memberUserIds = [...new Set((await tx.select({ id: memberships.userId }).from(memberships).where(eq(memberships.organizationId, orgId))).map((m) => m.id))];

  // Everything that gives a person or a program a way into the customer, or holds its private values.
  await tx.delete(quotaReservations).where(eq(quotaReservations.organizationId, orgId));
  await tx.delete(resourceQuotas).where(eq(resourceQuotas.organizationId, orgId));
  await tx.delete(resourceGrants).where(eq(resourceGrants.organizationId, orgId));
  await tx.delete(supportAccessGrants).where(eq(supportAccessGrants.organizationId, orgId));
  await tx.delete(encryptedSecrets).where(eq(encryptedSecrets.organizationId, orgId));
  await tx.delete(notificationChannels).where(eq(notificationChannels.organizationId, orgId));
  await tx.delete(hostingAdminScopes).where(eq(hostingAdminScopes.organizationId, orgId));
  await tx.delete(appStacks).where(eq(appStacks.organizationId, orgId));
  // The roles of a membership go with it (foreign key).
  await tx.delete(memberships).where(eq(memberships.organizationId, orgId));
  // The one-customer slot of the server: a new customer can be allocated again.
  await tx.delete(hostAllocations).where(eq(hostAllocations.organizationId, orgId));

  // A server administrator who also holds a membership keeps the account: their rights are not this customer's.
  const people =
    memberUserIds.length === 0
      ? []
      : (await tx.select({ id: users.id }).from(users).where(and(inArray(users.id, memberUserIds), isNull(users.platformRole)))).map((u) => u.id);
  const now = new Date();
  let disabledUserIds: string[] = [];
  if (people.length > 0) {
    await tx
      .update(userSessions)
      .set({ revokedAt: now })
      .where(and(inArray(userSessions.userId, people), isNull(userSessions.revokedAt)));
    // The memberships of this customer are gone: what is left is the person's other customers, the live ones.
    const stay = await tx
      .select({ id: memberships.userId })
      .from(memberships)
      .innerJoin(organizations, eq(organizations.id, memberships.organizationId))
      .where(and(inArray(memberships.userId, people), isNull(organizations.deletedAt)));
    const stays = new Set(stay.map((m) => m.id));
    disabledUserIds = people.filter((id) => !stays.has(id));
    if (disabledUserIds.length > 0) {
      await tx.update(users).set({ userStatus: "disabled", updatedAt: now }).where(inArray(users.id, disabledUserIds));
    }
  }
  await tx.update(organizations).set({ deletedAt: now, updatedAt: now }).where(eq(organizations.id, orgId));
  return { organizationName: org.name, memberUserIds, disabledUserIds };
}
