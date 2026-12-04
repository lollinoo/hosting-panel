import { canTransitionAppStack, type AppStackComponentHealth, type AppStackStatus, type AppStackStepKey } from "@hosting-panel/contracts";
import {
  ACTIVE_OPERATION_LOCK_STATUSES,
  and,
  appStacks,
  eq,
  operations,
  operationSteps,
  recordAppStackComponentHealthTransactional,
  recordAppStackComponentWritableTransactional,
  settleOperation,
  transitionAppStackTransactional,
  updateAppStackDeploymentTransactional,
  updateOperationStepTransactional,
  type DatabaseExecutor,
  type HostingPanelDatabase,
} from "@hosting-panel/database";
import {
  APP_STACK_STEP_DONE_TEXT,
  APP_STACK_STEP_FAILED_TEXT,
  APP_STACK_STEP_SKIPPED_TEXT,
  appStackFailureOf,
  appStackSettleTarget,
  type AppStackRuntimeProblem,
} from "./app-stack-runtime-policy.js";

// The database end of a stack operation: one transaction moves its steps, the stack status, the deployment and the
// component health together, so a crash leaves either the whole outcome or none of it.

type OperationRow = typeof operations.$inferSelect;
const OPEN_STEP = new Set(["pending", "running", "unknown"]);

export interface AppStackSettlement {
  readonly outcome: "succeeded" | "failed";
  /** null only with outcome succeeded and no health problem. */
  readonly problem: AppStackRuntimeProblem | null;
  /** Wanted target, filtered by appStackSettleTarget. */
  readonly stackStatus: AppStackStatus;
  /** Absent = unchanged. */
  readonly appliedRevisionId?: string;
  /** Absent = unchanged. */
  readonly appliedRoutesHash?: string | null;
  /** ADR-0037: the fingerprint of the addresses those routes were published from; only with appliedRoutesHash. */
  readonly appliedAddressesHash?: string;
  /** An upgrade or a rollback that changed nothing on the executor: what its request wrote goes back to what it replaced. */
  readonly restoreReplaced?: boolean;
  readonly health?: {
    readonly observedAt: Date;
    readonly components: readonly { componentKey: string; health: AppStackComponentHealth; bodyCurrent?: boolean | null }[];
  };
  /**
   * Components whose container was replaced: the measured size of their writable layer is cleared with the settlement
   * (#352), so the large-layer alert ends at once instead of at the next measure.
   */
  readonly clearedWritable?: { readonly observedAt: Date; readonly componentKeys: readonly string[] };
  /** Outcome failed: that step "failed"; null = every open step "failed". */
  readonly failedStep?: AppStackStepKey | null;
}

async function lockedStatus(tx: DatabaseExecutor, op: OperationRow): Promise<AppStackStatus | null> {
  const [row] = await tx
    .select({ status: appStacks.status })
    .from(appStacks)
    .where(and(eq(appStacks.id, op.resourceId), eq(appStacks.organizationId, op.organizationId)))
    .for("update");
  return row?.status ?? null;
}

/**
 * One settleOperation transaction: steps, stack status, deployment, component health. With `deploymentId` null (a
 * payload that names no deployment of this stack) only the stack moves. Returns settleOperation's result.
 */
export function settleAppStackOperation(
  db: HostingPanelDatabase,
  op: OperationRow,
  deploymentId: string | null,
  s: AppStackSettlement,
): Promise<boolean> {
  const problem = settledProblem(s);
  const failure = s.outcome === "failed" ? appStackFailureOf(problem!, op.kind, s.failedStep) : null;
  const outcome =
    failure === null ? ({ status: "succeeded" } as const) : ({ status: "failed", errorCode: failure.code, errorMessage: failure.text } as const);
  return settleOperation(db, op.id, outcome, (tx) => writeAppStackSettlement(tx, op, deploymentId, s));
}

function settledProblem(s: AppStackSettlement): AppStackRuntimeProblem | null {
  return s.outcome === "failed" ? (s.problem ?? "DOCKER_ENGINE_UNAVAILABLE") : s.problem;
}

/**
 * The resource side of a settlement, inside the caller's transaction: steps, stack status, deployment, component
 * health. settleAppStackOperation moves the operation around it; the closing of an operation whose recovery could not
 * read the executor (issue #183) calls it on its own.
 */
export async function writeAppStackSettlement(
  tx: HostingPanelDatabase,
  op: OperationRow,
  deploymentId: string | null,
  s: AppStackSettlement,
): Promise<void> {
  const problem = settledProblem(s);
  const steps = await tx
    .select({ key: operationSteps.key, status: operationSteps.status })
    .from(operationSteps)
    .where(eq(operationSteps.operationId, op.id));
  for (const step of steps) {
    if (!OPEN_STEP.has(step.status)) continue;
    const key = step.key as AppStackStepKey;
    if (s.outcome === "succeeded") {
      await updateOperationStepTransactional(tx, op.id, key, "succeeded", APP_STACK_STEP_DONE_TEXT[key]);
    } else if (s.failedStep == null || key === s.failedStep) {
      await updateOperationStepTransactional(tx, op.id, key, "failed", APP_STACK_STEP_FAILED_TEXT);
    } else if (step.status === "pending") {
      await updateOperationStepTransactional(tx, op.id, key, "skipped", APP_STACK_STEP_SKIPPED_TEXT);
    }
  }

  const current = await lockedStatus(tx, op);
  const target = current === null ? null : appStackSettleTarget(current, s.stackStatus);
  const scope = { organizationId: op.organizationId, stackId: op.resourceId };
  if (deploymentId === null) {
    if (target !== null && target !== current && target !== "deleted") await transitionAppStackTransactional(tx, { ...scope, to: target });
  } else {
    await updateAppStackDeploymentTransactional(tx, {
      ...scope,
      deploymentId,
      deploymentStatus: s.outcome,
      problem,
      stackStatus: target === current ? null : target,
      ...(s.appliedRevisionId === undefined ? {} : { appliedRevisionId: s.appliedRevisionId }),
      ...(s.appliedRoutesHash === undefined ? {} : { appliedRoutesHash: s.appliedRoutesHash }),
      ...(s.appliedAddressesHash === undefined ? {} : { appliedAddressesHash: s.appliedAddressesHash }),
      ...(s.restoreReplaced === true ? { restoreReplaced: true } : {}),
    });
  }
  if (s.health && target !== "deleted") {
    // Written by an operation: a stop is no trouble, and the trouble before it does not carry over (issue #361).
    await recordAppStackComponentHealthTransactional(tx, { ...scope, ...s.health, byOperation: true });
  }
  if (s.clearedWritable && target !== "deleted") {
    const { observedAt, componentKeys } = s.clearedWritable;
    await recordAppStackComponentWritableTransactional(tx, {
      ...scope,
      observedAt,
      components: componentKeys.map((componentKey) => ({ componentKey, writableBytes: null })),
    });
  }
}

/**
 * What an operation whose outcome nobody read leaves behind (issues #183 and #201): the deployment fails with
 * OPERATION_AMBIGUOUS and the application is left `unknown`, to be checked (every action is offered again); a delete
 * leaves `delete_failed`, whose only action is Delete again. Nothing is sent and nothing is undone, since what the
 * action did is not known. The worker's give-up and the break-glass unlock both close a stack operation with this.
 */
export function writeAppStackUnconfirmed(tx: HostingPanelDatabase, op: OperationRow, deploymentId: string | null): Promise<void> {
  return writeAppStackSettlement(tx, op, deploymentId, {
    outcome: "failed",
    problem: "OPERATION_AMBIGUOUS",
    stackStatus: op.kind === "stack.delete" ? "delete_failed" : "unknown",
    failedStep: null,
  });
}

/** Ambiguity: deployment unknown (problem OPERATION_AMBIGUOUS) and stack unknown (deleting stays deleting), one tx. Never throws. */
export async function parkAppStackOperationUnknown(
  db: HostingPanelDatabase,
  op: OperationRow,
  deploymentId: string | null,
): Promise<void> {
  try {
    await db.transaction(async (tx) => {
      const current = await lockedStatus(tx, op);
      if (current === null) return;
      // An operation closed meanwhile (an administrator's unlock, issue #201, or the closing of a recovery) has settled
      // its deployment and its stack: parking them again would overwrite what it wrote.
      const [row] = await tx.select({ status: operations.status }).from(operations).where(eq(operations.id, op.id));
      if (row && !(ACTIVE_OPERATION_LOCK_STATUSES as readonly string[]).includes(row.status)) return;
      const stackStatus = current !== "deleting" && canTransitionAppStack(current, "unknown") ? "unknown" : null;
      const scope = { organizationId: op.organizationId, stackId: op.resourceId };
      if (deploymentId === null) {
        if (stackStatus !== null) await transitionAppStackTransactional(tx, { ...scope, to: stackStatus });
        return;
      }
      await updateAppStackDeploymentTransactional(tx, {
        ...scope,
        deploymentId,
        deploymentStatus: "unknown",
        problem: "OPERATION_AMBIGUOUS",
        stackStatus,
      });
    });
  } catch {
    // Lease expiry moves the operation to unknown anyway; recovery repeats this move.
  }
}
