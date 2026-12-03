import {
  and,
  desc,
  eq,
  hostAllocations,
  inArray,
  operations,
  outboxEvents,
  sql,
  type DatabaseExecutor,
} from "@hosting-panel/database";
import { PLATFORM_OPS_ORG_ID, type SiteStatus } from "@hosting-panel/contracts";
import { findApiSiteType, type ApiSiteType } from "../site-types/index.js";

export interface SiteRetryCheck {
  /** A delete was asked, even one that failed halfway: Try again is refused with the delete_requested answer (#322). */
  readonly deleteAsked: boolean;
  /**
   * The site type to build again, or null when there is nothing to retry. Something to retry is a known site type, a
   * stored status of degraded (not the shown one) and a latest site.provision that failed, with no delete asked.
   * This is the setup retry that `act` runs; the owner change that `adminRetry` re-issues first is in `retryable`.
   */
  readonly type: ApiSiteType | null;
  /**
   * Whether the administrator's Try again would be accepted (#346), as `adminRetry` decides it: with no delete asked, a
   * latest site.reassign that failed and is at least as new as the latest site.provision is re-issued, and only when
   * its requested owner can still be chosen (a recorded target that is the unassigned owner or a customer with an active
   * allocation, as `resolveOwner` reads it); otherwise it is the setup retry, so `type` is not null.
   */
  readonly retryable: boolean;
}

/**
 * The one rule of Try again, for the retry action and for the administrator's list, so the list offers it only where the
 * action would accept it (#341, #346). One read of the operations for any number of sites, and at most two more reads in
 * all for the requested owners of the sites whose owner change is the retry to offer.
 */
export async function siteRetryChecks(
  db: DatabaseExecutor,
  rows: readonly { readonly id: string; readonly siteType: string | null; readonly status: SiteStatus }[],
): Promise<ReadonlyMap<string, SiteRetryCheck>> {
  const checks = new Map<string, SiteRetryCheck>();
  if (rows.length === 0) return checks;
  // The newest operation of each kind of each site, as latestSiteOperation reads one.
  const newest = await db
    .selectDistinctOn([operations.resourceId, operations.kind], {
      siteId: operations.resourceId,
      kind: operations.kind,
      id: operations.id,
      status: operations.status,
      submittedAt: operations.submittedAt,
    })
    .from(operations)
    .where(
      and(
        inArray(operations.resourceId, rows.map((r) => r.id)),
        inArray(operations.kind, ["site.provision", "site.delete", "site.reassign"]),
      ),
    )
    .orderBy(operations.resourceId, operations.kind, desc(operations.submittedAt), desc(operations.id));
  const provision = new Map<string, { status: string; submittedAt: Date }>();
  const reassign = new Map<string, { id: string; status: string; submittedAt: Date }>();
  const deleted = new Set<string>();
  for (const op of newest) {
    if (op.kind === "site.delete") deleted.add(op.siteId);
    else if (op.kind === "site.reassign") reassign.set(op.siteId, op);
    else provision.set(op.siteId, op);
  }
  // A failed owner change at least as new as the setup is what adminRetry re-issues, whatever the setup did.
  const reissued = new Map<string, string>();
  for (const row of rows) {
    const move = reassign.get(row.id);
    const setup = provision.get(row.id);
    if (!deleted.has(row.id) && move?.status === "failed" && (!setup || move.submittedAt >= setup.submittedAt)) {
      reissued.set(row.id, move.id);
    }
  }
  const usable = await usableTargets(db, [...reissued.values()]);
  for (const row of rows) {
    const type = findApiSiteType(row.siteType);
    const deleteAsked = deleted.has(row.id);
    const operationId = reissued.get(row.id);
    const retryType = !deleteAsked && type && row.status === "degraded" && provision.get(row.id)?.status === "failed" ? type : null;
    checks.set(row.id, {
      deleteAsked,
      type: retryType,
      retryable: !deleteAsked && (operationId !== undefined ? usable.has(operationId) : retryType !== null),
    });
  }
  return checks;
}

/**
 * The owner changes, among the given operations, that adminRetry would re-issue: the outbox event of the operation
 * names the requested owner, and that owner is the unassigned one or a customer with an active allocation (resolveOwner).
 */
async function usableTargets(db: DatabaseExecutor, operationIds: readonly string[]): Promise<ReadonlySet<string>> {
  const usable = new Set<string>();
  if (operationIds.length === 0) return usable;
  const operationOf = sql<string>`${outboxEvents.payload}->>'operationId'`;
  const events = await db
    .select({ operationId: operationOf, target: sql<string | null>`${outboxEvents.payload}->>'toOrganizationId'` })
    .from(outboxEvents)
    .where(inArray(operationOf, [...operationIds]));
  const targets = new Map<string, string>();
  for (const event of events) if (typeof event.target === "string") targets.set(event.operationId, event.target);
  const customers = [...new Set([...targets.values()].filter((t) => t !== PLATFORM_OPS_ORG_ID))];
  const active =
    customers.length === 0
      ? []
      : await db
          .select({ organizationId: hostAllocations.organizationId })
          .from(hostAllocations)
          .where(and(inArray(hostAllocations.organizationId, customers), eq(hostAllocations.status, "active")));
  const allowed = new Set(active.map((a) => a.organizationId));
  for (const [operationId, target] of targets) {
    if (target === PLATFORM_OPS_ORG_ID || allowed.has(target)) usable.add(operationId);
  }
  return usable;
}
