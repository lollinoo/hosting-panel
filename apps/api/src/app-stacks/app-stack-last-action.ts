import { APP_STACK_RESOURCE_TYPE, APP_STACK_TASK_KIND, OPERATION_TERMINAL_STATUSES, type OperationKind } from "@hosting-panel/contracts";
import { and, desc, eq, inArray, not, operations, or, type DatabaseExecutor } from "@hosting-panel/database";

/**
 * The kinds that change neither the containers nor the routes of an application: the nightly prune of its backups, which
 * the platform queues, and the download of one backup, which a customer asks for. Once one has finished it says nothing
 * about the state the application was left in; while it is open it still holds the application, as any action does.
 */
export const APP_STACK_UNTOUCHING_KINDS = ["stack.prune", "stack.download"] as const satisfies readonly OperationKind[];

/**
 * The latest action on an application, for the two reads that ask what the customer last did to it: the change of an
 * address or of the routing options, and the observer's route refresh. The caller holds the stack row. It is the one
 * definition of "the last action", so the two reads cannot drift. Two kinds of operation are none:
 * - a run of a task (ADR-0042): it changes neither the containers nor the routes, and one that waits for its lane does not
 *   hold the application;
 * - a prune or a download that has finished: it too leaves the containers and the routes as they were, and it must not hide
 *   a stop that failed or whose answer was lost (a deploy or a route refresh would start what the customer stopped). One
 *   still open is an action in progress, as any other.
 */
export async function lastAppStackAction(db: DatabaseExecutor, stackId: string) {
  const [last] = await db
    .select({
      kind: operations.kind,
      status: operations.status,
      completedAt: operations.completedAt,
      requestedByUserId: operations.requestedByUserId,
      idempotencyKey: operations.idempotencyKey,
    })
    .from(operations)
    .where(
      and(
        eq(operations.resourceType, APP_STACK_RESOURCE_TYPE),
        eq(operations.resourceId, stackId),
        not(eq(operations.kind, APP_STACK_TASK_KIND)),
        // Not (an untouching kind that has finished).
        or(not(inArray(operations.kind, [...APP_STACK_UNTOUCHING_KINDS])), not(inArray(operations.status, [...OPERATION_TERMINAL_STATUSES]))),
      ),
    )
    .orderBy(desc(operations.submittedAt))
    .limit(1);
  return last;
}
