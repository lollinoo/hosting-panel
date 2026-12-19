import { Inject, Injectable, Optional } from "@nestjs/common";
import {
  APP_IMAGE_ALLOWLIST,
  APP_STACK_SECRET_CONTENT_MAX_CHARS,
  AppStackOperationPayloadSchema,
  ApprovedStackPlanSchema,
  StoredStackPlanSchema,
  appStackComponentSecretRefs,
  appStackPlanEnvironmentSecretRefs,
  appStackPlanImageProblems,
  appStackPlanSecretRefs,
  isPrivateWireguardIpv4,
  type AppStackSecretFileContent,
  type AppStackStatus,
  type AppStackStepKey,
  type AppStackUpstreamBind,
  type ApprovedStackPlan,
} from "@hosting-panel/contracts";
import {
  allocateHostUpstreamPort,
  and,
  AppStackSecretError,
  appStackDeployments,
  eq,
  findRegistryLoginForImage,
  getAppStack,
  getAppStackDeployment,
  getAppStackRevision,
  hosts,
  listAppStackComponents,
  listAppStackDomains,
  listAppStackVolumes,
  listWorkloadReplicas,
  readAppStackSecretFiles,
  recordAppStackComponentHealthTransactional,
  releaseHostUpstreamPortsForWorkload,
  renewOperationLease,
  setAppStackVolumeStatusTransactional,
  transitionAppStackTransactional,
  updateAppStackDeploymentTransactional,
  updateAppStackDomainState,
  updateOperationStepTransactional,
  workloadReplicas,
  type AppStackRow,
  type DatabaseClient,
  type HostingPanelDatabase,
  type operations,
} from "@hosting-panel/database";
import { isStackExecutor, type DockerExecutorPort, type StackExecutorPort } from "@hosting-panel/executor-contracts";
import { computeAppStackComponentHash, verifyAppStackPlanHash } from "@hosting-panel/hosting-domain";
import type { AppTemplateValidationOptions } from "@hosting-panel/policy-engine";
import { APP_TEMPLATE_VALIDATION_OPTIONS_TOKEN } from "../app-templates/app-template-validation-options.js";
import { ControlPlaneError } from "../common/control-plane.error.js";
import { EdgeRouteReconcilerService } from "../edge/edge-route-reconciler.service.js";
import { stackFencingWorkloadId } from "../ha/ha-helpers.js";
import { ManagedServicesService } from "../ha/managed-services.service.js";
import { TenantBackupKeysService } from "../ha/tenant-backup-keys.service.js";
import { NodeRouterService, type ResolvedSiteExecutor } from "../nodes/node-router.service.js";
import type { RecoveryOutcome, RecoveryReadBound } from "../runtime/recovery-read-bound.js";
import { isAmbiguousFailure } from "../runtime/site-provisioner.js";
import { CONTROL_PLANE_CONFIG_TOKEN, DATABASE_CLIENT_TOKEN, DOCKER_EXECUTOR_TOKEN, type ControlPlaneRuntimeConfig } from "../tokens.js";
import { discardAppStackArchives } from "./app-stack-archive-discard.js";
import { AppStackBackupRuntime, isAppStackBackupKind } from "./app-stack-backup-runtime.js";
import { readAppStackStatus } from "./app-stack-health-commands.js";
import { AppStackLinksApplier } from "./app-stack-links-applier.js";
import { recoverAppStackOperation } from "./app-stack-recovery.js";
import {
  APP_STACK_FAILURE,
  APP_STACK_HEALTH_BUDGET_MS,
  APP_STACK_HEALTH_POLL_MS,
  APP_STACK_NO_ADDRESS_TEXT,
  APP_STACK_START_INCOMPLETE_TEXT,
  APP_STACK_STEP_DONE_TEXT,
  APP_STACK_STEP_LEASE_MS,
  APP_STACK_STEP_NOT_NEEDED_TEXT,
  APP_STACK_STEP_RUNNING_TEXT,
  APP_STACK_UNCERTAIN_TEXT,
  appStackAddressesHash,
  appStackAggregate,
  appStackCheckNotRun,
  appStackComponentReady,
  appStackCreateRefusedBeforeChange,
  appStackEssentialKeys,
  appStackFailureOf,
  appStackHealthRows,
  appStackObservedComponent,
  appStackProblemOf,
  appStackReplacedComponents,
  appStackRestartSet,
  appStackRoutePlanKeeping,
  appStackRoutesHash,
  appStackRoutesRefresh,
  type AppStackRuntimeProblem,
  type HealthRow,
  type ObservedAppStack,
} from "./app-stack-runtime-policy.js";
import { parkAppStackOperationUnknown, settleAppStackOperation, type AppStackSettlement } from "./app-stack-settle.js";

// Worker side of the seven stack kinds (ADR-0035): each step is one short idempotent executor call, readiness is polled
// with GET reads under a renewed lease, secrets are decrypted just before each start call and handed only to it.
// A definite failure settles the operation in one transaction; an ambiguous one parks it unknown with its lock.

type OperationRow = typeof operations.$inferSelect;
type HealthRows = HealthRow[];
type DomainRows = Awaited<ReturnType<typeof listAppStackDomains>>;
const ROUTES_NOT_NEEDED: readonly AppStackStepKey[] = ["reserve", "pull", "prepare", "create", "start", "health"];

export const APP_STACK_RUNTIME_CLOCK = Symbol.for("hosting-panel.api.appStackRuntimeClock");
export interface AppStackRuntimeClock {
  now(): number;
  sleep(ms: number): Promise<void>;
}
export const SYSTEM_APP_STACK_CLOCK: AppStackRuntimeClock = Object.freeze({
  now: () => Date.now(),
  sleep: (ms: number) =>
    new Promise<void>((resolve) => {
      setTimeout(resolve, ms).unref();
    }),
});
export interface AppStackRuntimeDeps {
  readonly db: HostingPanelDatabase;
  readonly executor: DockerExecutorPort;
  readonly config: ControlPlaneRuntimeConfig;
  readonly clock: AppStackRuntimeClock;
  /** The checks a template source passes today, for the command of a health check (issue #45); none: the code allowlist. */
  readonly validation?: AppTemplateValidationOptions;
  readonly nodeRouter?: NodeRouterService;
  readonly tenantBackupKeys?: TenantBackupKeysService;
  readonly edgeRouteReconciler?: EdgeRouteReconcilerService;
  readonly managedServices?: ManagedServicesService;
}

const REMOTE_HOST_UNAVAILABLE_MESSAGE =
  "The server hosting this resource is temporarily unavailable. Try again in a moment.";

/** The stack port on a specific executor when usable. */
export function stackPortForExecutor(
  executor: DockerExecutorPort,
  config: Pick<ControlPlaneRuntimeConfig, "runtimeBackend">,
): StackExecutorPort | null {
  return isStackExecutor(executor) && executor.isRuntimeAvailable && config.runtimeBackend !== "disabled" ? executor : null;
}

/** The stack port when usable: isStackExecutor(executor) && executor.isRuntimeAvailable && config.runtimeBackend !== "disabled". */
export function appStackPort(deps: AppStackRuntimeDeps): StackExecutorPort | null {
  return stackPortForExecutor(deps.executor, deps.config);
}

/**
 * Resolves the target host's executor for an app stack operation, falling back to `fallbackHostId` (e.g.
 * `operations.targetHostId`) when the stack row cannot resolve a host, or the local executor when `nodeRouter` is absent.
 */
export async function resolveAppStackExecutor(
  deps: Pick<AppStackRuntimeDeps, "executor" | "nodeRouter">,
  stackId: string,
  fallbackHostId?: string | null,
  options?: { readonly requireAvailable?: boolean },
): Promise<ResolvedSiteExecutor> {
  if (!deps.nodeRouter) {
    return { hostId: fallbackHostId ?? null, isRemote: false, executor: deps.executor };
  }
  const resolved = await deps.nodeRouter.getExecutorForAppStack(stackId, options);
  if (resolved.hostId === null && fallbackHostId) {
    return deps.nodeRouter.resolveHostExecutor(fallbackHostId, options);
  }
  return resolved;
}

/**
 * The revision's plan when it parses and names this stack, this revision and its own hash; else null. `reading`: the whole
 * rule ("approved", for everything that runs or reaches the executor) or the stored one ("stored", issue #248), which
 * does not refuse the mark of a platform feature in a plan stored before that rule: only for a plan that is compared
 * and shown, never sent (ADR-0041).
 */
export async function readAppStackPlan(
  db: HostingPanelDatabase,
  ref: { readonly stackId: string; readonly organizationId: string },
  revisionId: string | null,
  reading: "approved" | "stored" = "approved",
): Promise<ApprovedStackPlan | null> {
  if (revisionId === null) return null;
  const revision = await getAppStackRevision(db, { ...ref, revisionId });
  const parsed = (reading === "stored" ? StoredStackPlanSchema : ApprovedStackPlanSchema).safeParse(revision?.plan);
  if (!revision || !parsed.success) return null;
  const plan = parsed.data;
  const own =
    plan.stackId === ref.stackId &&
    plan.organizationId === ref.organizationId &&
    plan.revisionId === revision.id &&
    plan.planHash === revision.planHash &&
    verifyAppStackPlanHash(plan);
  return own ? plan : null;
}

/** What the executor's stop and remove take to go in the applied plan's order (#100): an upgrade keeps the position
 *  label of a component it does not replace, so the labels alone can stop a database before what uses it. Only when the
 *  installed version is the one asked for: after an upgrade that failed past create, or stayed unknown, the containers
 *  may be the asked-for version's, which the applied plan does not name, and the labels serve better. Nothing either
 *  when no revision was applied or the applied plan cannot be read: the executor then goes by the labels, as before.
 *  `plan` is the applied plan; the one place that decides, so every caller sends or withholds it alike. */
export function appStackStopOrder(
  stack: { readonly appliedRevisionId: string | null; readonly desiredRevisionId: string | null },
  plan: ApprovedStackPlan | null,
): { order?: string[] } {
  const installedIsAsked = stack.appliedRevisionId !== null && stack.appliedRevisionId === stack.desiredRevisionId;
  return installedIsAsked && plan !== null ? { order: plan.components.map((c) => c.key) } : {};
}

/** A refusal of the handler itself (plan invalid, secret missing, runtime unavailable, health timeout). */
class AppStackStepRefusal extends Error {
  public constructor(
    public readonly problem: AppStackRuntimeProblem,
    public readonly options?: { readonly remoteOffline?: boolean },
  ) {
    super(problem);
  }
}

interface StackContext {
  readonly op: OperationRow;
  readonly ref: { readonly stackId: string; readonly organizationId: string };
  readonly deploymentId: string;
  readonly revisionId: string | null;
  readonly executor: DockerExecutorPort;
  readonly hostId: string | null;
  readonly isRemote: boolean;
  readonly port: StackExecutorPort | null;
  /** `stack.recreate_component` only: the one component to replace (#352). */
  readonly recreate: string | undefined;
  current: AppStackStepKey;
  /** Rows of the latest readiness poll. */
  lastHealth?: HealthRows;
}

/** What a failing deploy/start needs to settle, filled as the steps go. */
interface RolloutState {
  stack: AppStackRow | null;
  plan: ApprovedStackPlan | null;
  previous: ApprovedStackPlan | null;
  /** Components the create step created or replaced; null until it succeeded. */
  created: readonly string[] | null;
  /** The executor was asked to create: set on the line before the call, so an answer that never came still counts. */
  createAsked: boolean;
  /** The executor refused the create and said it had removed and created nothing (#111). Read from that refusal only. */
  createRefusedBeforeChange: boolean;
}

function overlayManagedServiceSecrets(
  entries: readonly AppStackSecretFileContent[],
  managedServiceSecrets: Readonly<Record<string, string>>,
): AppStackSecretFileContent[] {
  if (Object.keys(managedServiceSecrets).length === 0) {
    return [...entries];
  }
  return entries.map((entry) => {
    const override =
      managedServiceSecrets[entry.parameterKey] ??
      managedServiceSecrets[entry.parameterKey.toUpperCase()];
    if (
      override !== undefined &&
      override.length > 0 &&
      override.length <= APP_STACK_SECRET_CONTENT_MAX_CHARS
    ) {
      return { ...entry, content: override };
    }
    return entry;
  });
}

const healthMap = (rows: HealthRows) => new Map(rows.map((h) => [h.componentKey, h.health]));

@Injectable()
export class AppStackRuntime {
  readonly #deps: AppStackRuntimeDeps;
  readonly #links: AppStackLinksApplier;
  readonly #backups: AppStackBackupRuntime;

  public constructor(
    @Inject(DATABASE_CLIENT_TOKEN) dbClient: DatabaseClient,
    @Inject(DOCKER_EXECUTOR_TOKEN) executor: DockerExecutorPort,
    @Inject(CONTROL_PLANE_CONFIG_TOKEN) config: ControlPlaneRuntimeConfig,
    @Optional() @Inject(APP_STACK_RUNTIME_CLOCK) clock?: AppStackRuntimeClock,
    @Optional() @Inject(AppStackLinksApplier) links?: AppStackLinksApplier,
    @Optional() @Inject(APP_TEMPLATE_VALIDATION_OPTIONS_TOKEN) validation?: AppTemplateValidationOptions,
    @Optional() @Inject(NodeRouterService) nodeRouter?: NodeRouterService,
    @Optional() @Inject(TenantBackupKeysService) tenantBackupKeys?: TenantBackupKeysService,
    @Optional() @Inject(EdgeRouteReconcilerService) edgeRouteReconciler?: EdgeRouteReconcilerService,
    @Optional() @Inject(ManagedServicesService) managedServices?: ManagedServicesService,
  ) {
    this.#deps = {
      db: dbClient.db,
      executor,
      config,
      clock: clock ?? SYSTEM_APP_STACK_CLOCK,
      ...(validation ? { validation } : {}),
      ...(nodeRouter ? { nodeRouter } : {}),
      ...(tenantBackupKeys ? { tenantBackupKeys } : {}),
      ...(edgeRouteReconciler ? { edgeRouteReconciler } : {}),
      ...(managedServices ? { managedServices } : {}),
    };
    this.#links = links ?? new AppStackLinksApplier(dbClient, executor, config, nodeRouter);
    this.#backups = new AppStackBackupRuntime(this.#deps);
  }

  /** Worker dispatch for every kind of the stack lane. Throws to fail. */
  public async apply(op: OperationRow, payload: Readonly<Record<string, unknown>>): Promise<void> {
    // Backups have their own payload and no deployment row (ADR-0038).
    if (isAppStackBackupKind(op.kind)) return this.#backups.apply(op);
    const parsed = AppStackOperationPayloadSchema.safeParse(payload);
    // A recreation without the component it names is as unusable as a payload that does not parse.
    if (!parsed.success || parsed.data.stackId !== op.resourceId || (op.kind === "stack.recreate_component" && parsed.data.componentKey === undefined)) {
      const failure = APP_STACK_FAILURE.STACK_TEMPLATE_INVALID;
      const { db } = this.#deps;
      // The deployment is found from the operation, as recovery does, so it is closed too.
      await db
        .select({ id: appStackDeployments.id })
        .from(appStackDeployments)
        .where(and(eq(appStackDeployments.operationId, op.id), eq(appStackDeployments.organizationId, op.organizationId)))
        .then(([deployment]) =>
          settleAppStackOperation(db, op, deployment?.id ?? null, {
            outcome: "failed",
            problem: "STACK_TEMPLATE_INVALID",
            stackStatus: op.kind === "stack.delete" ? "delete_failed" : "failed",
            failedStep: "validate",
          }),
        )
        .catch(() => undefined);
      throw new ControlPlaneError(failure.code, failure.text);
    }
    let resolved: ResolvedSiteExecutor;
    try {
      resolved = await resolveAppStackExecutor(this.#deps, op.resourceId, op.targetHostId, {
        requireAvailable: false,
      });
    } catch (err) {
      const ref = { stackId: op.resourceId, organizationId: op.organizationId };
      const isDeploy = op.kind === "stack.deploy" || op.kind === "stack.upgrade" || op.kind === "stack.rollback";
      const [stack, replaced] = await Promise.all([
        getAppStack(this.#deps.db, ref).catch(() => null),
        getAppStackDeployment(this.#deps.db, {
          organizationId: op.organizationId,
          deploymentId: parsed.data.deploymentId,
        }).catch(() => null),
      ]);
      const preserveStopped =
        stack?.status === "stopped" ||
        (replaced?.replacedStatus === "stopped" &&
          (op.kind === "stack.start" || (isDeploy && stack?.appliedRevisionId != null)));
      const stackStatus: AppStackStatus =
        op.kind === "stack.delete"
          ? "delete_failed"
          : preserveStopped
            ? "stopped"
            : "failed";
      const restoreReplaced = op.kind === "stack.upgrade" || op.kind === "stack.rollback";
      await settleAppStackOperation(this.#deps.db, op, parsed.data.deploymentId, {
        outcome: "failed",
        problem: "DOCKER_ENGINE_UNAVAILABLE",
        stackStatus,
        failedStep: "validate",
        ...(restoreReplaced ? { restoreReplaced: true } : {}),
      }).catch(() => undefined);
      if (err instanceof ControlPlaneError) {
        throw err;
      }
      const errCode =
        typeof err === "object" && err !== null && "code" in err
          ? (err as { code?: unknown }).code
          : undefined;
      if (errCode === "NODE_TUNNEL_OFFLINE") {
        throw new ControlPlaneError("NODE_TUNNEL_OFFLINE", REMOTE_HOST_UNAVAILABLE_MESSAGE, {
          retryable: true,
        });
      }
      if (errCode === "NODE_ENROLLMENT_INVALID") {
        throw new ControlPlaneError(
          "NODE_ENROLLMENT_INVALID",
          "The server hosting this resource is no longer enrolled.",
        );
      }
      throw err;
    }
    const ctx: StackContext = {
      op,
      ref: { stackId: op.resourceId, organizationId: op.organizationId },
      deploymentId: parsed.data.deploymentId,
      revisionId: parsed.data.revisionId,
      executor: resolved.executor,
      hostId: resolved.hostId,
      isRemote: resolved.isRemote,
      port: stackPortForExecutor(resolved.executor, this.#deps.config),
      recreate: op.kind === "stack.recreate_component" ? parsed.data.componentKey : undefined,
      current: "validate",
    };
    switch (op.kind) {
      case "stack.deploy":
        if (appStackRoutesRefresh(op)) return this.#routes(ctx);
        return this.#rollout(ctx, null);
      case "stack.upgrade":
      case "stack.rollback":
        return this.#rollout(ctx, null);
      case "stack.start":
        return this.#rollout(ctx, false);
      case "stack.restart":
        return this.#rollout(ctx, true);
      case "stack.recreate_component":
        return this.#rollout(ctx, false);
      case "stack.stop":
        return this.#stop(ctx);
      case "stack.delete":
        return this.#delete(ctx);
      default:
        throw new ControlPlaneError("NOT_SUPPORTED", "This action is not available.");
    }
  }

  /** Worker recovery for an `unknown` stack operation; read-only. `reads` bounds a read that keeps failing (issue #183). */
  public recover(op: OperationRow, reads?: RecoveryReadBound): Promise<RecoveryOutcome> {
    if (isAppStackBackupKind(op.kind)) return this.#backups.recover(op, reads);
    return recoverAppStackOperation(this.#deps, op, reads);
  }

  #now(): Date {
    return new Date(this.#deps.clock.now());
  }

  #renew(ctx: StackContext): Promise<void> {
    return renewOperationLease(this.#deps.db, ctx.op.id, APP_STACK_STEP_LEASE_MS);
  }

  async #step<T>(
    ctx: StackContext,
    key: AppStackStepKey,
    work: () => Promise<T>,
    doneText: string | ((result: T) => string) = APP_STACK_STEP_DONE_TEXT[key],
  ): Promise<T> {
    ctx.current = key;
    await this.#renew(ctx);
    await updateOperationStepTransactional(this.#deps.db, ctx.op.id, key, "running", APP_STACK_STEP_RUNNING_TEXT);
    const result = await work();
    await updateOperationStepTransactional(this.#deps.db, ctx.op.id, key, "succeeded", typeof doneText === "function" ? doneText(result) : doneText);
    return result;
  }

  /** One status read under a renewed lease; any error is null. `plan` is the one whose health is judged (its commands go with the read). */
  async #status(ctx: StackContext, plan: ApprovedStackPlan | null): Promise<ObservedAppStack | null> {
    if (!ctx.port) return null;
    try {
      await this.#renew(ctx);
      return await readAppStackStatus(this.#deps, ctx.port, ctx.ref, plan);
    } catch {
      return null;
    }
  }

  /**
   * A readiness poll: one status read whose component health is recorded. A failed read is null. `byOperation` says whether
   * the reading belongs to an operation that begins a new period of the application (a deploy, a start, a stop...): it then
   * starts no trouble and clears the one stored (issue #361). The observer's route refresh changes nothing about the
   * application, so what it reads is a reading between operations and passes false.
   */
  async #poll(ctx: StackContext, plan: ApprovedStackPlan, phase: "waiting" | "final", byOperation: boolean): Promise<ObservedAppStack | null> {
    const observed = await this.#status(ctx, plan);
    if (!observed) return null;
    ctx.lastHealth = appStackHealthRows(plan, observed, phase);
    await recordAppStackComponentHealthTransactional(this.#deps.db, { ...ctx.ref, observedAt: this.#now(), byOperation, components: ctx.lastHealth });
    return observed;
  }

  /** The components stored unhealthy, read before a status read of the runtime records over them (what the observer judged, #377). */
  async #storedUnhealthy(ctx: StackContext): Promise<ReadonlySet<string>> {
    const rows = await listAppStackComponents(this.#deps.db, ctx.ref);
    return new Set(rows.filter((c) => c.health === "unhealthy").map((c) => c.componentKey));
  }

  #portUnavailable(ctx: StackContext): AppStackStepRefusal {
    if (ctx.isRemote && !ctx.executor.isRuntimeAvailable) {
      return new AppStackStepRefusal("DOCKER_ENGINE_UNAVAILABLE", { remoteOffline: true });
    }
    return new AppStackStepRefusal("STACK_UNSUPPORTED_FEATURE");
  }

  /** The certificate report is a POST that only reads: its failure is never in doubt. */
  async #acmeEnabled(ctx: StackContext, domains: DomainRows): Promise<boolean> {
    const nowMs = this.#deps.clock.now();
    const hasUsableCert =
      ctx.isRemote &&
      domains.some((d) => d.certStatus === "active" && d.certExpiresAt !== null && d.certExpiresAt.getTime() > nowMs);
    try {
      const since = new Date(nowMs - 10 * 60_000).toISOString();
      return (await ctx.executor.getCertificateStatus({ failuresSince: since })).acmeEnabled || hasUsableCert;
    } catch (err) {
      const code = typeof err === "object" && err !== null && "code" in err ? (err as { code?: unknown }).code : undefined;
      if (code === "NODE_TUNNEL_OFFLINE") {
        throw new ControlPlaneError("NODE_TUNNEL_OFFLINE", REMOTE_HOST_UNAVAILABLE_MESSAGE, {
          retryable: true,
        });
      }
      throw new ControlPlaneError("DOCKER_ENGINE_UNAVAILABLE", APP_STACK_FAILURE.DOCKER_ENGINE_UNAVAILABLE.text);
    }
  }

  async #guard(ctx: StackContext, body: () => Promise<void>, onDefinite: (problem: AppStackRuntimeProblem) => Promise<unknown>): Promise<void> {
    try {
      await body();
    } catch (err) {
      if (!isAmbiguousFailure(err)) {
        const problem = err instanceof AppStackStepRefusal ? err.problem : appStackProblemOf(err);
        const cleanupError = await onDefinite(problem).then(
          () => null,
          (e: unknown) => e,
        );
        // The refusal is told only when the settle closed the deployment and the operation as failed. A settle that failed
        // for any reason leaves them open and the application busy, and nothing says whether a change was made: the
        // operation is parked unknown, and its recovery reads the executor, then settles (an upgrade or a rollback whose
        // create step never started is taken back there).
        if (cleanupError === null) {
          const isRemoteOffline =
            (err instanceof AppStackStepRefusal && err.options?.remoteOffline === true) ||
            (typeof err === "object" && err !== null && (err as { code?: unknown }).code === "NODE_TUNNEL_OFFLINE");
          if (isRemoteOffline) {
            throw new ControlPlaneError("NODE_TUNNEL_OFFLINE", REMOTE_HOST_UNAVAILABLE_MESSAGE, {
              retryable: true,
            });
          }
          const failure = appStackFailureOf(problem, ctx.op.kind, ctx.current);
          throw new ControlPlaneError(failure.code, failure.text);
        }
      }
      await parkAppStackOperationUnknown(this.#deps.db, ctx.op, ctx.deploymentId);
      throw new ControlPlaneError("OPERATION_AMBIGUOUS", APP_STACK_UNCERTAIN_TEXT);
    }
  }

  /** The live stack; the deployment moves to running (a first deploy also moves the stack queued → deploying). */
  async #begin(ctx: StackContext, deploy: boolean, st?: RolloutState): Promise<AppStackRow> {
    const stack = await getAppStack(this.#deps.db, ctx.ref);
    if (!stack) throw new AppStackStepRefusal("STACK_TEMPLATE_INVALID");
    // Known before the write below, so a failure of that write still settles from what the stack was.
    if (st) st.stack = stack;
    await this.#deps.db.transaction(async (tx) => {
      if (deploy && stack.status === "queued") await transitionAppStackTransactional(tx, { ...ctx.ref, to: "deploying" });
      await updateAppStackDeploymentTransactional(tx, {
        ...ctx.ref,
        deploymentId: ctx.deploymentId,
        deploymentStatus: "running",
        problem: null,
        stackStatus: null,
      });
    });
    return stack;
  }

  #planOf(ctx: StackContext, revisionId: string | null, reading: "approved" | "stored" = "approved"): Promise<ApprovedStackPlan | null> {
    return readAppStackPlan(this.#deps.db, ctx.ref, revisionId, reading);
  }

  /** The pinned (parameterKey, version) pairs of the plan, decrypted: the ones delivered as files and, in a version 2
   *  plan, the ones the executor writes into a component's environment (ADR-0036). */
  async #secretFiles(ctx: StackContext, plan: ApprovedStackPlan) {
    try {
      return await readAppStackSecretFiles(this.#deps.db, {
        ...ctx.ref,
        masterKey: this.#deps.config.secretsMasterKey,
        refs: appStackPlanSecretRefs(plan),
      });
    } catch (err) {
      if (err instanceof AppStackSecretError && err.code === "SECRET_MISSING") throw new AppStackStepRefusal("STACK_SECRET_MISSING");
      throw err;
    }
  }

  async #validate(ctx: StackContext, st: RolloutState, deploy: boolean): Promise<void> {
    st.stack = await this.#begin(ctx, deploy, st);
    // The plan that runs is only compared with the new one (what to replace, restart or remove) and shown as health: no
    // call sends it to the executor (`#status` sends the ids of the stack), so it is read as stored, and a plan the whole
    // rule refuses (the mark of a platform feature, issue #135) is still the one the deploy replaces (issue #248). The
    // plan that is sent stays on the whole rule.
    if (deploy) st.previous = await this.#planOf(ctx, st.stack.appliedRevisionId, "stored");
    st.plan = await this.#planOf(
      ctx,
      deploy ? (ctx.revisionId ?? st.stack.desiredRevisionId) : (st.stack.appliedRevisionId ?? st.stack.desiredRevisionId),
    );
    if (!st.plan) throw new AppStackStepRefusal("STACK_TEMPLATE_INVALID");
    // A recreation replaces a container of what is installed: nothing applied, or no such component in it, is no request.
    if (ctx.recreate !== undefined && (st.stack.appliedRevisionId === null || !st.plan.components.some((c) => c.key === ctx.recreate))) {
      throw new AppStackStepRefusal("STACK_TEMPLATE_INVALID");
    }
    if (appStackPlanImageProblems(st.plan, APP_IMAGE_ALLOWLIST).length > 0) throw new AppStackStepRefusal("STACK_IMAGE_NOT_ALLOWED");
    if (!ctx.port) throw this.#portUnavailable(ctx);
    await this.#secretFiles(ctx, st.plan);
  }

  /** stack.deploy|upgrade|rollback (restart null), stack.start (false), stack.restart (true), stack.recreate_component (false). */
  async #rollout(ctx: StackContext, restart: boolean | null): Promise<void> {
    const { db, clock } = this.#deps;
    const deploy = restart === null;
    const { recreate } = ctx;
    const st: RolloutState = { stack: null, plan: null, previous: null, created: null, createAsked: false, createRefusedBeforeChange: false };
    // A container the create made or replaced is a new one, so the size measured in the old one is not kept (#352, #357).
    // A recreation names its component before the create answers: a create that failed halfway may have replaced it.
    const forgotten = () => {
      const componentKeys = recreate !== undefined ? [recreate] : (st.created ?? []);
      return componentKeys.length === 0 ? {} : { clearedWritable: { observedAt: this.#now(), componentKeys } };
    };
    const body = async () => {
      await this.#step(ctx, "validate", () => this.#validate(ctx, st, deploy));
      const stack = st.stack!;
      const plan = st.plan!;
      const port = ctx.port!;
      // Resolve bound service credentials strictly in memory for container IPC; never persist in plan/outbox/audit/logs.
      const managedServiceSecrets =
        (await this.#deps.managedServices?.resolveAppStackBoundServiceEnv(stack.id)) ?? {};
      if (deploy) {
        await this.#step(ctx, "reserve", async () => undefined);
        await this.#step(ctx, "pull", async () => {
          for (const image of new Set(plan.components.map((c) => c.image))) {
            await this.#renew(ctx);
            // ADR-0036 §8.12: the login of the registry host of this image, read now, rides in this one request only. A login
            // that cannot be read fails the step like any other pull error: the closed text, nothing of the login.
            const login = await findRegistryLoginForImage(db, this.#deps.config.secretsMasterKey, image);
            await port.pullAppStackImage(login === null ? { plan, image } : { plan, image, registryAuth: login });
          }
        });
        await this.#step(ctx, "prepare", async () => {
          const prepared = await port.prepareAppStack({ plan });
          await setAppStackVolumeStatusTransactional(db, { ...ctx.ref, volumeKeys: prepared.volumes.map((v) => v.volumeKey), status: "present" });
        });
      }
      // A recreation has no reserve, pull or prepare: the image is there or the executor refuses, and the volumes stay.
      if (deploy || recreate !== undefined) {
        await this.#step(ctx, "create", async () => {
          // Only a plan with environment secrets carries values to the creation, and only those: a version 1 request
          // stays the one it was.
          const wanted = appStackPlanEnvironmentSecretRefs(plan);
          const secretContents =
            wanted.length === 0
              ? []
              : overlayManagedServiceSecrets(
                  (await this.#secretFiles(ctx, plan)).filter((f) =>
                    wanted.some((w) => w.parameterKey === f.parameterKey && w.version === f.version),
                  ),
                  managedServiceSecrets,
                );
          let upstreamBindings: AppStackUpstreamBind[] | undefined;
          if (plan.ingress.length > 0 && ctx.hostId) {
            const [host] = await db
              .select({ id: hosts.id, wireguardIp: hosts.wireguardIp })
              .from(hosts)
              .where(eq(hosts.id, ctx.hostId))
              .limit(1);
            if (host?.wireguardIp && isPrivateWireguardIpv4(host.wireguardIp)) {
              upstreamBindings = [];
              for (const entry of plan.ingress) {
                const portRow = await allocateHostUpstreamPort(db, {
                  hostId: host.id,
                  workloadKind: "app_stack",
                  workloadId: ctx.ref.stackId,
                  componentKey: entry.componentKey,
                  internalPort: entry.port,
                });
                upstreamBindings.push({
                  componentKey: entry.componentKey,
                  containerPort: entry.port,
                  wireguardIp: host.wireguardIp,
                  publishedPort: portRow.publishedPort,
                });
              }
            }
          }
          // Set only after pre-flight port allocation succeeds so a pre-flight failure keeps a running stack untouched.
          st.createAsked = true;
          let result;
          try {
            result = await port.createAppStackComponents({
              plan,
              ...(wanted.length === 0 ? {} : { secretContents }),
              ...(recreate === undefined ? {} : { recreate }),
              ...(upstreamBindings && upstreamBindings.length > 0 ? { upstreamBindings } : {}),
            });
          } catch (err) {
            st.createRefusedBeforeChange = appStackCreateRefusedBeforeChange(err);
            throw err;
          }
          st.created = result.components.filter((c) => c.outcome !== "unchanged").map((c) => c.componentKey);
        });
      }

      const deadline = clock.now() + APP_STACK_HEALTH_BUDGET_MS;
      const readyWithin = async (ready: (observed: ObservedAppStack) => boolean): Promise<boolean> => {
        for (;;) {
          const observed = await this.#poll(ctx, plan, "waiting", true);
          if (observed && ready(observed)) return true;
          if (clock.now() >= deadline) return false;
          await clock.sleep(APP_STACK_HEALTH_POLL_MS);
        }
      };
      // The components that are restarted rather than started: all of them for a restart, the dependents of what changed for a deploy.
      // A recreation restarts what depends on the replaced component, whatever the executor reported (#352).
      const again = deploy
        ? st.previous === null ? [] : appStackRestartSet(plan, st.created ?? [])
        : recreate !== undefined
          ? appStackRestartSet(plan, [recreate])
          : restart ? plan.components.map((c) => c.key) : [];
      // The components the start step did not reach inside the budget: the ones whose dependencies never got ready.
      const skipped = await this.#step(
        ctx,
        "start",
        async () => {
          // Private links to databases (ADR-0039) are in place before anything starts; none of them can fail this step.
          await this.#renew(ctx);
          await this.#links.rollout(stack, plan.components);
          const files = overlayManagedServiceSecrets(await this.#secretFiles(ctx, plan), managedServiceSecrets);
          const mine = (component: ApprovedStackPlan["components"][number]) => {
            const refs = appStackComponentSecretRefs(component);
            return files.filter((f) => refs.some((r) => r.parameterKey === f.parameterKey && r.version === f.version));
          };
          // A component waits for its own dependencies only (ADR-0035 DV16): one whose dependencies are not ready is passed
          // over, and so is whatever depends on it, while the others start, in plan order. The passes share the one budget;
          // a pass that starts nothing waits for the next reading, and the ones left when the budget is spent stay stopped.
          // A recreation starts the new container and restarts its dependants; every other component keeps running as it is.
          const waiting = plan.components.filter((c) => recreate === undefined || c.key === recreate || again.includes(c.key));
          for (;;) {
            // The reading is taken again after every start: a restarted dependency is not ready until it is read ready.
            let observed: ObservedAppStack | null | undefined;
            for (const component of [...waiting]) {
              if (component.dependsOn.length > 0) {
                observed ??= await this.#poll(ctx, plan, "waiting", true);
                const seen = observed;
                if (!seen) continue;
                // A dependency still waiting is not ready, even when its old process reads healthy (a restart): it goes first.
                const ready = (d: string) => !waiting.some((w) => w.key === d) && appStackComponentReady(appStackObservedComponent(seen, d));
                if (!component.dependsOn.every(ready)) continue;
              }
              const request = { plan, componentKey: component.key, secretFileContents: mine(component) };
              await this.#renew(ctx);
              await (again.includes(component.key) ? port.restartAppStackComponent(request) : port.startAppStackComponent(request));
              waiting.splice(waiting.indexOf(component), 1);
              observed = undefined;
            }
            if (waiting.length === 0 || clock.now() >= deadline) return waiting.map((c) => c.key);
            await clock.sleep(APP_STACK_HEALTH_POLL_MS);
          }
        },
        (left) => (left.length > 0 ? APP_STACK_START_INCOMPLETE_TEXT : APP_STACK_STEP_DONE_TEXT.start),
      );
      const budgetSpent = skipped.length > 0;
      const final = await this.#step(ctx, "health", async () => {
        if (!budgetSpent) await readyWithin((o) => plan.components.every((c) => appStackComponentReady(appStackObservedComponent(o, c.key))));
        const observed = await this.#poll(ctx, plan, "final", true);
        if (!observed) throw new AppStackStepRefusal("DOCKER_ENGINE_UNAVAILABLE");
        if ([...appStackEssentialKeys(plan)].some((key) => !appStackComponentReady(appStackObservedComponent(observed, key)))) {
          throw new AppStackStepRefusal("STACK_HEALTH_TIMEOUT");
        }
        return observed;
      });

      const domains = await listAppStackDomains(db, ctx.ref);
      const addressed = domains.length > 0 || stack.appliedRoutesHash !== null;
      const routesHash = await this.#step(
        ctx,
        "publish",
        async () => (addressed ? this.#publishReady(ctx, stack, plan, final, domains) : null),
        addressed ? undefined : APP_STACK_NO_ADDRESS_TEXT,
      );

      ctx.current = "settle";
      const health = appStackHealthRows(plan, final, "final");
      const aggregate = appStackAggregate({ plan, health: healthMap(health), domainCount: domains.length, routesPublished: true });
      // A component that had to be restarted and was passed over may still run its old process and read healthy: the
      // operation did not do what was asked, so the application is not shown as running (issue #300).
      const status = aggregate === "running" && skipped.some((key) => again.includes(key)) ? "degraded" : aggregate;
      if (stack.haTier === "active-active" && this.#deps.nodeRouter) {
        await this.#rolloutSecondaryReplicas(ctx, stack, plan, {
          deploy,
          recreate,
          again,
          managedServiceSecrets,
        });
      }
      await settleAppStackOperation(db, ctx.op, ctx.deploymentId, {
        outcome: "succeeded",
        problem: status === "degraded" ? "STACK_HEALTH_TIMEOUT" : null,
        stackStatus: status,
        ...(deploy ? { appliedRevisionId: plan.revisionId } : {}),
        ...forgotten(),
        appliedRoutesHash: routesHash,
        // What the routes were made from, read before they were written (with no address too: an address added next differs).
        appliedAddressesHash: appStackAddressesHash(domains, routesHash),
        health: { observedAt: this.#now(), components: health },
      });
      await this.#deps.edgeRouteReconciler?.reconcileAppStack(ctx.ref.stackId).catch(() => undefined);
    };

    await this.#guard(ctx, body, async (problem) => {
      const step = ctx.current;
      const settle = (s: Omit<AppStackSettlement, "outcome" | "problem" | "failedStep" | "health">, health?: HealthRows) =>
        settleAppStackOperation(db, ctx.op, ctx.deploymentId, {
          outcome: "failed",
          problem,
          failedStep: step,
          ...s,
          ...(health ? { health: { observedAt: this.#now(), components: health } } : {}),
        });
      if (step === "publish") {
        // The containers are healthy and the old route file is still in place.
        return settle({ stackStatus: "degraded", ...(deploy ? { appliedRevisionId: st.plan!.revisionId } : {}), ...forgotten() }, ctx.lastHealth);
      }
      const createChangedNothing = step === "create" && (!st.createAsked || st.createRefusedBeforeChange);
      if (step === "validate" || ((deploy || recreate !== undefined) && (step === "reserve" || step === "pull" || step === "prepare" || createChangedNothing))) {
        // Pre-flight: create was never called (a create step that failed in the API before the executor was asked is
        // the same, and so is a create the executor refused saying that it had removed and created nothing), so no
        // container was touched; the stack keeps the status the plan that runs shows, and an upgrade or a rollback
        // takes back what its request wrote.
        const { stack } = st;
        const previous = deploy ? st.previous : st.plan;
        const restore = ctx.op.kind === "stack.upgrade" || ctx.op.kind === "stack.rollback" ? { restoreReplaced: true } : {};
        const observed = stack && previous ? await this.#status(ctx, previous) : null;
        // A stopped application whose start is refused stays stopped, read or not: nothing was started. So does one whose
        // deploy, upgrade or rollback is refused once a revision of it was applied, as its stopped containers would
        // otherwise read as a failure; one never applied has no installed version a start could use, so it stays failed.
        const replaced =
          ctx.op.kind === "stack.start" || (deploy && stack?.appliedRevisionId != null)
            ? await getAppStackDeployment(db, { organizationId: ctx.ref.organizationId, deploymentId: ctx.deploymentId })
            : null;
        if (replaced?.replacedStatus === "stopped") {
          return settle({ stackStatus: "stopped", ...restore }, previous && observed ? appStackHealthRows(previous, observed, "observer") : undefined);
        }
        if (!stack || !previous || !observed) return settle({ stackStatus: "failed", ...restore });
        const health = appStackHealthRows(previous, observed, "observer");
        const stackStatus: AppStackStatus = appStackAggregate({
          plan: previous,
          health: healthMap(health),
          domainCount: (await listAppStackDomains(db, ctx.ref)).length,
          routesPublished: stack.appliedRoutesHash !== null,
        });
        return settle({ stackStatus, ...restore }, health);
      }
      const plan = st.plan!;
      if (!deploy || st.previous === null) {
        // A first deploy keeps every container so its logs stay readable.
        return settle({ stackStatus: "failed", ...(deploy && st.created !== null ? { appliedRevisionId: plan.revisionId } : {}), ...forgotten() }, ctx.lastHealth);
      }
      // A new revision failed after create: remove only the containers it created or replaced for a changed hash;
      // volumes stay. A container replaced only for its body version carries the applied hash and stays (a rollback
      // reuses it), created and not running when the start stopped before it.
      const observed = await this.#status(ctx, plan);
      const cleanup = observed
        ? appStackReplacedComponents(st.previous, plan).filter(
            (key) => appStackObservedComponent(observed, key)?.componentHash === computeAppStackComponentHash(plan, key),
          )
        : [];
      let removed: readonly string[] = [];
      if (cleanup.length > 0) {
        try {
          await this.#renew(ctx);
          removed = (await ctx.port!.removeAppStackComponents({ plan, componentKeys: [...cleanup] })).removedComponents;
        } catch (err) {
          if (isAmbiguousFailure(err)) {
            // The start step attached the new container to its links (`active`) and nothing is known of its removal: the links
            // go back to `pending` for the observer to read, which `apply` would do only after the close (ADR-0039, #252).
            await this.#links.unsettle(ctx.ref.stackId);
            throw err;
          }
        }
      }
      const health = (observed ? appStackHealthRows(plan, observed, "final") : ctx.lastHealth)?.map((h) =>
        removed.includes(h.componentKey) ? { ...h, health: "missing" as const, bodyCurrent: null } : h,
      );
      try {
        await settle({ stackStatus: "failed", ...forgotten() }, health);
      } catch (err) {
        // The close cannot be written, so the `apply` below never runs, and the removal that worked left the links `active`
        // for a container that is gone: they go back to `pending` for the observer to read (ADR-0039, #263). The guard
        // then parks the operation, as for any settle that fails.
        if (cleanup.length > 0) await this.#links.unsettle(ctx.ref.stackId);
        throw err;
      }
      // The start step attached this version's container to its links (`active`) and the clean-up took it away, or tried to:
      // the server is asked again what it holds (ADR-0039). The operation is already closed, so a slow call holds neither its
      // lease nor the application's lock; the call never throws.
      if (cleanup.length > 0) await this.#links.apply(ctx.ref.stackId);
    });
  }

  async #rolloutSecondaryReplicas(
    ctx: StackContext,
    stack: AppStackRow,
    plan: ApprovedStackPlan,
    options: {
      readonly deploy: boolean;
      readonly recreate: string | undefined;
      readonly again: readonly string[];
      readonly managedServiceSecrets: Readonly<Record<string, string>>;
    },
  ): Promise<void> {
    const { db, nodeRouter, config } = this.#deps;
    if (!nodeRouter) return;

    const replicas = await listWorkloadReplicas(db, {
      stackId: stack.id,
      organizationId: ctx.ref.organizationId,
    }).catch(() => []);
    const secondaryReplicas = replicas.filter(
      (replica) => replica.status === "running" && replica.hostId !== ctx.hostId,
    );
    if (secondaryReplicas.length === 0) return;

    const markReplicaDegraded = async (replicaId: string, hostId: string): Promise<void> => {
      await db
        .update(workloadReplicas)
        .set({ status: "degraded", updatedAt: this.#now() })
        .where(eq(workloadReplicas.id, replicaId))
        .catch(() => undefined);
      await releaseHostUpstreamPortsForWorkload(db, "app_stack", ctx.ref.stackId, hostId).catch(
        () => undefined,
      );
    };

    const wanted = appStackPlanEnvironmentSecretRefs(plan);
    let allFiles: AppStackSecretFileContent[];
    try {
      allFiles = overlayManagedServiceSecrets(
        await this.#secretFiles(ctx, plan),
        options.managedServiceSecrets,
      );
    } catch {
      for (const replica of secondaryReplicas) {
        await markReplicaDegraded(replica.id, replica.hostId);
      }
      return;
    }
    const secretContents =
      wanted.length === 0
        ? []
        : allFiles.filter((f) => wanted.some((w) => w.parameterKey === f.parameterKey && w.version === f.version));
    const mine = (component: ApprovedStackPlan["components"][number]) => {
      const refs = appStackComponentSecretRefs(component);
      return allFiles.filter((f) => refs.some((r) => r.parameterKey === f.parameterKey && r.version === f.version));
    };

    for (const replica of secondaryReplicas) {
      try {
        const [peerHost] = await db
          .select({
            id: hosts.id,
            enrollmentStatus: hosts.enrollmentStatus,
            status: hosts.status,
            wireguardIp: hosts.wireguardIp,
          })
          .from(hosts)
          .where(eq(hosts.id, replica.hostId))
          .limit(1);
        if (!peerHost || peerHost.enrollmentStatus !== "enrolled" || peerHost.status !== "ready") {
          await markReplicaDegraded(replica.id, replica.hostId);
          continue;
        }

        const peerResolved = await nodeRouter.resolveHostExecutor(peerHost.id, {
          requireAvailable: false,
        });
        const peerPort = stackPortForExecutor(peerResolved.executor, config);
        if (!peerPort) {
          await markReplicaDegraded(replica.id, replica.hostId);
          continue;
        }

        if (options.deploy) {
          for (const image of new Set(plan.components.map((c) => c.image))) {
            const login = await findRegistryLoginForImage(db, config.secretsMasterKey, image);
            await peerPort.pullAppStackImage(login === null ? { plan, image } : { plan, image, registryAuth: login });
          }
          await peerPort.prepareAppStack({ plan });
        }

        const peerUpstreamBindings: AppStackUpstreamBind[] = [];
        if (options.deploy || options.recreate !== undefined) {
          if (plan.ingress.length > 0 && peerHost.wireguardIp && isPrivateWireguardIpv4(peerHost.wireguardIp)) {
            for (const entry of plan.ingress) {
              const portRow = await allocateHostUpstreamPort(db, {
                hostId: peerHost.id,
                workloadKind: "app_stack",
                workloadId: ctx.ref.stackId,
                componentKey: entry.componentKey,
                internalPort: entry.port,
              });
              peerUpstreamBindings.push({
                componentKey: entry.componentKey,
                containerPort: entry.port,
                wireguardIp: peerHost.wireguardIp,
                publishedPort: portRow.publishedPort,
              });
            }
          }
          await peerPort.createAppStackComponents({
            plan,
            ...(wanted.length === 0 ? {} : { secretContents }),
            ...(options.recreate === undefined ? {} : { recreate: options.recreate }),
            ...(peerUpstreamBindings.length > 0 ? { upstreamBindings: peerUpstreamBindings } : {}),
          });
        }

        const targets = plan.components.filter(
          (c) => options.recreate === undefined || c.key === options.recreate || options.again.includes(c.key),
        );
        for (const component of targets) {
          const req = { plan, componentKey: component.key, secretFileContents: mine(component) };
          await (options.again.includes(component.key)
            ? peerPort.restartAppStackComponent(req)
            : peerPort.startAppStackComponent(req));
        }

        const primaryBinding = peerUpstreamBindings[0] ?? null;
        if (primaryBinding || peerHost.wireguardIp) {
          await db
            .update(workloadReplicas)
            .set({
              ...(primaryBinding
                ? {
                    wireguardIp: primaryBinding.wireguardIp,
                    publishedPort: primaryBinding.publishedPort,
                  }
                : { wireguardIp: peerHost.wireguardIp }),
              updatedAt: this.#now(),
            })
            .where(eq(workloadReplicas.id, replica.id));
        }
      } catch {
        // Best-effort secondary replica rollout never fails the primary deployment,
        // but mark it degraded and release its upstream ports so Edge stops routing to it.
        await markReplicaDegraded(replica.id, replica.hostId);
      }
    }
  }

  /** Best-effort fencing lease release and stop/remove across primary and secondary replica hosts. */
  async #cleanupSecondaryReplicas(
    ctx: StackContext,
    mode: "stop" | "delete",
    options: { readonly removeVolumes?: boolean; readonly order?: readonly string[] },
  ): Promise<void> {
    const { db, nodeRouter, config } = this.#deps;
    const workloadId = stackFencingWorkloadId(ctx.ref.stackId);
    await ctx.executor.releaseFencingLease?.(workloadId).catch(() => undefined);

    if (!nodeRouter) return;
    const replicas = await listWorkloadReplicas(db, {
      stackId: ctx.ref.stackId,
      organizationId: ctx.ref.organizationId,
    }).catch(() => []);
    const secondaryHostIds = [
      ...new Set(replicas.filter((replica) => replica.hostId !== ctx.hostId).map((r) => r.hostId)),
    ];
    const orderArg = options.order ? { order: [...options.order] } : {};

    for (const replicaHostId of secondaryHostIds) {
      const peerResolved = await nodeRouter
        .resolveHostExecutor(replicaHostId, { requireAvailable: false })
        .catch(() => null);
      const peerExecutor = peerResolved?.executor;
      if (peerExecutor) {
        await peerExecutor.releaseFencingLease?.(workloadId).catch(() => undefined);
        const peerPort = stackPortForExecutor(peerExecutor, config);
        if (peerPort) {
          await peerPort.stopAppStack({ ...ctx.ref, ...orderArg }).catch(() => undefined);
          if (mode === "delete") {
            await peerPort
              .removeAppStack({
                ...ctx.ref,
                removeVolumes: Boolean(options.removeVolumes),
                ...orderArg,
              })
              .catch(() => undefined);
          }
        }
      }
      if (mode === "delete") {
        await releaseHostUpstreamPortsForWorkload(
          db,
          "app_stack",
          ctx.ref.stackId,
          replicaHostId,
        ).catch(() => undefined);
      }
    }
  }

  /**
   * Routes of the addresses whose ingress target is ready in `observed`, written when they changed; returns their hash. A
   * target running with a command check that has not finished its first run keeps the route it has, and is never newly
   * published (issue #377: it is no evidence of a change, as for the observer); `judged` is the keys the observer stored
   * as unhealthy before this read, a restart loop among them (#367), and those are not kept.
   */
  async #publishReady(
    ctx: StackContext,
    stack: AppStackRow,
    plan: ApprovedStackPlan,
    observed: ObservedAppStack,
    domains: DomainRows,
    judged: ReadonlySet<string> = new Set(),
  ): Promise<string | null> {
    const port = ctx.port!;
    const targets = plan.ingress.map((r) => r.componentKey);
    const ready = new Set(targets.filter((key) => appStackComponentReady(appStackObservedComponent(observed, key))));
    const undecided = new Set(targets.filter((key) => !judged.has(key) && appStackCheckNotRun(appStackObservedComponent(observed, key))));
    // With no address nothing is published: no certificate read can block the withdrawal.
    const acmeEnabled = domains.length > 0 && (await this.#acmeEnabled(ctx, domains));
    const { entries } = appStackRoutePlanKeeping({
      plan,
      domains,
      include: ready,
      undecided,
      appliedRoutesHash: stack.appliedRoutesHash,
      now: this.#now(),
      acmeEnabled,
    });
    const hash = entries.length > 0 ? appStackRoutesHash(entries) : null;
    if (!ctx.isRemote && hash !== stack.appliedRoutesHash) {
      await this.#renew(ctx);
      await (entries.length > 0 ? port.publishAppStackRoutes({ plan, routes: entries }) : port.unpublishAppStackRoutes(ctx.ref));
    }
    // An address goes live (and gets its certificate) only once its route is written.
    const written = new Set(entries.flatMap((e) => e.hosts.map((h) => h.hostname)));
    for (const row of domains) {
      if (row.status === "pending" && written.has(row.hostname)) {
        await updateAppStackDomainState(this.#deps.db, { domainId: row.id, set: { status: "active" } });
      }
    }
    return hash;
  }

  /**
   * The observer's route refresh (spec §3.9): one status read, then the current addresses of the healthy ingress targets.
   * Nothing is pulled, created, started or restarted; the revisions stay as they are.
   */
  async #routes(ctx: StackContext): Promise<void> {
    const { db } = this.#deps;
    const body = async () => {
      const { stack, plan } = await this.#step(ctx, "validate", async () => {
        const stack = await this.#begin(ctx, false);
        const plan = await this.#planOf(ctx, stack.appliedRevisionId);
        if (!plan) throw new AppStackStepRefusal("STACK_TEMPLATE_INVALID");
        if (!ctx.port) throw this.#portUnavailable(ctx);
        return { stack, plan };
      });
      for (const key of ROUTES_NOT_NEEDED) await updateOperationStepTransactional(db, ctx.op.id, key, "skipped", APP_STACK_STEP_NOT_NEEDED_TEXT);
      const domains = await listAppStackDomains(db, ctx.ref);
      const routesHash = await this.#step(ctx, "publish", async () => {
        const judged = await this.#storedUnhealthy(ctx);
        const observed = await this.#poll(ctx, plan, "final", false);
        if (!observed) throw new AppStackStepRefusal("DOCKER_ENGINE_UNAVAILABLE");
        return this.#publishReady(ctx, stack, plan, observed, domains, judged);
      });
      ctx.current = "settle";
      const status = appStackAggregate({ plan, health: healthMap(ctx.lastHealth!), domainCount: domains.length, routesPublished: true });
      // A route change judges no component: the stack stays one the observer refreshes.
      await settleAppStackOperation(db, ctx.op, ctx.deploymentId, {
        outcome: "succeeded",
        problem: null,
        stackStatus: status === "running" ? "running" : "degraded",
        appliedRoutesHash: routesHash,
        appliedAddressesHash: appStackAddressesHash(domains, routesHash),
      });
      await this.#deps.edgeRouteReconciler?.reconcileAppStack(ctx.ref.stackId).catch(() => undefined);
    };
    // The previous route file stays in place on a definite failure.
    await this.#guard(ctx, body, (problem) =>
      settleAppStackOperation(db, ctx.op, ctx.deploymentId, { outcome: "failed", problem, stackStatus: "degraded", failedStep: ctx.current }),
    );
  }

  async #stop(ctx: StackContext): Promise<void> {
    const { db } = this.#deps;
    const st: { unpublished: boolean; stack: AppStackRow | null; plan: ApprovedStackPlan | null } = { unpublished: false, stack: null, plan: null };
    const body = async () => {
      const { plan, planned, order } = await this.#step(ctx, "validate", async () => {
        const stack = await this.#begin(ctx, false);
        const revisionId = stack.appliedRevisionId ?? stack.desiredRevisionId;
        if (revisionId !== null && !ctx.port) throw this.#portUnavailable(ctx);
        const plan = await this.#planOf(ctx, revisionId);
        st.stack = stack;
        st.plan = plan;
        return { plan, planned: revisionId !== null, order: appStackStopOrder(stack, plan) };
      });
      if (!planned) {
        ctx.current = "settle";
        await this.#cleanupSecondaryReplicas(ctx, "stop", order.order ? { order: order.order } : {});
        await settleAppStackOperation(db, ctx.op, ctx.deploymentId, { outcome: "succeeded", problem: null, stackStatus: "stopped" });
        await this.#deps.edgeRouteReconciler?.reconcileAppStack(ctx.ref.stackId).catch(() => undefined);
        return;
      }
      const port = ctx.port!;
      // Always asked (idempotent): the stored routes hash can be null while a route file is still in place.
      await this.#step(ctx, "unpublish", async () => {
        if (ctx.isRemote) return;
        await port.unpublishAppStackRoutes(ctx.ref);
        st.unpublished = true;
      });
      await this.#step(ctx, "stop", () => port.stopAppStack({ ...ctx.ref, ...order }));
      await this.#cleanupSecondaryReplicas(ctx, "stop", order.order ? { order: order.order } : {});
      ctx.current = "settle";
      const stopped = plan?.components.map((c) => ({ componentKey: c.key, health: "stopped" as const }));
      await settleAppStackOperation(db, ctx.op, ctx.deploymentId, {
        outcome: "succeeded",
        problem: null,
        stackStatus: "stopped",
        appliedRoutesHash: null,
        ...(stopped ? { health: { observedAt: this.#now(), components: stopped } } : {}),
      });
      await this.#deps.edgeRouteReconciler?.reconcileAppStack(ctx.ref.stackId).catch(() => undefined);
    };
    await this.#guard(ctx, body, async (problem) => {
      // The executor refuses to stop while a task of the application runs, and nothing was stopped: the addresses
      // withdrawn a step before go back, so the customer keeps a working application and is told what to wait for (#324).
      const kept = problem === "STACK_BUSY" && st.stack !== null && st.plan !== null ? await this.#keepServing(ctx, st.stack, st.plan, st.unpublished) : null;
      // stopping → failed is not a transition: with the routes possibly gone the application does not serve.
      return settleAppStackOperation(db, ctx.op, ctx.deploymentId, {
        outcome: "failed",
        problem,
        failedStep: ctx.current,
        ...(kept ?? { stackStatus: "degraded", ...(st.unpublished ? { appliedRoutesHash: null } : {}) }),
      });
    });
  }

  /**
   * A stop that was refused after the application's addresses were withdrawn, and so changed nothing else: the addresses
   * are published again from what the executor reports, and the status is the one that report shows. Null when that
   * cannot be done (the report cannot be read, or the routes cannot be written, or their answer is lost): the caller
   * then settles degraded without a routes hash, as for any stop that fails after the withdrawal.
   */
  async #keepServing(
    ctx: StackContext,
    stack: AppStackRow,
    plan: ApprovedStackPlan,
    withdrawn: boolean,
  ): Promise<Pick<AppStackSettlement, "stackStatus" | "appliedRoutesHash"> | null> {
    try {
      const judged = await this.#storedUnhealthy(ctx);
      const observed = await this.#poll(ctx, plan, "final", true);
      if (!observed) return null;
      const domains = await listAppStackDomains(this.#deps.db, ctx.ref);
      // The withdrawal took the file away whatever hash the row still holds, so the entries are written when there are any.
      const hash = await this.#publishReady(ctx, withdrawn ? { ...stack, appliedRoutesHash: null } : stack, plan, observed, domains, judged);
      const stackStatus = appStackAggregate({ plan, health: healthMap(ctx.lastHealth!), domainCount: domains.length, routesPublished: true });
      return { stackStatus, appliedRoutesHash: hash };
    } catch {
      return null;
    }
  }

  async #delete(ctx: StackContext): Promise<void> {
    const { db } = this.#deps;
    const body = async () => {
      const { destroy, order } = await this.#step(ctx, "validate", async () => {
        const stack = await this.#begin(ctx, false);
        // Nothing was ever created on this runtime when no revision was applied.
        if (!ctx.port && stack.appliedRevisionId !== null) throw this.#portUnavailable(ctx);
        return {
          destroy: (await listAppStackVolumes(db, ctx.ref)).some((v) => v.retentionPolicy === "destroy"),
          order: ctx.port ? appStackStopOrder(stack, await this.#planOf(ctx, stack.appliedRevisionId)) : {},
        };
      });
      const port = ctx.port;
      if (port) {
        await this.#step(ctx, "unpublish", async () => {
          if (ctx.isRemote) return;
          await port.unpublishAppStackRoutes(ctx.ref);
        });
        await this.#step(ctx, "stop", () => port.stopAppStack({ ...ctx.ref, ...order }));
        await this.#step(ctx, "remove", async () => {
          const removed = await port.removeAppStack({ ...ctx.ref, removeVolumes: destroy, ...order });
          if (destroy && removed.retainedVolumes.length > 0) throw new AppStackStepRefusal("STACK_VOLUME_IN_USE");
        });
      }
      await this.#cleanupSecondaryReplicas(
        ctx,
        "delete",
        order.order ? { removeVolumes: destroy, order: order.order } : { removeVolumes: destroy },
      );
      ctx.current = "settle";
      await settleAppStackOperation(db, ctx.op, ctx.deploymentId, { outcome: "succeeded", problem: null, stackStatus: "deleted" });
      await releaseHostUpstreamPortsForWorkload(db, "app_stack", ctx.ref.stackId).catch(() => undefined);
      await this.#deps.edgeRouteReconciler?.reconcileAppStack(ctx.ref.stackId).catch(() => undefined);
      // The archive of a backup (#61) is no use to anyone now: release it. It never fails the delete.
      await discardAppStackArchives(db, ctx.executor, ctx.ref.stackId);
    };
    await this.#guard(ctx, body, (problem) =>
      settleAppStackOperation(db, ctx.op, ctx.deploymentId, { outcome: "failed", problem, stackStatus: "delete_failed", failedStep: ctx.current }),
    );
  }
}
