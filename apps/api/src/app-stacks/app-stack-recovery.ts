import { APP_STACK_REVISION_KINDS, APP_STACK_TERMINAL_DEPLOYMENT_STATUSES, ApprovedStackPlanSchema, type AppStackOperationKind } from "@hosting-panel/contracts";
import {
  and,
  appStackDeployments,
  appStacks,
  eq,
  getAppStackRevision,
  listAppStackDomains,
  listAppStackVolumes,
  operationSteps,
  settleOperation,
  type DatabaseExecutor,
  type operations,
} from "@hosting-panel/database";
import { ControlPlaneError } from "../common/control-plane.error.js";
import type { ResolvedSiteExecutor } from "../nodes/node-router.service.js";
import { readAppStackStatus } from "./app-stack-health-commands.js";
import { readAppStackPlan, resolveAppStackExecutor, stackPortForExecutor, type AppStackRuntimeDeps } from "./app-stack-runtime.js";
import {
  APP_STACK_FAILURE,
  appStackAggregate,
  appStackHealthRows,
  appStackRecoveryAwaitsCheck,
  appStackRecoveryVerdict,
  appStackRoutePlan,
  appStackRoutesHash,
  appStackRoutesRefresh,
  type ObservedAppStack,
} from "./app-stack-runtime-policy.js";
import { closeUnconfirmedOperation, type RecoveryOutcome, type RecoveryReadBound } from "../runtime/recovery-read-bound.js";
import { parkAppStackOperationUnknown, settleAppStackOperation, writeAppStackUnconfirmed } from "./app-stack-settle.js";

// Spec §10.1, A17: an operation in doubt is settled from what the executor shows, never by continuing or replaying it.
// A failed read keeps it unknown (lock and quota held) for the next pass; the read is a GET, never in doubt itself.
// A read that keeps failing in a way waiting does not cure is given up after RECOVERY_READ_GIVE_UP_MS (issue #183).

const INTERRUPTED = APP_STACK_FAILURE.OPERATION_INTERRUPTED;
// No route set hashes to this (an empty one is null): the observer's next pass rewrites routes of unconfirmed content.
const ROUTES_UNCONFIRMED = appStackRoutesHash([]);
/** What a read that found a command check on its first run counts as towards the bound (never shown: only its class counts). */
const CHECK_NOT_FINISHED = new Error("a command check has not finished its first run");

/** The application an operation changes and the deployment it carries, as stored (either may be missing). */
export async function readAppStackOfOperation(db: DatabaseExecutor, op: typeof operations.$inferSelect) {
  const [deployment] = await db
    .select()
    .from(appStackDeployments)
    .where(and(eq(appStackDeployments.operationId, op.id), eq(appStackDeployments.organizationId, op.organizationId)));
  const [stack] = await db
    .select()
    .from(appStacks)
    .where(and(eq(appStacks.id, op.resourceId), eq(appStacks.organizationId, op.organizationId)));
  return { stack, deployment };
}

/** Read-only: one getAppStackStatus, a pure verdict, one settle transaction. Never a mutating StackExecutorPort call. */
export async function recoverAppStackOperation(
  deps: AppStackRuntimeDeps,
  op: typeof operations.$inferSelect,
  reads?: RecoveryReadBound,
): Promise<RecoveryOutcome> {
  const { db } = deps;
  const kind = op.kind as AppStackOperationKind;
  const scope = { organizationId: op.organizationId, stackId: op.resourceId };
  const { stack, deployment } = await readAppStackOfOperation(db, op);

  if (!stack || !deployment || (stack.deletedAt !== null && kind !== "stack.delete")) {
    await settleOperation(db, op.id, { status: "failed", errorCode: INTERRUPTED.code, errorMessage: INTERRUPTED.text });
    return "settled";
  }
  if (stack.deletedAt !== null) {
    // The delete's finalise already committed.
    const open = !(APP_STACK_TERMINAL_DEPLOYMENT_STATUSES as readonly string[]).includes(deployment.status);
    await settleAppStackOperation(db, op, open ? deployment.id : null, { outcome: "succeeded", problem: null, stackStatus: "deleted" });
    return "settled";
  }

  let resolved: ResolvedSiteExecutor;
  try {
    resolved = await resolveAppStackExecutor(deps, op.resourceId, op.targetHostId, {
      requireAvailable: false,
    });
  } catch (err) {
    await parkAppStackOperationUnknown(db, op, deployment.id);
    const giveUp = reads?.failed(op.id, err) ?? null;
    if (giveUp === null) return "pending";
    const closed = await closeUnconfirmedOperation(db, op.id, giveUp, (tx) => writeAppStackUnconfirmed(tx, op, deployment.id));
    return closed ? "unconfirmed" : "pending";
  }

  const port = stackPortForExecutor(resolved.executor, deps.config);
  if (!port) {
    if (resolved.isRemote && !resolved.executor.isRuntimeAvailable) {
      // Remote worker tunnel is temporarily offline: do NOT fail closed as OPERATION_INTERRUPTED.
      // Feed NODE_TUNNEL_OFFLINE into RecoveryReadBound (honest wait -> returns "pending").
      await parkAppStackOperationUnknown(db, op, deployment.id);
      const offlineErr = new ControlPlaneError(
        "NODE_TUNNEL_OFFLINE",
        "The server hosting this resource is temporarily unavailable. Try again in a moment.",
        { retryable: true },
      );
      const giveUp = reads?.failed(op.id, offlineErr) ?? null;
      if (giveUp === null) return "pending";
      const closed = await closeUnconfirmedOperation(db, op.id, giveUp, (tx) => writeAppStackUnconfirmed(tx, op, deployment.id));
      return closed ? "unconfirmed" : "pending";
    }
    // Nothing can be read: fail closed so the customer can act again.
    await settleAppStackOperation(db, op, deployment.id, {
      outcome: "failed",
      problem: "OPERATION_INTERRUPTED",
      stackStatus: kind === "stack.delete" ? "delete_failed" : "failed",
      failedStep: null,
    });
    return "settled";
  }

  const planOf = async (revisionId: string | null) => {
    const revision = revisionId === null ? null : await getAppStackRevision(db, { ...scope, revisionId });
    const parsed = ApprovedStackPlanSchema.safeParse(revision?.plan);
    return parsed.success ? parsed.data : null;
  };
  // A route refresh judges the applied revision, as its handler does.
  const refresh = appStackRoutesRefresh(op);
  const deploys = !refresh && (APP_STACK_REVISION_KINDS as readonly string[]).includes(kind);
  const plan = await planOf(deploys ? deployment.revisionId : (stack.appliedRevisionId ?? stack.desiredRevisionId));
  // The applied revision is only compared with what the executor shows (nothing of it is sent), so it is read as stored,
  // as the deploy reads it: a plan kept from before the rule of issue #135 is judged by what it runs (#248).
  const previous = deploys ? await readAppStackPlan(db, scope, stack.appliedRevisionId, "stored") : null;

  let observed: ObservedAppStack;
  try {
    observed = await readAppStackStatus(deps, port, scope, plan);
  } catch (err) {
    await parkAppStackOperationUnknown(db, op, deployment.id);
    const giveUp = reads?.failed(op.id, err) ?? null;
    if (giveUp === null) return "pending";
    // The deployment fails with OPERATION_AMBIGUOUS. Nothing is sent: what the action did is not known, so nothing is
    // undone or repeated. The application is left `unknown` (to be checked; every action is offered again); a delete
    // leaves it `delete_failed`, as when nothing can be read, whose only action is Delete again, and the executor's
    // removal passes over what the first one already removed.
    const closed = await closeUnconfirmedOperation(db, op.id, giveUp, (tx) => writeAppStackUnconfirmed(tx, op, deployment.id));
    return closed ? "unconfirmed" : "pending";
  }
  // A running component whose command check has not finished its first run (an executor that restarted starts every check
  // again) cannot be judged by this read, and judging it would call a passing application failed (issue #365). It is a wait
  // like the one below, but it counts towards the bound as a read that could not be made does: a check that never finishes
  // is judged as it reads once the bound is reached (the executor ends a run that does not answer in 40 seconds, so a
  // later read gives the check's own answer long before that).
  if (observed.changing !== true && appStackRecoveryAwaitsCheck({ kind, plan, observed })) {
    if (reads === undefined || reads.failed(op.id, CHECK_NOT_FINISHED) === null) return "pending";
  } else {
    reads?.answered(op.id);
  }
  // The executor is still changing this stack, so what was read may be half done: it stays parked, an honest wait,
  // and a later pass judges what the change left.
  if (observed.changing === true) return "pending";

  const domains = await listAppStackDomains(db, scope);
  const now = new Date(deps.clock.now());
  if (refresh) {
    // Settled as the refresh would have: done when the routes seen are today's addresses of the ready targets (the
    // hostnames do not depend on ACME); a route change judges no component, so the stack stays one the observer refreshes.
    const health = plan ? appStackHealthRows(plan, observed, "final") : [];
    const ready = new Set(health.filter((h) => h.health === "healthy").map((h) => h.componentKey));
    const wanted = plan
      ? appStackRoutePlan({ plan, domains, include: ready, now, acmeEnabled: false }).entries.flatMap((e) => e.hosts.map((h) => h.hostname))
      : [];
    const { published, hostnames } = observed.routes;
    const done =
      plan !== null && published === wanted.length > 0 && hostnames.length === wanted.length && wanted.every((h) => hostnames.includes(h));
    const aggregate =
      plan &&
      appStackAggregate({ plan, health: new Map(health.map((h) => [h.componentKey, h.health])), domainCount: domains.length, routesPublished: true });
    await settleAppStackOperation(db, op, deployment.id, {
      outcome: done ? "succeeded" : "failed",
      problem: done ? null : "OPERATION_INTERRUPTED",
      stackStatus: done && aggregate === "running" ? "running" : "degraded",
      appliedRoutesHash: published ? ROUTES_UNCONFIRMED : null,
      ...(health.length > 0 ? { health: { observedAt: now, components: health } } : {}),
      failedStep: null,
    });
    return "settled";
  }

  // A create step still pending was never called: an upgrade or a rollback in doubt before it changed nothing, so what
  // its request wrote is taken back, and an application that was stopped stays stopped once a revision of it was
  // applied (one never applied has no installed version a start could use). Once create has started, the executor may
  // have replaced components. A start whose start step is still pending is the same: it rolls out no link and starts no
  // container before that step begins, so a stopped application it was asked to start is still stopped. A recreation
  // reads its start step: the container it replaced is not running until that step began (#352).
  const firstChange = deploys ? "create" : kind === "stack.start" || kind === "stack.recreate_component" ? "start" : null;
  const [first] =
    firstChange === null
      ? []
      : await db
          .select({ status: operationSteps.status })
          .from(operationSteps)
          .where(and(eq(operationSteps.operationId, op.id), eq(operationSteps.key, firstChange)));
  const untouched = first?.status === "pending";
  const v = appStackRecoveryVerdict({
    kind,
    plan,
    previous,
    observed,
    domainCount: domains.length,
    destroyVolumes: (await listAppStackVolumes(db, scope)).some((volume) => volume.retentionPolicy === "destroy"),
    untouched,
  });
  // Routes seen published keep the stored hash; else none is published. The observer republishes a stale route set
  // through a tracked operation.
  await settleAppStackOperation(db, op, deployment.id, {
    outcome: v.outcome,
    problem: v.problem,
    // A redeploy's plan matches the stopped containers, so the verdict reads them as applied and failed.
    stackStatus:
      untouched && v.outcome === "failed" && deployment.replacedStatus === "stopped" && (kind === "stack.start" || stack.appliedRevisionId !== null)
        ? "stopped"
        : v.stackStatus,
    ...(v.applied && plan ? { appliedRevisionId: plan.revisionId } : {}),
    ...(untouched && !v.applied && (kind === "stack.upgrade" || kind === "stack.rollback") ? { restoreReplaced: true } : {}),
    ...(kind === "stack.delete" || observed.routes.published ? {} : { appliedRoutesHash: null }),
    ...(v.health.length > 0 ? { health: { observedAt: now, components: v.health } } : {}),
    failedStep: null,
  });
  return "settled";
}
