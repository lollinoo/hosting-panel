import { StoredStackPlanSchema, type AppStackStatus } from "@hosting-panel/contracts";
import {
  and,
  appStackComponents,
  appStackDomains,
  appStackRevisions,
  inArray,
  isNull,
  type AppStackRow,
  type DatabaseExecutor,
} from "@hosting-panel/database";
import { APP_STACK_STATUSES_SHOWN_FROM_HEALTH, appStackDisplayStatus } from "./app-stack-runtime-policy.js";

export type ShownAppStack = Pick<AppStackRow, "id" | "status" | "appliedRevisionId" | "appliedRoutesHash">;

/**
 * The status the customer's list and page show (appStackSummaryDto), for the readers that select rows of their own: the
 * administrator's list and the usage of a template. Only an application whose status follows its health and that has a
 * revision applied is computed, from three queries for all of them; the others, and one whose plan cannot be read, show
 * the stored status. Keyed by stack id.
 *
 * `heldUnhealthy` (stack id to component keys) names components that read healthy now but count as not healthy: the
 * alert of an application that is down keeps one that was in trouble in trouble until it has been healthy for the quiet
 * period (issue #361). Nothing that shows a customer a status passes it.
 *
 * `fromHealth` names applications whose status is computed from their components although it is stored as another one: the
 * alert reads an application stored `unknown` that no operation holds so (issue #413). Nothing that shows a customer a
 * status passes it either.
 */
export async function appStackDisplayStatuses(
  db: DatabaseExecutor,
  stacks: readonly ShownAppStack[],
  now: Date,
  heldUnhealthy: ReadonlyMap<string, ReadonlySet<string>> = new Map(),
  fromHealth: ReadonlySet<string> = new Set(),
): Promise<ReadonlyMap<string, AppStackStatus>> {
  const shown = new Map<string, AppStackStatus>(stacks.map((s) => [s.id, s.status]));
  const followed = stacks.filter(
    (s) => s.appliedRevisionId !== null && (APP_STACK_STATUSES_SHOWN_FROM_HEALTH.includes(s.status) || fromHealth.has(s.id)),
  );
  if (followed.length === 0) return shown;
  const stackIds = followed.map((s) => s.id);
  const [revisions, components, domains] = await Promise.all([
    db
      .select({ id: appStackRevisions.id, plan: appStackRevisions.plan })
      .from(appStackRevisions)
      .where(inArray(appStackRevisions.id, followed.map((s) => s.appliedRevisionId!))),
    db.select().from(appStackComponents).where(inArray(appStackComponents.stackId, stackIds)),
    // An address being removed is no usable address, as in the customer's list.
    db
      .select({ stackId: appStackDomains.stackId })
      .from(appStackDomains)
      .where(and(inArray(appStackDomains.stackId, stackIds), isNull(appStackDomains.removalRequestedAt))),
  ]);
  // The stored plan, as the customer's page reads it: the status only counts components, nothing here reaches the executor.
  const plans = new Map(revisions.map((r) => [r.id, StoredStackPlanSchema.safeParse(r.plan)]));
  for (const stack of followed) {
    const parsed = plans.get(stack.appliedRevisionId!);
    shown.set(
      stack.id,
      appStackDisplayStatus({
        stack,
        plan: parsed?.success ? parsed.data : null,
        components: components
          .filter((c) => c.stackId === stack.id)
          .map((c) => (heldUnhealthy.get(stack.id)?.has(c.componentKey) === true ? { ...c, health: "unhealthy" as const, healthObservedAt: now } : c)),
        domainCount: domains.filter((d) => d.stackId === stack.id).length,
        now,
        fromHealth: fromHealth.has(stack.id),
      }),
    );
  }
  return shown;
}
