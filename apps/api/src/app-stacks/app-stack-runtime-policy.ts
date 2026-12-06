import { createHash } from "node:crypto";
import {
  APP_STACK_REFUSED_BEFORE_CHANGE,
  aggregateAppStackStatus,
  canTransitionAppStack,
  effectiveComponentHealth,
  isTerminalOperationStatus,
  type AppStackComponentHealth,
  type AppStackComponentObservation,
  type AppStackHostRoute,
  type AppStackOperationKind,
  type AppStackStatus,
  type AppStackStatusIpcResult,
  type AppStackStepKey,
  type ApprovedStackPlan,
  type ErrorCode,
  type OperationStatus,
  type SiteHostRoute,
} from "@hosting-panel/contracts";
import type { AppStackComponentRow, AppStackDomainRow, AppStackRow, DomainRow } from "@hosting-panel/database";
import { computeAppStackComponentHash } from "@hosting-panel/hosting-domain";
import { buildSiteHostRoutes, routePlanHash } from "../sites/domain-policy.js";

/** Lease renewed before every executor call and every readiness poll (> the longest call budget, 300 s). */
export const APP_STACK_STEP_LEASE_MS = 12 * 60_000;
/** Spec §10.2.6: one readiness budget for the whole start+health of an operation. Code policy, never the template. */
export const APP_STACK_HEALTH_BUDGET_MS = 10 * 60_000;
/** Pause between two readiness polls (each poll is one GET with bounded probes). */
export const APP_STACK_HEALTH_POLL_MS = 5_000;
/** Observer: at most this many stacks get a health read per pass, and a pass stops starting reads after this long. */
export const APP_STACK_OBSERVE_BATCH = 20;
export const APP_STACK_OBSERVE_PASS_BUDGET_MS = 45_000;
/**
 * Observer (issue #47): the size of the writable layer is read for at most this many applications per pass, one after the
 * other (the Engine computes it by walking the layer, which costs disk reads), and for an application again only after this
 * long. Measure and alert, never stop: the observer only reads.
 */
export const APP_STACK_MEASURE_BATCH = 2;
export const APP_STACK_MEASURE_EVERY_MS = 15 * 60_000;
/**
 * How long a request that changes what the observer applies (a link or a web address) waits for the observer's pass before
 * it answers with what is stored. It must stay below the web tier's bound (apps/web/src/lib/upstream.ts, 8 s): a pass can
 * wait behind others and then for the server for much longer, and the pass goes on after the answer.
 */
export const APP_STACK_ANSWER_WAIT_MS = 5_000;
/** Observer: no system route refresh while the stack's last operation failed less than this long ago. */
export const APP_STACK_ROUTE_REFRESH_BACKOFF_MS = 10 * 60_000;
/** Observer: at most one route refresh per stack this often while only the health of its targets changes. */
export const APP_STACK_ROUTE_REFRESH_INTERVAL_MS = 5 * 60_000;
/** Idempotency key prefix of the observer's route refresh, a stack.deploy that only changes routes (spec §3.9). */
export const APP_STACK_ROUTES_KEY_PREFIX = "sys_routes_";
/**
 * Idempotency key prefix of the deploy a change of the primary address queues for an application that reads its address
 * (ADR-0036 section 8.13). The domain routes carry no Idempotency-Key, and the key has a random part, so it is never
 * replayed: each change of the address is its own deploy.
 */
export const APP_STACK_ADDRESS_KEY_PREFIX = "addr_";
/** Customer log reads. */
export const APP_STACK_LOG_TAIL_DEFAULT = 200;
export const APP_STACK_LOG_TAIL_MAX = 500;

/** Step messages (operation timeline). Keys = APP_STACK_STEP_KEYS (core-data §4.2). */
export const APP_STACK_STEP_DONE_TEXT: Readonly<Record<AppStackStepKey, string>> = Object.freeze({
  validate: "Request checked",
  reserve: "Resources reserved",
  pull: "Software downloaded",
  prepare: "Environment ready",
  create: "Components ready",
  start: "Components started",
  health: "Application ready",
  publish: "Web addresses published",
  unpublish: "Web addresses withdrawn",
  stop: "Components stopped",
  remove: "Components removed",
  settle: "Done",
});
export const APP_STACK_STEP_RUNNING_TEXT = "In progress";
export const APP_STACK_STEP_FAILED_TEXT = "Could not finish this step";
export const APP_STACK_STEP_SKIPPED_TEXT = "Skipped";
export const APP_STACK_NO_ADDRESS_TEXT = "No web address to publish";
/** Steps a route refresh does not run. */
export const APP_STACK_STEP_NOT_NEEDED_TEXT = "Not needed to update the web addresses";
/** Start step done text when the readiness budget ran out before every component was started. */
export const APP_STACK_START_INCOMPLETE_TEXT = "Some components were not started in time";
/** Operation errorMessage while the outcome is in doubt (thrown as OPERATION_AMBIGUOUS). */
export const APP_STACK_UNCERTAIN_TEXT = "The result of this action is being checked.";

/** Problem codes the runtime writes to app_stack_deployments.problem (each /^[A-Z][A-Z0-9_]{0,63}$/). */
export const APP_STACK_RUNTIME_PROBLEMS = [
  "STACK_TEMPLATE_INVALID",
  "STACK_IMAGE_NOT_ALLOWED",
  "STACK_IMAGE_VOLUME_UNCOVERED",
  "STACK_SECRET_MISSING",
  "STACK_UNSUPPORTED_FEATURE",
  "STACK_HEALTH_TIMEOUT",
  "STACK_VOLUME_IN_USE",
  "STACK_BUSY",
  "STACK_NAMESPACE_CONFLICT",
  "STACK_IMAGE_DIGEST_MISMATCH",
  "STACK_PLAN_HASH_MISMATCH",
  "STACK_SAFETY_REFUSED",
  "STACK_NETWORK_RANGE_FULL",
  "STACK_IMAGE_MISSING",
  "DOCKER_ENGINE_UNAVAILABLE",
  "OPERATION_INTERRUPTED",
  "OPERATION_AMBIGUOUS",
] as const;
export type AppStackRuntimeProblem = (typeof APP_STACK_RUNTIME_PROBLEMS)[number];

/**
 * What the executor refused, for the four refusals that only the server administrator can look into (#325, #335). They
 * are told twice: as the action that was not done, and, for a delete that had gone on to stop or remove the application,
 * as the delete that did not finish (appStackFailureOf).
 */
const ADMIN_REFUSAL_CAUSE = {
  STACK_NAMESPACE_CONFLICT: "Something else on this server is using a name this application needs",
  STACK_IMAGE_DIGEST_MISMATCH: "The software downloaded for this application is not the one that was approved",
  STACK_PLAN_HASH_MISMATCH: "The settings of this application did not reach the server intact",
  STACK_SAFETY_REFUSED: "This server refused the change for its own safety checks",
} as const;
type AdminRefusal = keyof typeof ADMIN_REFUSAL_CAUSE;
const refusedText = (problem: AdminRefusal) => `${ADMIN_REFUSAL_CAUSE[problem]}, so this action was not done. Contact the server administrator.`;
// Said by the delete, which has withdrawn the web addresses before its stop and stopped the application before its removal,
// and whose removal takes the containers before it looks at a network or a volume: it is never "as it was" (#325).
const deleteUnfinishedText = (problem: AdminRefusal) =>
  `${ADMIN_REFUSAL_CAUSE[problem]}, so the delete did not finish. The application may already be stopped or unreachable. Contact the server administrator: once it is fixed, asking for the delete again finishes it.`;

/** Operation errorCode (an existing ErrorCode, L9) and errorMessage for each problem. */
export const APP_STACK_FAILURE: Readonly<Record<AppStackRuntimeProblem, { readonly code: ErrorCode; readonly text: string }>> =
  Object.freeze({
    STACK_TEMPLATE_INVALID: {
      code: "VALIDATION_ERROR",
      text: "The application could not be prepared. Ask the administrator for help.",
    },
    STACK_IMAGE_NOT_ALLOWED: {
      code: "HOST_POLICY_DENIED",
      text: "The application uses software this server does not allow. Ask the administrator for help.",
    },
    // Not "try again": nothing changes until the administrator publishes a version that covers the folder (#98).
    STACK_IMAGE_VOLUME_UNCOVERED: {
      code: "HOST_POLICY_DENIED",
      text: "The application's software keeps data in a folder the application does not declare. Ask the administrator to publish a version that gives that folder its own storage.",
    },
    STACK_SECRET_MISSING: { code: "VALIDATION_ERROR", text: "A required password or key is not set. Set it and try again." },
    STACK_UNSUPPORTED_FEATURE: { code: "NOT_SUPPORTED", text: "Applications are not available on this server." },
    STACK_HEALTH_TIMEOUT: {
      code: "DOCKER_ENGINE_UNAVAILABLE",
      text: "The application did not become ready in time. Check its logs and try again.",
    },
    STACK_VOLUME_IN_USE: { code: "RESOURCE_LOCKED", text: "The application's data is still in use. Try again in a few minutes." },
    // The executor refuses a change while a task of the application runs, or a backup, a restore or another change:
    // the customer is told what to wait for, not that the server failed (#324). A delete refused this way may have
    // withdrawn the web addresses or stopped the application already, so the last sentence is the delete's.
    STACK_BUSY: {
      code: "RESOURCE_LOCKED",
      text: "The application is busy with a task, a backup or another change, so this action was not done. Wait for it to finish, then try again. If you asked to delete it, it may already be stopped or unreachable: asking for the delete again finishes it.",
    },
    // The executor's three policy refusals that are not about the software's list (#325). Each one is a fault of this
    // server that only its administrator can look into: never "not allowed", never "try again".
    STACK_NAMESPACE_CONFLICT: { code: "HOST_POLICY_DENIED", text: refusedText("STACK_NAMESPACE_CONFLICT") },
    STACK_IMAGE_DIGEST_MISMATCH: { code: "HOST_POLICY_DENIED", text: refusedText("STACK_IMAGE_DIGEST_MISMATCH") },
    STACK_PLAN_HASH_MISMATCH: { code: "HOST_POLICY_DENIED", text: refusedText("STACK_PLAN_HASH_MISMATCH") },
    // The executor's hardening check and its name check refuse with the code and no reason: what they refused is a fault
    // of this server, not of the software's list (#335). Same code as the refusal it replaces, so the status does not move.
    STACK_SAFETY_REFUSED: { code: "HOST_POLICY_DENIED", text: refusedText("STACK_SAFETY_REFUSED") },
    // The range of addresses for the networks of sites and applications has no free block left (#99). Only the server
    // administrator can make room, so no "try again". Sites read the same sentence (runtime/network-range.ts).
    STACK_NETWORK_RANGE_FULL: {
      code: "HOST_POLICY_DENIED",
      text: "This server has no room left to set up another application or site, so this action was not done. Contact the server administrator.",
    },
    // Only a recreation of one component meets it: it never pulls, so software the server no longer holds is the
    // administrator's to put back, never "try again" (#352).
    STACK_IMAGE_MISSING: {
      code: "HOST_POLICY_DENIED",
      text: "The software of this application is not on this server, so this action was not done. Contact the server administrator.",
    },
    DOCKER_ENGINE_UNAVAILABLE: {
      code: "DOCKER_ENGINE_UNAVAILABLE",
      text: "The server could not finish this action. Try again in a few minutes.",
    },
    OPERATION_INTERRUPTED: {
      code: "OPERATION_INTERRUPTED",
      text: "This action was interrupted. The application was checked and its state is shown.",
    },
    OPERATION_AMBIGUOUS: { code: "OPERATION_AMBIGUOUS", text: APP_STACK_UNCERTAIN_TEXT },
  });

// A refusal with this code and no reason of its own is the executor's hardening or name check (#335): the software's
// list refuses with STACK_IMAGE_NOT_ALLOWED, which the executor sends as the reason.
const PROBLEM_BY_CODE: Readonly<Partial<Record<string, AppStackRuntimeProblem>>> = {
  HOST_POLICY_DENIED: "STACK_SAFETY_REFUSED",
  VALIDATION_ERROR: "STACK_TEMPLATE_INVALID",
  NOT_SUPPORTED: "STACK_UNSUPPORTED_FEATURE",
};
const isRuntimeProblem = (value: unknown): value is AppStackRuntimeProblem =>
  (APP_STACK_RUNTIME_PROBLEMS as readonly unknown[]).includes(value);

/**
 * details[0].reason when it is a runtime problem, else by code. Never reads err.message (executor text never travels on).
 * The simulated engine has no wire between it and the panel, so its refusal carries the reason on the error itself
 * (`reason`, which the real client's error also has, as details[0].reason): read after the details.
 */
export function appStackProblemOf(err: unknown): AppStackRuntimeProblem {
  const e = err as { code?: unknown; details?: unknown; reason?: unknown } | null | undefined;
  const wired: unknown = Array.isArray(e?.details) ? (e.details[0] as { reason?: unknown } | null | undefined)?.reason : undefined;
  const reason: unknown = wired ?? e?.reason;
  if (isRuntimeProblem(reason)) return reason;
  return (typeof e?.code === "string" ? PROBLEM_BY_CODE[e.code] : undefined) ?? "DOCKER_ENGINE_UNAVAILABLE";
}

/**
 * The code and the sentence an operation ends with for a problem. A delete refused at its stop step has withdrawn the web
 * addresses, one refused at its removal step has stopped the application and may have removed its containers, so a
 * refusal of the administrator's kind says that and that the delete can be asked again, not that the action was not done
 * (#325). Every other case reads APP_STACK_FAILURE (STACK_BUSY already carries the delete's sentence for itself, #324).
 */
export function appStackFailureOf(
  problem: AppStackRuntimeProblem,
  kind: string,
  failedStep: AppStackStepKey | null | undefined,
): { readonly code: ErrorCode; readonly text: string } {
  const failure = APP_STACK_FAILURE[problem];
  const unfinishedDelete = kind === "stack.delete" && (failedStep === "stop" || failedStep === "remove");
  return unfinishedDelete && Object.hasOwn(ADMIN_REFUSAL_CAUSE, problem) ? { code: failure.code, text: deleteUnfinishedText(problem as AdminRefusal) } : failure;
}

/**
 * True when a refusal of the executor's create call says that nothing was removed or created before it (#111): its
 * details carry the executor's mark. Read only from an error of that one call; the mark is never shown to a customer
 * and never stored (appStackProblemOf reads details[0].reason and the code only, so it does not move the problem).
 * The simulated engine has no wire, so its refusal carries the mark on the error itself (`beforeChange`, as the
 * executor's own error has before it is sent): read as well, and only the boolean `true` counts (#324).
 */
export function appStackCreateRefusedBeforeChange(err: unknown): boolean {
  const e = err as { details?: unknown; beforeChange?: unknown } | null | undefined;
  if (e?.beforeChange === true) return true;
  const details: unknown = e?.details;
  return (
    Array.isArray(details) &&
    details.some((d: { field?: unknown; message?: unknown } | null | undefined) => d?.field === APP_STACK_REFUSED_BEFORE_CHANGE.field && d?.message === APP_STACK_REFUSED_BEFORE_CHANGE.message)
  );
}

/** A plan key absent from `components` is "missing". */
export type ObservedAppStack = AppStackStatusIpcResult;
export type ObservedAppStackComponent = AppStackComponentObservation;
type HealthPhase = "waiting" | "final" | "observer";
/**
 * `bodyCurrent` is what the reading said about the settings of the container (#172): false for one built by an earlier
 * release of the panel, null for a component with no container (it has no settings to be older), and absent when the
 * reading says nothing (an older executor), so the stored value is left as it is.
 */
export type HealthRow = { componentKey: string; health: AppStackComponentHealth; bodyCurrent?: boolean | null };

export function appStackObservedComponent(observed: ObservedAppStack, key: string): ObservedAppStackComponent | undefined {
  return observed.components.find((c) => c.componentKey === key);
}

/**
 * R7: ingress targets and, through `dependsOn`, everything they need (a stopped database behind WordPress leaves it
 * answering errors); every component when the plan has no ingress. A component no target depends on stays out (#300).
 */
export function appStackEssentialKeys(plan: Pick<ApprovedStackPlan, "components" | "ingress">): ReadonlySet<string> {
  if (plan.ingress.length === 0) return new Set(plan.components.map((c) => c.key));
  const needs = new Map(plan.components.map((c) => [c.key, c.dependsOn] as const));
  const essential = new Set<string>();
  const pending = plan.ingress.map((r) => r.componentKey);
  for (let key = pending.pop(); key !== undefined; key = pending.pop()) {
    if (essential.has(key)) continue;
    essential.add(key);
    pending.push(...(needs.get(key) ?? []));
  }
  return essential;
}

/** Ready = running and (no healthcheck or probe healthy). */
export function appStackComponentReady(observed: ObservedAppStackComponent | undefined): boolean {
  return observed !== undefined && observed.state === "running" && observed.health === "healthy";
}

/** A running component whose command check has not finished its first run (probe `not_run`, which a running component has no other reason to carry, issue #365). */
export function appStackCheckNotRun(observed: ObservedAppStackComponent | undefined): boolean {
  return observed !== undefined && observed.state === "running" && observed.probe === "not_run";
}

/**
 * Health written to app_stack_components; inside the budget ("waiting") a running-but-unhealthy component is "starting".
 * A running component whose command check has not finished its first run (probe `not_run`, which a running component
 * has no other reason to carry) is not a failed one (issue #365): the waits keep reading it as `starting`, and a read
 * made outside them records `unknown`, as for a read that could not be made, so no trouble starts, no alert counts it
 * and the routes of its addresses stay as published (issue #377: `unknown` is no evidence of a change), unless its
 * container is looping (restarted between each of the last passes of the observer, `looping`, issue #367): a check
 * that never gets to run is a failure then.
 */
export function appStackRecordedHealth(
  observed: ObservedAppStackComponent | undefined,
  phase: HealthPhase,
  looping = false,
): AppStackComponentHealth {
  if (observed === undefined) return "missing";
  if (appStackComponentReady(observed)) return "healthy";
  if (observed.state === "running" || observed.state === "restarting") {
    if (phase === "waiting") return "starting";
    return appStackCheckNotRun(observed) && !looping ? "unknown" : "unhealthy";
  }
  return "stopped";
}

/**
 * True when a status read cannot judge an interrupted operation yet, because a running component's command check has not
 * finished its first run (issue #365: an executor that restarted starts every check again, and a read does not wait for
 * one past a few seconds). The verdict of a stop and of a delete does not read health, so for them a read always can.
 */
export function appStackRecoveryAwaitsCheck(input: {
  readonly kind: AppStackOperationKind;
  readonly plan: Pick<ApprovedStackPlan, "components"> | null;
  readonly observed: ObservedAppStack;
}): boolean {
  const { kind, plan, observed } = input;
  if (plan === null || kind === "stack.stop" || kind === "stack.delete") return false;
  return plan.components.some((c) => appStackRecordedHealth(appStackObservedComponent(observed, c.key), "final") === "unknown");
}

/**
 * One entry per plan component, in plan order, for recordAppStackComponentHealthTransactional. `looping` is the keys of the
 * components whose container restarts between the reads of the observer, which only the observer knows (issue #367).
 */
export function appStackHealthRows(
  plan: Pick<ApprovedStackPlan, "components">,
  observed: ObservedAppStack,
  phase: HealthPhase,
  looping: ReadonlySet<string> = new Set(),
): HealthRow[] {
  return plan.components.map((c): HealthRow => {
    const seen = appStackObservedComponent(observed, c.key);
    return {
      componentKey: c.key,
      health: appStackRecordedHealth(seen, phase, looping.has(c.key)),
      ...(seen === undefined ? { bodyCurrent: null } : seen.bodyCurrent === undefined ? {} : { bodyCurrent: seen.bodyCurrent }),
    };
  });
}

export function appStackAggregate(input: {
  readonly plan: Pick<ApprovedStackPlan, "components" | "ingress">;
  readonly health: ReadonlyMap<string, AppStackComponentHealth>;
  readonly domainCount: number;
  readonly routesPublished: boolean;
}): "running" | "degraded" | "failed" {
  const essential = appStackEssentialKeys(input.plan);
  return aggregateAppStackStatus({
    components: input.plan.components.map((c) => ({ health: input.health.get(c.key) ?? "unknown", essential: essential.has(c.key) })),
    hasIngress: input.plan.ingress.length > 0 && input.domainCount > 0,
    routesPublished: input.routesPublished,
  });
}

/** Components whose computeAppStackComponentHash differs between the two plans or that are new (previous null ⇒ all). */
export function appStackReplacedComponents(previous: ApprovedStackPlan | null, next: ApprovedStackPlan): readonly string[] {
  return next.components
    .filter(
      (c) =>
        previous === null ||
        !previous.components.some((p) => p.key === c.key) ||
        computeAppStackComponentHash(previous, c.key) !== computeAppStackComponentHash(next, c.key),
    )
    .map((c) => c.key);
}

/** Transitive dependents (in `next`) of `changed`, minus `changed`, in plan order: restarted, never recreated. */
export function appStackRestartSet(next: Pick<ApprovedStackPlan, "components">, changed: readonly string[]): readonly string[] {
  // Plan components are in topological order, so one pass sees every dependency before its dependents.
  const affected = new Set(changed);
  const restart: string[] = [];
  for (const c of next.components) {
    if (!affected.has(c.key) && c.dependsOn.some((d) => affected.has(d))) {
      affected.add(c.key);
      restart.push(c.key);
    }
  }
  return restart;
}

/** A route entry sent to publishAppStackRoutes. */
export interface AppStackRouteEntry {
  readonly componentKey: string;
  readonly internalPort: number;
  readonly hosts: AppStackHostRoute[];
}

const toDomainPolicyRow = (row: AppStackDomainRow): DomainRow => ({
  ...row,
  status: "active",
  isPrimary: false,
  certMode: "acme",
  siteId: row.stackId,
  manualCertificateVersionId: null,
});

/**
 * R13. Rows on a (componentKey, internalPort) outside plan.ingress are left out and counted in `orphaned`; `include`
 * filters the ingress targets. Entries sorted by (componentKey, internalPort), empty ones dropped.
 *
 * ADR-0037. An address that redirects sits in the entry of its destination and is published with it, so the redirect
 * needs only the destination to be ready; a path rule is published while its own target is ready. An option that is
 * not set adds no key: the entries of addresses without options are what they were before the options existed.
 */
export function appStackRoutePlan(input: {
  readonly plan: Pick<ApprovedStackPlan, "ingress">;
  readonly domains: readonly AppStackDomainRow[];
  readonly include: ReadonlySet<string>;
  readonly now: Date;
  readonly acmeEnabled: boolean;
}): { readonly entries: AppStackRouteEntry[]; readonly orphaned: number } {
  const isIngress = (componentKey: string, port: number): boolean =>
    input.plan.ingress.some((r) => r.componentKey === componentKey && r.port === port);
  const receives = (componentKey: string, port: number): boolean => input.include.has(componentKey) && isIngress(componentKey, port);
  const routed = input.domains.filter((row) => isIngress(row.componentKey, row.internalPort));
  const byId = new Map(routed.map((row) => [row.id, row]));
  const hostOf = (row: AppStackDomainRow): SiteHostRoute =>
    buildSiteHostRoutes([toDomainPolicyRow(row)], input.now, { acmeEnabled: input.acmeEnabled })[0]!;

  const groups = new Map<string, AppStackRouteEntry>();
  for (const row of routed) {
    const serving = row.redirectToDomainId === null ? row : byId.get(row.redirectToDomainId);
    // A destination that is not routed, not ready, or that redirects itself takes the addresses pointing at it out.
    if (serving === undefined || (serving !== row && serving.redirectToDomainId !== null)) continue;
    if (!receives(serving.componentKey, serving.internalPort)) continue;
    const id = `${serving.componentKey}:${String(serving.internalPort)}`;
    const group = groups.get(id) ?? { componentKey: serving.componentKey, internalPort: serving.internalPort, hosts: [] };
    group.hosts.push(
      serving === row
        ? { ...hostOf(row), ...contentOptions(row, receives) }
        : { ...hostOf(row), redirectTo: `${hostOf(serving).httpsRedirect ? "https" : "http"}://${serving.hostname}` },
    );
    groups.set(id, group);
  }
  const entries = [...groups.values()].sort((a, b) =>
    a.componentKey === b.componentKey ? a.internalPort - b.internalPort : a.componentKey < b.componentKey ? -1 : 1,
  );
  return { entries, orphaned: input.domains.length - routed.length };
}

/**
 * Issue #377. `appStackRoutePlan` of the `include` targets, except that published routes stay as they are: when they are
 * those of `include` plus some of the `undecided` targets (a check that has not finished its first run is no evidence of
 * a change), the entries that hash to `appliedRoutesHash` are returned, else those of `include` alone. A target that was
 * never published is not added by this, and a change of the addresses or of their options is not hidden by it (the
 * routes differ then whatever the targets).
 */
export function appStackRoutePlanKeeping(
  input: Parameters<typeof appStackRoutePlan>[0] & { readonly undecided: ReadonlySet<string>; readonly appliedRoutesHash: string | null },
): ReturnType<typeof appStackRoutePlan> {
  const hashOf = (entries: readonly AppStackRouteEntry[]) => (entries.length > 0 ? appStackRoutesHash(entries) : null);
  const base = appStackRoutePlan(input);
  if (hashOf(base.entries) === input.appliedRoutesHash) return base;
  const targets = [...new Set(input.plan.ingress.map((r) => r.componentKey))].filter((key) => input.undecided.has(key) && !input.include.has(key));
  for (let mask = 1; mask < 2 ** targets.length; mask += 1) {
    const include = new Set([...input.include, ...targets.filter((_, i) => (mask >> i) & 1)]);
    const kept = appStackRoutePlan({ ...input, include });
    if (hashOf(kept.entries) === input.appliedRoutesHash) return kept;
  }
  return base;
}

/** What an address that serves content asks for beyond its host, in the key order of the route request. */
function contentOptions(
  row: AppStackDomainRow,
  receives: (componentKey: string, port: number) => boolean,
): Pick<AppStackHostRoute, "compress" | "protection" | "paths"> {
  const paths = row.pathRoutes
    .filter((path) => receives(path.componentKey, path.port))
    .map((path) => ({ pathPrefix: path.pathPrefix, componentKey: path.componentKey, internalPort: path.port, stripPrefix: path.stripPrefix }))
    .sort((a, b) => (a.pathPrefix < b.pathPrefix ? -1 : 1));
  return {
    ...(row.compression ? { compress: true as const } : {}),
    ...(row.accessUsername !== null && row.accessPasswordHash !== null
      ? { protection: { username: row.accessUsername, passwordHash: row.accessPasswordHash } }
      : {}),
    ...(paths.length > 0 ? { paths } : {}),
  };
}

/**
 * The hosts are hashed as a site's are (a redirect included); the options of an entry follow as one more element only
 * when one of its hosts has any, so the hash of addresses without options is the one already stored.
 */
export function appStackRoutesHash(entries: readonly AppStackRouteEntry[]): string {
  const canonical = entries.map((e) => {
    const options = [...e.hosts]
      .sort((a, b) => a.hostname.localeCompare(b.hostname))
      .filter((h) => h.compress !== undefined || h.protection !== undefined || h.paths !== undefined)
      .map((h) => [
        h.hostname,
        h.compress === true ? 1 : 0,
        h.protection ? [h.protection.username, h.protection.passwordHash] : null,
        h.paths ? h.paths.map((path) => [path.pathPrefix, path.componentKey, path.internalPort, path.stripPrefix]) : null,
      ]);
    const hosts = [e.componentKey, e.internalPort, routePlanHash(e.hosts, null)];
    return options.length > 0 ? [...hosts, options] : hosts;
  });
  return createHash("sha256").update(JSON.stringify(canonical)).digest("hex");
}

/**
 * True when the published routes are the current addresses of some set of ingress targets: since they were written only
 * the health of the targets changed, not the addresses (none added, removed, moved or with another certificate state).
 */
export function appStackRoutesHealthOnly(input: {
  readonly plan: Pick<ApprovedStackPlan, "ingress">;
  readonly domains: readonly AppStackDomainRow[];
  readonly now: Date;
  readonly acmeEnabled: boolean;
  readonly appliedRoutesHash: string | null;
}): boolean {
  const targets = [...new Set(input.plan.ingress.map((r) => r.componentKey))];
  for (let mask = 0; mask < 2 ** targets.length; mask += 1) {
    const { entries } = appStackRoutePlan({ ...input, include: new Set(targets.filter((_, i) => (mask >> i) & 1)) });
    if ((entries.length > 0 ? appStackRoutesHash(entries) : null) === input.appliedRoutesHash) return true;
  }
  return false;
}

/**
 * ADR-0037: the fingerprint of the saved addresses and options a route publication is made from, bound to the routes
 * hash it was published as (a writer of that hash that does not know the fingerprint leaves one that no longer
 * matches). Neither the health of the targets nor a certificate is in it: only what the customer saves.
 */
export function appStackAddressesHash(domains: readonly AppStackDomainRow[], appliedRoutesHash: string | null): string {
  const rows = [...domains]
    .sort((a, b) => (a.hostname < b.hostname ? -1 : a.hostname > b.hostname ? 1 : 0))
    .map((row) => [
      row.hostname,
      row.componentKey,
      row.internalPort,
      row.redirectToDomainId,
      row.compression,
      row.accessUsername,
      row.accessPasswordHash,
      [...row.pathRoutes]
        .sort((a, b) => (a.pathPrefix < b.pathPrefix ? -1 : 1))
        .map((path) => [path.pathPrefix, path.componentKey, path.port, path.stripPrefix]),
    ]);
  return createHash("sha256").update(JSON.stringify([appliedRoutesHash, rows])).digest("hex");
}

/**
 * ADR-0037: the saved addresses and options differ from those the last successful route publication was made from,
 * whatever the health of the targets then and now. Exact: it compares what was saved, not what a subset of healthy
 * targets would publish. Nothing published (no routes hash, no fingerprint: never installed, stopped) holds nothing
 * back; a fingerprint that is not known while routes are published counts as pending.
 */
export function appStackRoutesPending(input: {
  readonly domains: readonly AppStackDomainRow[];
  readonly appliedRoutesHash: string | null;
  readonly appliedAddressesHash: string | null;
}): boolean {
  if (input.appliedRoutesHash === null && input.appliedAddressesHash === null) return false;
  return input.appliedAddressesHash !== appStackAddressesHash(input.domains, input.appliedRoutesHash);
}

/**
 * Issue #113: addresses are saved and no publication of them is recorded (no routes hash, no fingerprint). That is
 * not pending (nothing is recorded to differ from), yet the route file cannot be told to hold them: it counts as a
 * change for the observer, the way a changed address does. The caller has checked that the application runs.
 */
export function appStackRoutesUnrecorded(input: {
  readonly domains: readonly AppStackDomainRow[];
  readonly appliedRoutesHash: string | null;
  readonly appliedAddressesHash: string | null;
}): boolean {
  return input.appliedRoutesHash === null && input.appliedAddressesHash === null && input.domains.length > 0;
}

/** The observer's route refresh: a system stack.deploy under the routes key prefix (a customer request carries a user id). */
export function appStackRoutesRefresh(op: {
  readonly kind: string;
  readonly requestedByUserId: string | null;
  readonly idempotencyKey: string | null;
}): boolean {
  return op.kind === "stack.deploy" && op.requestedByUserId === null && op.idempotencyKey?.startsWith(APP_STACK_ROUTES_KEY_PREFIX) === true;
}

/**
 * Whether the observer keeps the routes of this stack in line with its addresses: its applied revision runs (also when
 * a newer one is desired: the refresh publishes what runs), no action is in progress, and its last one was not a stop.
 * `last` is the one `lastAppStackAction` reads: a run of a task, and a prune or a download that has finished, are not
 * actions here, so they never stand between a stop and this read.
 */
export function appStackRoutesFollowAddresses(
  stack: Pick<AppStackRow, "status" | "appliedRevisionId">,
  last: { readonly kind: string; readonly status: OperationStatus } | undefined,
): boolean {
  if (stack.status !== "running" && stack.status !== "degraded") return false;
  if (stack.appliedRevisionId === null) return false;
  // The routes of a stack the customer last asked to stop stay withdrawn.
  if (last?.kind === "stack.stop") return false;
  return last === undefined || isTerminalOperationStatus(last.status);
}

/**
 * ADR-0036 section 8.13: whether a change of the primary address of an application that reads it is taken, with the deploy
 * of the new value queued in the same transaction. The application runs (its routes follow the addresses), or it failed or
 * is unknown with nothing in progress on it: a template that was installed without an address exits on the empty URL and
 * settles failed, and the address is what repairs it, so a deploy queued as for a running one gives it the value. A stopped
 * application is not taken: its start compiles the new plan, and the customer starts it first. Nor is one whose last action
 * was a stop, whatever it left (a stop that failed, or whose answer was lost, leaves it failed or unknown): the deploy would
 * start what was stopped. A prune or a download that finished after that stop does not change it (`lastAppStackAction`).
 */
export function appStackTakesAddressDeploy(
  stack: Pick<AppStackRow, "status" | "appliedRevisionId">,
  last: { readonly kind: string; readonly status: OperationStatus } | undefined,
): boolean {
  if (appStackRoutesFollowAddresses(stack, last)) return true;
  if (last?.kind === "stack.stop") return false;
  if (stack.status !== "failed" && stack.status !== "unknown") return false;
  return last === undefined || isTerminalOperationStatus(last.status);
}

/**
 * ADR-0037: when a change of the routing options reaches the route file. "shortly": the observer rewrites it now, or
 * its own route refresh is under way (it reads the addresses when it runs, and the pass after it sees a change it
 * missed). "at_start": nothing of the stack is published (never installed, or stopped, which withdraws the routes) and
 * the next start publishes the options. null: a route file may be in place that nothing rewrites until the customer
 * acts, so the change is refused rather than shown as active.
 */
export function appStackOptionsApply(
  stack: Pick<AppStackRow, "status" | "appliedRevisionId">,
  last:
    | {
        readonly kind: string;
        readonly status: OperationStatus;
        readonly requestedByUserId: string | null;
        readonly idempotencyKey: string | null;
      }
    | undefined,
): "shortly" | "at_start" | null {
  if (appStackRoutesFollowAddresses(stack, last)) return "shortly";
  if (last !== undefined && !isTerminalOperationStatus(last.status) && appStackRoutesRefresh(last)) return "shortly";
  if (stack.appliedRevisionId === null || stack.status === "stopped") return "at_start";
  return null;
}

/**
 * ADR-0037: removing an address must end its route, so it is accepted only when the refresh queued with it withdraws the
 * name now (the routes follow the addresses), or when nothing is published and no action is open. Not while the panel's
 * own refresh runs (it may have read the address already) nor during a first install. The name stays held until a route
 * file without it is published (issue #112).
 */
export function appStackAddressRemovable(
  stack: Pick<AppStackRow, "status" | "appliedRevisionId" | "appliedRoutesHash">,
  last: { readonly kind: string; readonly status: OperationStatus } | undefined,
): boolean {
  if (appStackRoutesFollowAddresses(stack, last)) return true;
  const idle = last === undefined || isTerminalOperationStatus(last.status);
  return idle && stack.appliedRoutesHash === null && (stack.appliedRevisionId === null || stack.status === "stopped");
}

/** The stored statuses whose shown status is computed from the health of the components; the others are shown as stored. */
export const APP_STACK_STATUSES_SHOWN_FROM_HEALTH: readonly AppStackStatus[] = ["running", "degraded"];

/**
 * The health a component shows (ADR-0035, issue #208). An observation older than five minutes reads `unknown`
 * (`effectiveComponentHealth`), except the `stopped` reading of an application stored as `stopped`: the observer stops
 * reading a stopped application, so no newer reading will come and the old one is still true. Any other reading, and a
 * `stopped` one of an application in any other stored status, keeps the five-minute rule. The time of the last check is
 * not touched here: it stays the stored one.
 */
export function shownComponentHealth(
  stackStatus: AppStackStatus,
  health: AppStackComponentHealth,
  observedAt: Date | null,
  now: Date,
): AppStackComponentHealth {
  if (stackStatus === "stopped" && health === "stopped" && observedAt !== null) return "stopped";
  return effectiveComponentHealth(health, observedAt, now);
}

/**
 * R12 read-time view: a stale or unobserved component of a running|degraded stack reads "unknown".
 *
 * `fromHealth` computes the status from the components whatever the stored status is: the alert judges an application stored
 * `unknown` that no operation holds so (issue #413). Nothing that shows a customer a status passes it.
 */
export function appStackDisplayStatus(input: {
  readonly stack: Pick<AppStackRow, "status" | "appliedRoutesHash">;
  readonly plan: Pick<ApprovedStackPlan, "components" | "ingress"> | null;
  readonly components: readonly Pick<AppStackComponentRow, "componentKey" | "health" | "healthObservedAt">[];
  readonly domainCount: number;
  readonly now: Date;
  readonly fromHealth?: boolean;
}): AppStackStatus {
  const { stack, plan } = input;
  if ((!APP_STACK_STATUSES_SHOWN_FROM_HEALTH.includes(stack.status) && input.fromHealth !== true) || plan === null) return stack.status;
  const rows = new Map(input.components.map((c) => [c.componentKey, c]));
  const health = new Map<string, AppStackComponentHealth>();
  for (const c of plan.components) {
    const row = rows.get(c.key);
    health.set(c.key, row ? effectiveComponentHealth(row.health, row.healthObservedAt, input.now) : "unknown");
  }
  if ([...health.values()].includes("unknown")) return "unknown";
  return appStackAggregate({ plan, health, domainCount: input.domainCount, routesPublished: stack.appliedRoutesHash !== null });
}

export type AppStackRecoveryVerdict = {
  readonly outcome: "succeeded" | "failed";
  readonly stackStatus: "running" | "degraded" | "stopped" | "failed" | "deleted" | "delete_failed";
  /** true: set applied_revision_id = target revision. */
  readonly applied: boolean;
  /** [] for delete. */
  readonly health: HealthRow[];
  readonly problem: "OPERATION_INTERRUPTED" | null;
};

/** Settles an `unknown` operation from one status read (arch-runtime §2.4). */
export function appStackRecoveryVerdict(input: {
  readonly kind: AppStackOperationKind;
  /** Deploy kinds: the deployment's revision plan; lifecycle: applied ?? desired; null when none. */
  readonly plan: ApprovedStackPlan | null;
  /** Deploy kinds: the applied revision's plan, if any. */
  readonly previous?: ApprovedStackPlan | null;
  readonly observed: ObservedAppStack;
  readonly domainCount: number;
  /** Delete: some volume has retention_policy 'destroy'. */
  readonly destroyVolumes: boolean;
  /** The operation never began its first change (a step still pending): a recreation seen running was not replaced. */
  readonly untouched?: boolean;
}): AppStackRecoveryVerdict {
  const { kind, plan, observed } = input;
  if (kind === "stack.delete") {
    const gone =
      observed.components.length === 0 &&
      !observed.networks.internal &&
      !observed.networks.edge &&
      !observed.routes.published &&
      (!input.destroyVolumes || observed.volumes.length === 0);
    return gone
      ? { outcome: "succeeded", stackStatus: "deleted", applied: false, health: [], problem: null }
      : { outcome: "failed", stackStatus: "delete_failed", applied: false, health: [], problem: "OPERATION_INTERRUPTED" };
  }
  if (plan === null) {
    return kind === "stack.stop"
      ? { outcome: "succeeded", stackStatus: "stopped", applied: false, health: [], problem: null }
      : { outcome: "failed", stackStatus: "failed", applied: false, health: [], problem: "OPERATION_INTERRUPTED" };
  }
  if (kind === "stack.stop") {
    const health = appStackHealthRows(plan, observed, "observer");
    const active = plan.components.some((c) => {
      const state = appStackObservedComponent(observed, c.key)?.state;
      return state === "running" || state === "restarting";
    });
    return active
      ? { outcome: "failed", stackStatus: "degraded", applied: false, health, problem: "OPERATION_INTERRUPTED" }
      : { outcome: "succeeded", stackStatus: "stopped", applied: false, health, problem: null };
  }
  const matches = (p: ApprovedStackPlan) =>
    p.components.every((c) => appStackObservedComponent(observed, c.key)?.componentHash === computeAppStackComponentHash(p, c.key));
  const health = appStackHealthRows(plan, observed, "final");
  if (!matches(plan)) {
    const { previous } = input;
    if (!previous || !matches(previous)) return { outcome: "failed", stackStatus: "failed", applied: false, health, problem: "OPERATION_INTERRUPTED" };
    // No component whose hash changed replaced the applied one: settled like a pre-flight failure. A container
    // replaced only for its body version carries the applied hash too and counts as the applied one's, running or not.
    const before = appStackHealthRows(previous, observed, "observer");
    const stackStatus = appStackAggregate({
      plan: previous,
      health: new Map(before.map((h) => [h.componentKey, h.health])),
      domainCount: input.domainCount,
      routesPublished: observed.routes.published,
    });
    return { outcome: "failed", stackStatus, applied: false, health: before, problem: "OPERATION_INTERRUPTED" };
  }
  const aggregate = appStackAggregate({
    plan,
    health: new Map(health.map((h) => [h.componentKey, h.health])),
    domainCount: input.domainCount,
    routesPublished: observed.routes.published,
  });
  if (kind === "stack.recreate_component") {
    // A replaced container is created and not running until the start step: one seen running before that step began was
    // never replaced, and what runs is shown as it is. No revision is applied by a recreation (#352).
    return aggregate === "failed" || input.untouched === true
      ? { outcome: "failed", stackStatus: aggregate, applied: false, health, problem: "OPERATION_INTERRUPTED" }
      : { outcome: "succeeded", stackStatus: aggregate, applied: false, health, problem: null };
  }
  return aggregate === "failed"
    ? { outcome: "failed", stackStatus: "failed", applied: true, health, problem: "OPERATION_INTERRUPTED" }
    : { outcome: "succeeded", stackStatus: aggregate, applied: true, health, problem: null };
}

/** The status a settle may write: wanted when allowed (or unchanged), "failed" from queued, else null (leave it). */
export function appStackSettleTarget(current: AppStackStatus, wanted: AppStackStatus): AppStackStatus | null {
  if (current === wanted || canTransitionAppStack(current, wanted)) return wanted;
  return current === "queued" ? "failed" : null;
}
