import {
  CUSTOMER_REMOVAL_BLOCKERS,
  OPERATION_TERMINAL_STATUSES,
  PLATFORM_OPS_ORG_ID,
  type CustomerRemovalBlocker,
} from "@hosting-panel/contracts";
import {
  and,
  appStackVolumes,
  appStacks,
  changeRequests,
  customerBranding,
  customerBrandingDomains,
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
import { lockBrandingRoutes } from "../branding/branding-domains.js";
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
  readonly removedDomain: boolean;
  /** The ones among them that were disabled: they belong to no other live customer. */
  readonly disabledUserIds: readonly string[];
}

/**
 * Removes a customer inside the caller's transaction and writes nothing outside it (the audit row is the caller's, in the
 * same transaction). The organization row stays, marked, so the audit rows that name it keep it; users stay too, as their
 * audit rows and authorship columns name them; so does what the panel still keeps on disk for a deleted application. The row is locked first, so a site, an application or a certificate being
 * created for the customer either lands before the check below or finds the customer gone.
 */
export async function removeCustomerTransactional(
  tx: HostingPanelDatabase,
  input: { readonly organizationId: string; readonly confirmName: string },
): Promise<CustomerRemoval> {
  await lockBrandingRoutes(tx);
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
  await tx.delete(customerBranding).where(eq(customerBranding.organizationId, orgId));
  const [removedDomain] = await tx.delete(customerBrandingDomains).where(eq(customerBrandingDomains.organizationId, orgId))
    .returning({ hostname: customerBrandingDomains.hostname });
  await tx.delete(quotaReservations).where(eq(quotaReservations.organizationId, orgId));
  await tx.delete(resourceQuotas).where(eq(resourceQuotas.organizationId, orgId));
  await tx.delete(resourceGrants).where(eq(resourceGrants.organizationId, orgId));
  await tx.delete(supportAccessGrants).where(eq(supportAccessGrants.organizationId, orgId));
  await tx.delete(encryptedSecrets).where(eq(encryptedSecrets.organizationId, orgId));
  await tx.delete(notificationChannels).where(eq(notificationChannels.organizationId, orgId));
  await tx.delete(hostingAdminScopes).where(eq(hostingAdminScopes.organizationId, orgId));
  // Every application left here is deleted (a live one is a blocker above). One deleted without its data still has the
  // volume on the server: its row, volume, secrets and history stay, so the runbook's query still finds the data and the
  // secret versions that data needs stay with it. The stack stays deleted and its organization is removed: no reader
  // lists it. Its slot of the server (the foreign key of the stack) stays too, released, so the server is free again.
  const keptStackIds = (
    await tx
      .selectDistinct({ id: appStackVolumes.stackId })
      .from(appStackVolumes)
      .where(and(eq(appStackVolumes.organizationId, orgId), eq(appStackVolumes.status, "retained")))
  ).map((v) => v.id);
  const keptSlotIds =
    keptStackIds.length === 0
      ? []
      : [...new Set((await tx.select({ id: appStacks.hostAllocationId }).from(appStacks).where(inArray(appStacks.id, keptStackIds))).map((s) => s.id))];
  await tx
    .delete(appStacks)
    .where(and(eq(appStacks.organizationId, orgId), keptStackIds.length === 0 ? undefined : not(inArray(appStacks.id, keptStackIds))));
  // The one-customer slot of the server: a new customer can be allocated again (a released slot does not hold it).
  await tx
    .delete(hostAllocations)
    .where(and(eq(hostAllocations.organizationId, orgId), keptSlotIds.length === 0 ? undefined : not(inArray(hostAllocations.id, keptSlotIds))));
  if (keptSlotIds.length > 0) {
    await tx.update(hostAllocations).set({ status: "released", updatedAt: new Date() }).where(inArray(hostAllocations.id, keptSlotIds));
  }

  // A server administrator who also holds a membership keeps the account: their rights are not this customer's.
  // Lock order, as in usePasswordResetToken (the user row first, then the sessions): the user row of every person whose
  // sessions end here, in id order, before the first session write (so a reset confirm of one of them, which holds the row
  // and then ends the sessions, and a second removal that shares a person, wait for this one and never deadlock with it),
  // then the users disabled, then the sessions. NO KEY UPDATE conflicts with the reset's FOR UPDATE and is what the write that
  // disables takes anyway; it does not block the key share a new session row takes on the user row.
  const people =
    memberUserIds.length === 0
      ? []
      : (
          await tx
            .select({ id: users.id })
            .from(users)
            .where(and(inArray(users.id, memberUserIds), isNull(users.platformRole)))
            .orderBy(users.id)
            .for("no key update")
        ).map((u) => u.id);
  // Lock users before cascading role deletes can close their pending requests.
  await tx.delete(memberships).where(eq(memberships.organizationId, orgId));
  const now = new Date();
  let disabledUserIds: string[] = [];
  if (people.length > 0) {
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
      // A later invitation may reuse the account without going through customer creation.
      await tx.update(changeRequests).set({ detached: true }).where(inArray(changeRequests.userId, disabledUserIds));
    }
    await tx
      .update(userSessions)
      .set({ revokedAt: now })
      .where(and(inArray(userSessions.userId, people), isNull(userSessions.revokedAt)));
  }
  await tx.update(organizations).set({ deletedAt: now, updatedAt: now }).where(eq(organizations.id, orgId));
  return { organizationName: org.name, memberUserIds, disabledUserIds, removedDomain: Boolean(removedDomain) };
}
