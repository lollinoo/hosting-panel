import { and, desc, inArray, operations, type DatabaseExecutor } from "@hosting-panel/database";
import type { SiteStatus } from "@hosting-panel/contracts";
import { findApiSiteType, type ApiSiteType } from "../site-types/index.js";

export interface SiteRetryCheck {
  /** A delete was asked, even one that failed halfway: Try again is refused with the delete_requested answer (#322). */
  readonly deleteAsked: boolean;
  /**
   * The site type to build again, or null when there is nothing to retry. Something to retry is a known site type, a
   * stored status of degraded (not the shown one) and a latest site.provision that failed, with no delete asked.
   */
  readonly type: ApiSiteType | null;
}

/**
 * The one rule of Try again, for the retry action and for the administrator's list, so the list offers it only where the
 * action would accept it (#341). One read for any number of sites.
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
      status: operations.status,
    })
    .from(operations)
    .where(and(inArray(operations.resourceId, rows.map((r) => r.id)), inArray(operations.kind, ["site.provision", "site.delete"])))
    .orderBy(operations.resourceId, operations.kind, desc(operations.submittedAt), desc(operations.id));
  const provision = new Map<string, string>();
  const deleted = new Set<string>();
  for (const op of newest) {
    if (op.kind === "site.delete") deleted.add(op.siteId);
    else provision.set(op.siteId, op.status);
  }
  for (const row of rows) {
    const type = findApiSiteType(row.siteType);
    const deleteAsked = deleted.has(row.id);
    checks.set(row.id, {
      deleteAsked,
      type: !deleteAsked && type && row.status === "degraded" && provision.get(row.id) === "failed" ? type : null,
    });
  }
  return checks;
}
