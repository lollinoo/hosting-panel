// What the alerts about an application that is down or whose certificate fails read (issue #356): stored rows only, no
// executor. The shown status is worked out by the caller from the same rows the customer's page reads.
import {
  APP_STACK_RESOURCE_TYPE,
  OPERATION_TERMINAL_STATUSES,
  type AppStackComponentHealth,
  type AppStackStatus,
  type CertProblem,
  type CertStatus,
} from "@hosting-panel/contracts";
import { and, asc, eq, inArray, isNotNull, isNull, or } from "drizzle-orm";
import type { DatabaseExecutor } from "./client.js";
import { appStackBackups, appStackComponents, appStackDomains, appStacks, operations, organizations } from "./schema.js";

/** The statuses an application that has run can be in and still be read for the alert: what the customer sees, or what is being changed. */
const WATCHED_STATUSES = ["running", "degraded", "failed", "unknown", "queued", "deploying", "starting", "stopping", "updating"] as const satisfies readonly AppStackStatus[];

export interface AppStackWatchedRow {
  readonly id: string;
  readonly name: string;
  readonly organizationName: string | null;
  readonly status: AppStackStatus;
  readonly appliedRevisionId: string;
  readonly appliedRoutesHash: string | null;
  readonly updatedAt: Date;
}

/** The applications that are not deleted and have a revision applied, in the statuses the "down" alert looks at. */
export async function listAppStacksWatchedForAvailability(db: DatabaseExecutor): Promise<AppStackWatchedRow[]> {
  const rows = await db
    .select({
      id: appStacks.id,
      name: appStacks.name,
      organizationName: organizations.name,
      status: appStacks.status,
      appliedRevisionId: appStacks.appliedRevisionId,
      appliedRoutesHash: appStacks.appliedRoutesHash,
      updatedAt: appStacks.updatedAt,
    })
    .from(appStacks)
    .leftJoin(organizations, eq(organizations.id, appStacks.organizationId))
    .where(and(isNull(appStacks.deletedAt), isNotNull(appStacks.appliedRevisionId), inArray(appStacks.status, [...WATCHED_STATUSES])))
    .orderBy(asc(appStacks.id));
  return rows.map((row) => ({ ...row, appliedRevisionId: row.appliedRevisionId! }));
}

export interface AppStackComponentHealthRow {
  readonly stackId: string;
  readonly componentKey: string;
  readonly health: AppStackComponentHealth;
  readonly healthObservedAt: Date | null;
  /** When the health last changed (the recorder writes it only then), or when a deployment last settled. */
  readonly changedAt: Date;
}

export async function listAppStackComponentHealth(db: DatabaseExecutor, stackIds: readonly string[]): Promise<AppStackComponentHealthRow[]> {
  if (stackIds.length === 0) return [];
  const rows = await db
    .select({
      stackId: appStackComponents.stackId,
      componentKey: appStackComponents.componentKey,
      health: appStackComponents.health,
      healthObservedAt: appStackComponents.healthObservedAt,
      changedAt: appStackComponents.updatedAt,
    })
    .from(appStackComponents)
    .where(inArray(appStackComponents.stackId, [...stackIds]))
    .orderBy(asc(appStackComponents.stackId), asc(appStackComponents.componentKey));
  return rows;
}

export interface AppStackLeftStoppedRow {
  readonly stackId: string;
  readonly stackName: string;
  readonly organizationName: string | null;
  /** When the action that stopped it ended. */
  readonly since: Date;
}

/**
 * The applications that are stopped because the panel stopped them and did not start them again, not because a person
 * asked (issue #356). Only a person's `stack.stop` stops an application on request; a backup or a restore of a running
 * one stops it too (its row says so: `resume_after`) and queues the start in the transaction that settles it, under the
 * key `resume:<operation id>`. So an application is left stopped when the newest such action that ended has no resume
 * queued and no `stack.stop` ended after it. An action still running says nothing yet.
 */
export async function listAppStacksLeftStopped(db: DatabaseExecutor): Promise<AppStackLeftStoppedRow[]> {
  const stopped = await db
    .select({ id: appStacks.id, name: appStacks.name, organizationName: organizations.name })
    .from(appStacks)
    .leftJoin(organizations, eq(organizations.id, appStacks.organizationId))
    .where(and(eq(appStacks.status, "stopped"), isNull(appStacks.deletedAt)))
    .orderBy(asc(appStacks.id));
  if (stopped.length === 0) return [];
  const ids = stopped.map((row) => row.id);

  // The newest stop a person asked for that ended: the controller is the only one that queues a `stack.stop`.
  const asked = new Map<string, number>();
  const stops = await db
    .select({ stackId: operations.resourceId, completedAt: operations.completedAt, submittedAt: operations.submittedAt })
    .from(operations)
    .where(
      and(
        eq(operations.kind, "stack.stop"),
        eq(operations.resourceType, APP_STACK_RESOURCE_TYPE),
        eq(operations.status, "succeeded"),
        inArray(operations.resourceId, ids),
      ),
    );
  for (const stop of stops) {
    asked.set(stop.stackId, Math.max(asked.get(stop.stackId) ?? 0, (stop.completedAt ?? stop.submittedAt).getTime()));
  }

  // The newest backup or restore that ended on an application it had stopped.
  const actions = await db
    .select({
      stackId: appStackBackups.stackId,
      operationId: appStackBackups.operationId,
      completedAt: operations.completedAt,
      finishedAt: appStackBackups.finishedAt,
      startedAt: appStackBackups.startedAt,
    })
    .from(appStackBackups)
    .innerJoin(operations, eq(operations.id, appStackBackups.operationId))
    .where(
      and(
        inArray(appStackBackups.stackId, ids),
        eq(appStackBackups.resumeAfter, true),
        inArray(operations.status, [...OPERATION_TERMINAL_STATUSES]),
      ),
    );
  const newest = new Map<string, { operationId: string; at: Date }>();
  for (const action of actions) {
    const at = action.completedAt ?? action.finishedAt ?? action.startedAt;
    const known = newest.get(action.stackId);
    if (known === undefined || at.getTime() > known.at.getTime()) newest.set(action.stackId, { operationId: action.operationId, at });
  }
  if (newest.size === 0) return [];

  const resumes = new Set(
    (
      await db
        .select({ key: operations.idempotencyKey })
        .from(operations)
        .where(
          and(
            inArray(operations.resourceId, ids),
            inArray(
              operations.idempotencyKey,
              [...newest.values()].map((n) => `resume:${n.operationId}`),
            ),
          ),
        )
    ).map((row) => row.key),
  );

  const left: AppStackLeftStoppedRow[] = [];
  for (const stack of stopped) {
    const action = newest.get(stack.id);
    if (action === undefined || resumes.has(`resume:${action.operationId}`)) continue;
    if (action.at.getTime() <= (asked.get(stack.id) ?? 0)) continue;
    left.push({ stackId: stack.id, stackName: stack.name, organizationName: stack.organizationName, since: action.at });
  }
  return left;
}

export interface AppStackCertificateRow {
  readonly stackId: string;
  readonly stackName: string;
  readonly hostname: string;
  readonly certStatus: CertStatus;
  readonly certProblem: CertProblem | null;
  readonly certAttempts: number;
  readonly certExpiresAt: Date | null;
}

/**
 * The addresses of applications that are not deleted whose certificate has something to say: issued, failed, or with a
 * problem recorded (the sites' selection). An address being removed is no address any more. The rule that turns a row
 * into an alert is the sites' own, in the API.
 */
export async function listAppStackCertificateRows(db: DatabaseExecutor): Promise<AppStackCertificateRow[]> {
  return db
    .select({
      stackId: appStackDomains.stackId,
      stackName: appStacks.name,
      hostname: appStackDomains.hostname,
      certStatus: appStackDomains.certStatus,
      certProblem: appStackDomains.certProblem,
      certAttempts: appStackDomains.certAttempts,
      certExpiresAt: appStackDomains.certExpiresAt,
    })
    .from(appStackDomains)
    .innerJoin(appStacks, and(eq(appStacks.id, appStackDomains.stackId), eq(appStacks.organizationId, appStackDomains.organizationId)))
    .where(
      and(
        isNull(appStacks.deletedAt),
        isNull(appStackDomains.removalRequestedAt),
        or(eq(appStackDomains.certStatus, "active"), eq(appStackDomains.certStatus, "failed"), isNotNull(appStackDomains.certProblem)),
      ),
    )
    .orderBy(asc(appStacks.name), asc(appStackDomains.hostname));
}
