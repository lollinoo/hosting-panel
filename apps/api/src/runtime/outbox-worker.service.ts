import { Inject, Injectable, Optional } from "@nestjs/common";
import {
  APP_STACK_BACKUP_OPERATION_KINDS,
  APP_STACK_OPERATION_KINDS,
  ERROR_CODES,
  HOST_JOB_KIND,
  PANEL_CONTAINER_APPLY_KIND,
  WORDPRESS_IMPORT_KIND,
  WORDPRESS_OPERATION_KINDS,
  canTransitionOperation,
  isTerminalOperationStatus,
  redactSensitiveString,
  type ErrorCode,
  type OperationKind,
  type OperationStepStatus,
} from "@hosting-panel/contracts";
import {
  and,
  appendAuditEvent,
  asc,
  bumpTlsDesiredGeneration,
  claimPendingOutboxEvents,
  completeOutboxEvent,
  eq,
  failOutboxEvent,
  hostAllocations,
  inArray,
  isNull,
  latestSiteOperation,
  lte,
  markExpiredOperationsUnknownTransactional,
  operationSteps,
  operations,
  or,
  outboxEvents,
  rebindDockerResourceTransactional,
  recordObservedStateReconciliationTransactional,
  recoveryFinish,
  renewOperationLease,
  repairOrphanedAppStackStatusesTransactional,
  requestAudit,
  runWithRecoveryFinish,
  serviceInstances,
  settleOperation,
  sites,
  sql,
  stackRevisions,
  transitionOperation,
  updateOperationStepTransactional,
  type ClaimPendingOutboxFilter,
  type DatabaseClient,
  type HostingPanelDatabase,
} from "@hosting-panel/database";
import type {
  ApprovedServiceSpec,
  DockerExecutionResult,
  DockerExecutorPort,
} from "@hosting-panel/executor-contracts";
import {
  createApprovedHostMaintenanceCommand,
  createApprovedHostSecurityCommand,
  type HostAgentPort,
} from "@hosting-panel/host-agent-contracts";
import {
  ControlPlaneError,
  sanitizePublicErrorMessage,
} from "../common/control-plane.error.js";
import {
  CONTROL_PLANE_CONFIG_TOKEN,
  DATABASE_CLIENT_TOKEN,
  DOCKER_EXECUTOR_TOKEN,
  HOST_AGENT_TOKEN,
  type ControlPlaneRuntimeConfig,
} from "../tokens.js";
import { EdgeRouteReconcilerService } from "../edge/edge-route-reconciler.service.js";
import { HostDrainApplier } from "../nodes/host-drain-applier.js";
import type { HostDrainOutboxPayload } from "../nodes/host-drain.service.js";
import { NodeRouterService } from "../nodes/node-router.service.js";
import { siteFencingWorkloadId } from "../ha/ha-helpers.js";
import { ManagedServicesService } from "../ha/managed-services.service.js";
import { TenantBackupKeysService } from "../ha/tenant-backup-keys.service.js";
import {
  ControlPlaneLeaderService,
  loopLeaseTtlMs,
  runWithLeaderIfEnabled,
} from "./control-plane-leader.service.js";
import { buildApprovedServiceSpec, recordDeployedState, resolveRevisionSecrets } from "./service-spec.js";
import { previousRevisionStillRuns, readDeployReplaces, takeBackDeploy, type DeployReplaces } from "./deploy-replaces.js";
import { executePanelContainerRestart, recoverPanelContainerRestart } from "../health/panel-restart.js";
import { executePanelContainerApply, recoverPanelContainerApply } from "../updates/panel-container-apply.js";
import { FirewallService } from "../firewall/firewall.service.js";
import { SITE_TLS_INTERRUPTED, SiteTlsApplier } from "../certificates/site-tls-applier.js";
import { SITE_DOMAINS_INTERRUPTED, SiteDomainsApplier } from "../sites/site-domains-applier.js";
import { SITE_FILES_INTERRUPTED, SiteFilesApplier } from "../sites/site-files-applier.js";
import { SITE_BACKUPS_INTERRUPTED, SiteBackupsApplier } from "../backups/site-backups-applier.js";
import { SITE_WORDPRESS_INTERRUPTED, SiteWordpressApplier } from "../sites/site-wordpress-applier.js";
import { SiteWordpressImportApplier } from "../sites/site-wordpress-import-applier.js";
import { SiteMoveApplier } from "../sites/site-move-applier.js";
import {
  SiteFailoverRestoreApplier,
  type SiteFailoverRestoreOutboxPayload,
} from "../sites/site-failover-restore-applier.js";
import type { SiteMoveOutboxPayload } from "../sites/site-ha.service.js";
import { SiteProvisioner, isAmbiguousFailure } from "./site-provisioner.js";
import { AppStackRuntime } from "../app-stacks/app-stack-runtime.js";
import { APP_STACK_UNCERTAIN_TEXT } from "../app-stacks/app-stack-runtime-policy.js";
import { AppStackTaskRuntime } from "../app-stacks/app-stack-task-runtime.js";
import { networkRangeFullFailure } from "./network-range.js";
import { RECOVERY_UNCONFIRMED_TEXT, RecoveryReadBound, closeUnconfirmedOperation } from "./recovery-read-bound.js";

const ERROR_CODE_SET: ReadonlySet<string> = new Set(ERROR_CODES);
const DEPLOY_LEASE_MS = 6 * 60_000;
// The recovery pass repairs an application left busy with nothing in flight (issue #94): only one nobody wrote for this
// long, so a request being served right now is never taken for one, and no more often than the interval.
const STACK_REPAIR_AGE_MS = 5 * 60_000;
const STACK_REPAIR_INTERVAL_MS = 60_000;
const SITE_ACTION_FAILED = "This action did not finish. Try again in a few minutes.";
const SITE_STEP_TEXT: Readonly<Record<string, string>> = {
  validate_spec: "Request checked",
  dispatch_ipc: "Change applied",
  reconcile_state: "Site is up to date",
};
const SITE_OPERATION_KINDS: ReadonlySet<OperationKind> = new Set([
  "site.provision",
  "site.delete",
  "site.reassign",
]);
const FILE_ARCHIVE_OPERATION_KINDS: readonly OperationKind[] = [
  "site.files.archive",
  "site.files.extract",
];
// The import runs in the WordPress lane: its copy step is the update's own.
const WORDPRESS_LANE_KINDS = [...WORDPRESS_OPERATION_KINDS, WORDPRESS_IMPORT_KIND] as const satisfies readonly OperationKind[];
// Include host.drain in #hostLane so it runs concurrently with its child site.move ops in #backupLane without deadlocking.
const HOST_LANE_KINDS = [HOST_JOB_KIND, PANEL_CONTAINER_APPLY_KIND, "host.drain"] as const satisfies readonly OperationKind[];
const STACK_LANE_KINDS: readonly OperationKind[] = APP_STACK_OPERATION_KINDS;
// An application's backup or restore can run for hours: in the stack lane it would hold up every other application.
// The preparation of a backup's tar archive (#61) reads a whole repository snapshot: it runs here, not in the stack lane.
const STACK_BACKUP_LANE_KINDS = ["stack.backup", "stack.restore", "stack.download"] as const satisfies readonly OperationKind[];
// A queued clean-up holds its application's lock, so the nightly ones never wait behind a backup (ADR-0038 K6).
const STACK_PRUNE_LANE_KINDS = ["stack.prune"] as const satisfies readonly OperationKind[];
/** Every kind AppStackRuntime runs and recovers, whatever its lane; the lock `stack:<id>` keeps one per application. */
const APP_STACK_RUNTIME_KINDS: readonly OperationKind[] = [...APP_STACK_OPERATION_KINDS, ...APP_STACK_BACKUP_OPERATION_KINDS];
// "stack.task" (ADR-0042), written out: the contracts constant would be one more name in the import list above.
const STACK_TASK_KIND = "stack.task" as const satisfies OperationKind;
const STACK_TASK_LANE_KINDS: readonly OperationKind[] = [STACK_TASK_KIND];
// host-jobs.ts imports this file for the backup kinds, so a static import back would be an ESM cycle.
const hostJobs = () => import("../host/host-jobs.js");
export const BACKUP_OPERATION_KINDS = [
  "site.backups.create",
  "site.backups.prune",
  "site.backups.restore",
  "site.backups.download",
  "panel.backups.create",
  "site.move",
  "site.failover_restore",
] as const satisfies readonly OperationKind[];

interface OutboxLaneState {
  readonly filter: ClaimPendingOutboxFilter;
  activePromise: Promise<OutboxProcessResult> | null;
  scheduledImmediate: NodeJS.Immediate | null;
  pendingTrigger: boolean;
}

export interface OutboxProcessResult {
  readonly claimed: number;
  readonly succeeded: number;
  readonly failed: number;
}

export interface UnknownRecoveryResult {
  readonly markedUnknown: number;
  readonly convergedSucceeded: number;
  readonly convergedFailed: number;
  /** Operations whose recovery threw this pass; they stay unknown. Present only when not empty. */
  readonly recoveryErrors?: readonly RecoveryError[];
}

type RecoveryError = { readonly kind: string; readonly operationId: string | null; readonly errorCode: ErrorCode };

/** The two passes the timer (and, for the first, the start of the API) runs; the name a failed one is logged under. */
export type OutboxPassName = "recovery" | "pending";

/** The key of the repair of busy applications in the log memory: it has no operation. */
const STACK_REPAIR_LOG_KEY = "stack.repair";

function extractErrorCode(err: unknown, fallback: ErrorCode = "INTERNAL_ERROR"): ErrorCode {
  if (
    err !== null &&
    typeof err === "object" &&
    "code" in err &&
    typeof (err as { code?: unknown }).code === "string" &&
    ERROR_CODE_SET.has((err as { code: string }).code)
  ) {
    return (err as { code: ErrorCode }).code;
  }
  return fallback;
}

function extractRestartCount(obs: unknown): number {
  if (
    obs !== null &&
    typeof obs === "object" &&
    "restartCount" in obs &&
    typeof (obs as { restartCount?: unknown }).restartCount === "number"
  ) {
    return (obs as { restartCount: number }).restartCount;
  }
  return 0;
}

@Injectable()
export class OutboxWorkerService {
  #stopped = false;
  readonly #stopping = new AbortController(); // tells a running host-job follow to let go (R201 1.1)
  #pollTimer: NodeJS.Timeout | null = null;
  #activeRecoveryPromise: Promise<UnknownRecoveryResult> | null = null;
  /** When the recovery pass last repaired the applications left busy, on the pass's own clock. */
  #lastStackRepairAt: number | null = null;
  /**
   * The code last logged for each operation whose recovery threw (the repair of busy applications under its own key), so
   * a pass that fails the same way every few seconds adds no line. Only operations still unknown are kept (#233).
   */
  readonly #loggedRecoveryFailures = new Map<string, ErrorCode>();
  /** The code last logged for each pass that threw as a whole; a pass that works clears it. */
  readonly #loggedPassFailures = new Map<OutboxPassName, ErrorCode>();
  readonly #mainLane: OutboxLaneState = {
    filter: {
      excludeKinds: [
        ...FILE_ARCHIVE_OPERATION_KINDS,
        ...BACKUP_OPERATION_KINDS,
        ...WORDPRESS_LANE_KINDS,
        ...HOST_LANE_KINDS,
        ...APP_STACK_RUNTIME_KINDS,
        ...STACK_TASK_LANE_KINDS,
      ],
    },
    activePromise: null,
    scheduledImmediate: null,
    pendingTrigger: false,
  };
  readonly #fileLane: OutboxLaneState = {
    filter: { includeKinds: FILE_ARCHIVE_OPERATION_KINDS },
    activePromise: null,
    scheduledImmediate: null,
    pendingTrigger: false,
  };
  readonly #backupLane: OutboxLaneState = {
    filter: { includeKinds: BACKUP_OPERATION_KINDS },
    activePromise: null,
    scheduledImmediate: null,
    pendingTrigger: false,
  };
  readonly #wordpressLane: OutboxLaneState = {
    filter: { includeKinds: WORDPRESS_LANE_KINDS },
    activePromise: null,
    scheduledImmediate: null,
    pendingTrigger: false,
  };
  // An hour-long system upgrade never holds up deploys or backups.
  readonly #hostLane: OutboxLaneState = {
    filter: { includeKinds: HOST_LANE_KINDS },
    activePromise: null,
    scheduledImmediate: null,
    pendingTrigger: false,
  };
  // A ten-minute application deploy never holds up site work; stacks run one after another here.
  readonly #stackLane: OutboxLaneState = {
    filter: { includeKinds: STACK_LANE_KINDS },
    activePromise: null,
    scheduledImmediate: null,
    pendingTrigger: false,
  };
  readonly #stackBackupLane: OutboxLaneState = {
    filter: { includeKinds: STACK_BACKUP_LANE_KINDS },
    activePromise: null,
    scheduledImmediate: null,
    pendingTrigger: false,
  };
  readonly #stackPruneLane: OutboxLaneState = {
    filter: { includeKinds: STACK_PRUNE_LANE_KINDS },
    activePromise: null,
    scheduledImmediate: null,
    pendingTrigger: false,
  };

  // A task of an application runs up to ten minutes: it holds up neither a deploy nor the site work, and the tasks
  // of the server run one after another here.
  readonly #stackTaskLane: OutboxLaneState = {
    filter: { includeKinds: STACK_TASK_LANE_KINDS },
    activePromise: null,
    scheduledImmediate: null,
    pendingTrigger: false,
  };

  readonly #backupsApplier: SiteBackupsApplier;
  readonly #wordpressApplier: SiteWordpressApplier;
  readonly #wordpressImportApplier: SiteWordpressImportApplier;
  readonly #appStacks: AppStackRuntime;
  readonly #appStackTasks: AppStackTaskRuntime;
  /**
   * How long each unknown operation's recovery read has kept failing (issue #183). In memory: a restart of the API
   * starts every count again. Public so a test can give it a clock of its own.
   */
  public recoveryReads = new RecoveryReadBound();

  public constructor(
    @Inject(DATABASE_CLIENT_TOKEN) private readonly dbClient: DatabaseClient,
    @Inject(DOCKER_EXECUTOR_TOKEN) private readonly dockerExecutor: DockerExecutorPort,
    @Inject(HOST_AGENT_TOKEN) private readonly hostAgent: HostAgentPort,
    @Inject(CONTROL_PLANE_CONFIG_TOKEN) private readonly config: ControlPlaneRuntimeConfig,
    @Inject(SiteProvisioner) private readonly siteProvisioner: SiteProvisioner,
    @Inject(SiteDomainsApplier) private readonly siteDomainsApplier: SiteDomainsApplier,
    @Inject(SiteFilesApplier) private readonly siteFilesApplier: SiteFilesApplier,
    @Optional() @Inject(SiteBackupsApplier) siteBackupsApplier?: SiteBackupsApplier,
    @Optional() @Inject(FirewallService) private readonly firewall?: FirewallService,
    // Last and optional, like the others: unit tests build the worker positionally without it.
    @Optional() @Inject(SiteTlsApplier) private readonly siteTlsApplier?: SiteTlsApplier,
    @Optional() @Inject(AppStackRuntime) appStackRuntime?: AppStackRuntime,
    @Optional() @Inject(AppStackTaskRuntime) appStackTaskRuntime?: AppStackTaskRuntime,
    @Optional() @Inject(NodeRouterService) private readonly nodeRouter?: NodeRouterService,
    @Optional() @Inject(ControlPlaneLeaderService) private readonly leader?: ControlPlaneLeaderService,
    @Optional() @Inject(TenantBackupKeysService) private readonly tenantBackupKeys?: TenantBackupKeysService,
    @Optional() @Inject(EdgeRouteReconcilerService) private readonly edgeRouteReconciler?: EdgeRouteReconcilerService,
    @Optional() @Inject(SiteMoveApplier) private readonly siteMoveApplier?: SiteMoveApplier,
    @Optional() @Inject(HostDrainApplier) private readonly hostDrainApplier?: HostDrainApplier,
    @Optional() @Inject(SiteFailoverRestoreApplier) private readonly siteFailoverRestoreApplier?: SiteFailoverRestoreApplier,
    @Optional() @Inject(ManagedServicesService) private readonly managedServices?: ManagedServicesService,
  ) {
    this.#backupsApplier =
      siteBackupsApplier ??
      new SiteBackupsApplier(dbClient, dockerExecutor, config, undefined, nodeRouter, tenantBackupKeys);
    this.#wordpressApplier = new SiteWordpressApplier(
      this.#backupsApplier,
      dbClient,
      dockerExecutor,
      config,
      nodeRouter,
    );
    this.#wordpressImportApplier = new SiteWordpressImportApplier(
      this.#backupsApplier,
      this.#wordpressApplier,
      dbClient,
      dockerExecutor,
      config,
      nodeRouter,
    );
    this.#appStacks =
      appStackRuntime ??
      new AppStackRuntime(
        dbClient,
        dockerExecutor,
        config,
        undefined,
        undefined,
        undefined,
        nodeRouter,
        tenantBackupKeys,
        edgeRouteReconciler,
        managedServices,
      );
    this.#appStackTasks =
      appStackTaskRuntime ??
      new AppStackTaskRuntime(dbClient, dockerExecutor, config, undefined, nodeRouter);
  }

  public startBackgroundLoop(): void {
    const intervalMs = this.config.outboxPollIntervalMs;
    if (this.#stopped || this.#pollTimer || !intervalMs || intervalMs <= 0) {
      return;
    }

    const ttlMs = loopLeaseTtlMs(intervalMs);
    this.#pollTimer = setInterval(() => {
      if (this.#stopped) {
        return;
      }
      void this.#runPass("recovery", () =>
        runWithLeaderIfEnabled(
          this.leader,
          "loop:outbox-recovery",
          ttlMs,
          () => (this.#stopped ? undefined : this.recoverUnknownOperations()),
        ),
      );
      void this.#runPass("pending", () => this.processPendingOnce());
    }, intervalMs);
    this.#pollTimer.unref();
  }

  /** A pass of the timer: one that throws as a whole is logged (once per code until a pass works) and never stops the loop. */
  async #runPass(pass: OutboxPassName, run: () => Promise<unknown>): Promise<void> {
    try {
      await run();
      this.#loggedPassFailures.delete(pass);
    } catch (err) {
      this.reportPassFailure(pass, err);
    }
  }

  /**
   * Writes `outbox_pass_failed` for a pass that threw as a whole: the pass and the code only, never the message of the
   * error (it can carry a host path, a Docker id or a secret). The API runs with Nest's logger off, so this is a line of
   * JSON on stderr like the other events. The same code of the same pass is told once, until a pass of it works.
   */
  public reportPassFailure(pass: OutboxPassName, err: unknown): void {
    const code = extractErrorCode(err);
    if (this.#loggedPassFailures.get(pass) === code) return;
    this.#loggedPassFailures.set(pass, code);
    console.warn(JSON.stringify({ event: "outbox_pass_failed", pass, code }));
  }

  /**
   * Writes `operation_recovery_failed` for each operation whose recovery threw in this pass: kind, operation and code
   * only. An operation is told again only when its code changes; the memory keeps no operation that is no longer unknown.
   */
  #logRecoveryFailures(errors: readonly RecoveryError[], unknownIds: readonly string[]): void {
    for (const e of errors) {
      const key = e.operationId ?? e.kind;
      if (this.#loggedRecoveryFailures.get(key) === e.errorCode) continue;
      this.#loggedRecoveryFailures.set(key, e.errorCode);
      console.warn(JSON.stringify({ event: "operation_recovery_failed", kind: e.kind, operationId: e.operationId, code: e.errorCode }));
    }
    const keep = new Set([...unknownIds, STACK_REPAIR_LOG_KEY]);
    for (const key of [...this.#loggedRecoveryFailures.keys()]) if (!keep.has(key)) this.#loggedRecoveryFailures.delete(key);
  }

  public triggerAsync(): void {
    if (this.#stopped || !this.config.autoProcessOutbox) {
      return;
    }

    this.#triggerLane(this.#mainLane);
    this.#triggerLane(this.#fileLane);
    this.#triggerLane(this.#backupLane);
    this.#triggerLane(this.#wordpressLane);
    this.#triggerLane(this.#hostLane);
    this.#triggerLane(this.#stackLane);
    this.#triggerLane(this.#stackBackupLane);
    this.#triggerLane(this.#stackPruneLane);
    this.#triggerLane(this.#stackTaskLane);
  }

  public async stop(): Promise<void> {
    this.#stopped = true;
    this.#stopping.abort();

    for (const lane of [
      this.#mainLane,
      this.#fileLane,
      this.#backupLane,
      this.#wordpressLane,
      this.#hostLane,
      this.#stackLane,
      this.#stackBackupLane,
      this.#stackPruneLane,
      this.#stackTaskLane,
    ]) {
      lane.pendingTrigger = false;
      if (lane.scheduledImmediate !== null) {
        clearImmediate(lane.scheduledImmediate);
        lane.scheduledImmediate = null;
      }
    }

    if (this.#pollTimer !== null) {
      clearInterval(this.#pollTimer);
      this.#pollTimer = null;
    }

    await Promise.all([
      this.#mainLane.activePromise?.catch(() => undefined),
      this.#fileLane.activePromise?.catch(() => undefined),
      this.#backupLane.activePromise?.catch(() => undefined),
      this.#wordpressLane.activePromise?.catch(() => undefined),
      this.#hostLane.activePromise?.catch(() => undefined),
      this.#stackLane.activePromise?.catch(() => undefined),
      this.#stackBackupLane.activePromise?.catch(() => undefined),
      this.#stackPruneLane.activePromise?.catch(() => undefined),
      this.#stackTaskLane.activePromise?.catch(() => undefined),
      this.#activeRecoveryPromise?.catch(() => undefined),
    ]);
  }

  #triggerLane(lane: OutboxLaneState): void {
    if (lane.activePromise !== null) {
      lane.pendingTrigger = true;
      return;
    }

    if (lane.scheduledImmediate !== null) {
      return;
    }

    lane.scheduledImmediate = setImmediate(() => {
      lane.scheduledImmediate = null;
      if (this.#stopped) {
        return;
      }
      // The lane also processes jobs unrelated to the request that woke it.
      void requestAudit.run({}, () => this.#drainLane(lane));
    });
  }

  async #drainLane(lane: OutboxLaneState): Promise<void> {
    do {
      lane.pendingTrigger = false;
      await this.#runLane(lane, 10).catch(() => undefined);
    } while (lane.pendingTrigger && !this.#stopped);
  }

  async #runLane(lane: OutboxLaneState, batchSize: number): Promise<OutboxProcessResult> {
    if (lane.activePromise !== null) {
      return lane.activePromise;
    }

    const promise = this.#executeBatch(batchSize, lane.filter);
    lane.activePromise = promise;
    try {
      return await promise;
    } finally {
      if (lane.activePromise === promise) {
        lane.activePromise = null;
      }
    }
  }

  public async processPendingOnce(batchSize: number = 10): Promise<OutboxProcessResult> {
    const results = await Promise.all([
      this.#runLane(this.#mainLane, batchSize),
      this.#runLane(this.#fileLane, batchSize),
      this.#runLane(this.#backupLane, batchSize),
      this.#runLane(this.#wordpressLane, batchSize),
      this.#runLane(this.#hostLane, batchSize),
      this.#runLane(this.#stackLane, batchSize),
      this.#runLane(this.#stackBackupLane, batchSize),
      this.#runLane(this.#stackPruneLane, batchSize),
      this.#runLane(this.#stackTaskLane, batchSize),
    ]);
    return {
      claimed: results.reduce((n, r) => n + r.claimed, 0),
      succeeded: results.reduce((n, r) => n + r.succeeded, 0),
      failed: results.reduce((n, r) => n + r.failed, 0),
    };
  }

  async #executeBatch(
    batchSize: number,
    filter: ClaimPendingOutboxFilter,
  ): Promise<OutboxProcessResult> {
    const db = this.dbClient.db;
    const claimedEvents = await claimPendingOutboxEvents(db, batchSize, undefined, filter);
    if (claimedEvents.length === 0) {
      return { claimed: 0, succeeded: 0, failed: 0 };
    }

    let succeeded = 0;
    let failed = 0;

    for (const event of claimedEvents) {
      if (this.#stopped) {
        break;
      }

      const outcome = await this.#processSingleEvent(event);
      if (outcome === "succeeded") {
        succeeded += 1;
      } else if (outcome === "failed") {
        failed += 1;
      }
    }

    return {
      claimed: claimedEvents.length,
      succeeded,
      failed,
    };
  }

  async #processSingleEvent(
    event: typeof outboxEvents.$inferSelect,
  ): Promise<"succeeded" | "failed" | "skipped"> {
    const db = this.dbClient.db;
    const payload = (event.payload ?? {}) as Record<string, unknown>;
    const operationId =
      typeof payload["operationId"] === "string" && payload["operationId"].length > 0
        ? payload["operationId"]
        : null;

    if (!operationId) {
      await failOutboxEvent(db, event.id, "Missing operationId in outbox event payload");
      return "failed";
    }

    const [op] = await db
      .select()
      .from(operations)
      .where(eq(operations.id, operationId))
      .limit(1);

    if (!op) {
      await failOutboxEvent(db, event.id, `Operation '${operationId}' not found`);
      return "failed";
    }

    if (op.status !== "queued") {
      await completeOutboxEvent(db, event.id);
      return "skipped";
    }

    // Customer-visible operations (a site's, a generic service's or an application's): fixed friendly step texts only.
    const siteOp = /^(site|svc|stack):/.test(op.lockKey ?? "");
    if (siteOp) this.#siteOperationIds.add(op.id);
    try {
      await transitionOperation(db, op.id, "processing");
      await this.#safeUpdateStep(
        op.id,
        "validate_spec",
        "running",
        "Validating declarative specification and security policy",
      );

      if (op.kind === "service.deploy") {
        await this.#executeServiceDeploy(op, payload);
      } else if (op.kind === "service.restart" || op.kind === "service.stop") {
        await this.#executeServiceLifecycleAction(op, op.kind, payload);
      } else if (op.kind === "panel.container.restart") {
        await executePanelContainerRestart(db, this.dockerExecutor, op);
      } else if (op.kind === PANEL_CONTAINER_APPLY_KIND) {
        await executePanelContainerApply(db, this.dockerExecutor, op);
      } else if (op.kind === HOST_JOB_KIND) {
        await (await hostJobs()).executeHostJob(db, this.hostAgent, op, undefined, this.#stopping.signal);
      } else if (op.kind === "host.maintenance") {
        await this.#executeHostMaintenance(op, payload);
      } else if (op.kind === "host.security") {
        await this.#executeHostSecurity(op, payload);
      } else if (op.kind === "site.provision") {
        await this.siteProvisioner.provision(op, payload);
      } else if (op.kind === "site.delete") {
        await this.siteProvisioner.remove(op);
      } else if (op.kind === "site.reassign") {
        await this.siteProvisioner.reassign(op, payload);
      } else if (op.kind === "site.domains") {
        await this.siteDomainsApplier.apply(op);
      } else if (op.kind === "site.tls.apply") {
        if (!this.siteTlsApplier) throw new ControlPlaneError("NOT_SUPPORTED", "Certificate changes are not available");
        await this.siteTlsApplier.apply(op, payload);
      } else if (op.kind === "site.files.archive" || op.kind === "site.files.extract") {
        await this.siteFilesApplier.apply(op, payload);
      } else if (op.kind === "site.move") {
        if (!this.siteMoveApplier) {
          throw new ControlPlaneError("NOT_SUPPORTED", "Site move execution is not available");
        }
        await this.siteMoveApplier.apply(op, payload as unknown as SiteMoveOutboxPayload);
      } else if (op.kind === "site.failover_restore") {
        if (!this.siteFailoverRestoreApplier) {
          throw new ControlPlaneError(
            "NOT_SUPPORTED",
            "Site failover restore execution is not available",
          );
        }
        await this.siteFailoverRestoreApplier.apply(
          op,
          payload as unknown as SiteFailoverRestoreOutboxPayload,
        );
      } else if (op.kind === "host.drain") {
        if (!this.hostDrainApplier) {
          throw new ControlPlaneError("NOT_SUPPORTED", "Host drain execution is not available");
        }
        await this.hostDrainApplier.apply(
          op,
          payload as unknown as HostDrainOutboxPayload,
          () => this.triggerAsync(),
          this.#stopping.signal,
        );
      } else if ((BACKUP_OPERATION_KINDS as readonly string[]).includes(op.kind)) {
        await this.#backupsApplier.apply(op);
      } else if (op.kind === WORDPRESS_IMPORT_KIND) {
        await this.#wordpressImportApplier.apply(op);
      } else if ((WORDPRESS_OPERATION_KINDS as readonly string[]).includes(op.kind)) {
        await this.#wordpressApplier.apply(op);
      } else if (APP_STACK_RUNTIME_KINDS.includes(op.kind)) {
        await this.#appStacks.apply(op, payload);
      } else if (op.kind === STACK_TASK_KIND) {
        await this.#appStackTasks.apply(op, payload);
      } else {
        throw new ControlPlaneError(
          "NOT_SUPPORTED",
          `Unsupported operation kind '${op.kind}'`,
        );
      }

      await completeOutboxEvent(db, event.id);
      return "succeeded";
    } catch (err) {
      const errorCode = extractErrorCode(err, "INTERNAL_ERROR");
      const explicitAmbiguous = isAmbiguousFailure(err);
      const rawMessage = err instanceof Error ? err.message : "Operation execution failed";
      const sanitizedMessage = sanitizePublicErrorMessage(rawMessage).slice(0, 1024);

      const [latestOp] = await db
        .select()
        .from(operations)
        .where(eq(operations.id, op.id))
        .limit(1);

      const postDispatchReconcileInterrupted =
        latestOp?.status === "reconciling" && errorCode === "DOCKER_ENGINE_UNAVAILABLE";

      if (
        (explicitAmbiguous || postDispatchReconcileInterrupted) &&
        latestOp &&
        !isTerminalOperationStatus(latestOp.status) &&
        canTransitionOperation(latestOp.status, "unknown")
      ) {
        // The executor's own sentence names its process: the members of the customer read steps and operation, the
        // administrator reads the outbox row and the audit row below.
        const shownMessage = siteOp ? APP_STACK_UNCERTAIN_TEXT : sanitizedMessage;
        // One transaction: the move to unknown, the event parked and the row stand or fall together. A row that cannot
        // be written leaves the operation as it was, and its lease runs out into the sweep (#427).
        await db.transaction(async (tx) => {
          const t = tx as unknown as typeof db;
          await this.#markRunningStepsUnknown(op.id, shownMessage, t);
          await transitionOperation(t, op.id, "unknown", {
            errorCode: "OPERATION_AMBIGUOUS",
            errorMessage: shownMessage,
            leaseExpiresAt: null,
          });
          // Park outbox event without automatic mutating replay (TH-08 / AC-F2-07)
          await failOutboxEvent(t, event.id, sanitizedMessage);
          await appendAuditEvent(t, {
            actorId: null,
            actorType: "system",
            organizationId: op.organizationId,
            action: "operation.ambiguous",
            targetType: "operation",
            targetId: op.id,
            details: {
              kind: op.kind,
              resourceType: op.resourceType,
              resourceId: op.resourceId,
              errorCode: "OPERATION_AMBIGUOUS",
              reason: sanitizedMessage,
            },
          });
        });
        return "failed";
      }

      // A full range of network addresses is not for the customer to retry: it says whom to ask (#99).
      const stepMessage = networkRangeFullFailure(err)?.text ?? (siteOp ? SITE_ACTION_FAILED : sanitizedMessage);
      await this.#failRemainingSteps(op.id, stepMessage);

      // A stop that failed for sure before the runtime accepted it left the container running (R195 1.1).
      const stopNotDone =
        op.kind === "service.stop" && !explicitAmbiguous && ["queued", "processing"].includes(latestOp?.status ?? "");
      // A change of a site's version whose deploy failed for sure, while its old container is still there, is taken
      // back. The read of the executor cannot join the transaction below, so it is made here (#319).
      const takeBack =
        op.kind === "service.deploy" && !explicitAmbiguous && latestOp && !isTerminalOperationStatus(latestOp.status)
          ? await this.#deployToTakeBack(op, payload)
          : null;
      const moveFailedBeforeCutover =
        op.kind === "site.move" &&
        !explicitAmbiguous &&
        typeof payload["sourceHostId"] === "string" &&
        payload["sourceHostId"].length > 0;
      const failoverRestoreFailedBeforeCutover =
        op.kind === "site.failover_restore" &&
        !explicitAmbiguous &&
        typeof payload["sourceHostId"] === "string" &&
        payload["sourceHostId"].length > 0;
      const undoRequest = async (tx: typeof db): Promise<void> => {
        if (takeBack) await takeBackDeploy(tx, op.resourceId, takeBack);
        if (moveFailedBeforeCutover) {
          const sourceHostId = payload["sourceHostId"] as string;
          const restoreStatus =
            payload["previousSiteStatus"] === "degraded" || payload["previousSiteStatus"] === "stopped"
              ? payload["previousSiteStatus"]
              : "ready";
          await tx
            .update(sites)
            .set({ status: restoreStatus, updatedAt: new Date() })
            .where(
              and(
                eq(sites.id, op.resourceId),
                eq(sites.status, "maintenance"),
                inArray(
                  sites.hostAllocationId,
                  tx
                    .select({ id: hostAllocations.id })
                    .from(hostAllocations)
                    .where(eq(hostAllocations.hostId, sourceHostId)),
                ),
              ),
            );
        }
        if (failoverRestoreFailedBeforeCutover) {
          const sourceHostId = payload["sourceHostId"] as string;
          await tx
            .update(sites)
            .set({ status: "degraded", updatedAt: new Date() })
            .where(
              and(
                eq(sites.id, op.resourceId),
                eq(sites.status, "maintenance"),
                inArray(
                  sites.hostAllocationId,
                  tx
                    .select({ id: hostAllocations.id })
                    .from(hostAllocations)
                    .where(eq(hostAllocations.hostId, sourceHostId)),
                ),
              ),
            );
        }
        if (!stopNotDone) return;
        await tx
          .update(serviceInstances)
          .set({ desiredStatus: "running", updatedAt: new Date() })
          .where(eq(serviceInstances.id, op.resourceId));
      };

      if (latestOp?.status === "queued") {
        // queued -> failed is not allowed: cancel it with the event's failure, or its site stays locked (R189 3.2).
        await db.transaction(async (tx) => {
          const t = tx as unknown as typeof db;
          await undoRequest(t);
          await transitionOperation(t, op.id, "cancelled", { errorCode, errorMessage: stepMessage });
          await failOutboxEvent(t, event.id, sanitizedMessage);
        });
        return "failed";
      }

      if (
        latestOp &&
        !isTerminalOperationStatus(latestOp.status) &&
        canTransitionOperation(latestOp.status, "failed")
      ) {
        await settleOperation(db, op.id, { status: "failed", errorCode, errorMessage: stepMessage }, undoRequest);
      }

      await failOutboxEvent(db, event.id, sanitizedMessage);
      return "failed";
    } finally {
      this.#siteOperationIds.delete(op.id);
    }
  }

  async #resolveSiteHostId(siteId: string): Promise<string | null> {
    const [row] = await this.dbClient.db
      .select({ hostId: hostAllocations.hostId })
      .from(sites)
      .innerJoin(hostAllocations, eq(sites.hostAllocationId, hostAllocations.id))
      .where(eq(sites.id, siteId))
      .limit(1);
    return row?.hostId ?? null;
  }

  async #resolveTargetHostId(
    op: typeof operations.$inferSelect,
    payload: Record<string, unknown>,
    siteId?: string | null,
  ): Promise<string | null> {
    if (op.targetHostId) {
      return op.targetHostId;
    }
    const payloadHostId = payload["hostId"];
    if (typeof payloadHostId === "string" && payloadHostId.length > 0) {
      return payloadHostId;
    }
    if (siteId) {
      return this.#resolveSiteHostId(siteId);
    }
    if (op.resourceType === "host") {
      return op.resourceId;
    }
    return null;
  }

  async #executorForHost(hostId: string | null): Promise<DockerExecutorPort> {
    return this.nodeRouter && hostId
      ? this.nodeRouter.getExecutorForHost(hostId)
      : this.dockerExecutor;
  }

  async #hostAgentForHost(hostId: string | null): Promise<HostAgentPort> {
    return this.nodeRouter && hostId
      ? this.nodeRouter.getHostAgentForHost(hostId)
      : this.hostAgent;
  }

  /**
   * What a failed deploy of a change of a site's version takes back: what the request recorded, when the executor
   * still has the container of the revision it replaced; nothing otherwise (#319).
   */
  async #deployToTakeBack(op: typeof operations.$inferSelect, payload: Record<string, unknown>): Promise<DeployReplaces | null> {
    const replaces = readDeployReplaces(payload);
    if (!replaces) return null;
    const [svc] = await this.dbClient.db
      .select({ siteId: serviceInstances.siteId })
      .from(serviceInstances)
      .where(eq(serviceInstances.id, op.resourceId))
      .limit(1);
    const hostId = await this.#resolveTargetHostId(op, payload, svc?.siteId ?? null);
    let executor: DockerExecutorPort;
    if (this.nodeRouter && hostId) {
      try {
        executor = (await this.nodeRouter.resolveHostExecutor(hostId)).executor;
      } catch {
        // Remote host is offline or revoked: cannot confirm the previous revision still runs; never probe local Docker.
        return null;
      }
    } else {
      executor = this.dockerExecutor;
    }
    return (await previousRevisionStillRuns(this.dbClient.db, executor, op.resourceId, replaces)) ? replaces : null;
  }

  async #executeServiceDeploy(
    op: typeof operations.$inferSelect,
    payload: Record<string, unknown>,
  ): Promise<void> {
    const db = this.dbClient.db;
    // A site whose delete ever started is not rebuilt, even when the delete failed halfway (R195 1.2, #322).
    const [owner] = await db.select({ siteId: serviceInstances.siteId }).from(serviceInstances).where(eq(serviceInstances.id, op.resourceId)).limit(1);
    const hostId = await this.#resolveTargetHostId(op, payload, owner?.siteId ?? null);
    const executor = await this.#executorForHost(hostId);
    if (!executor.isRuntimeAvailable) {
      throw executor === this.dockerExecutor
        ? new ControlPlaneError("NOT_SUPPORTED", "Docker executor runtime is unavailable")
        : new ControlPlaneError(
            "NODE_TUNNEL_OFFLINE",
            "The server hosting this resource is temporarily unavailable. Try again in a moment.",
            {
              retryable: true,
              details: [
                {
                  field: "hostId",
                  message: "The selected remote server is currently unreachable.",
                  reason: "node_tunnel_offline",
                },
              ],
            },
          );
    }

    if (owner && (await latestSiteOperation(db, { siteId: owner.siteId, kind: "site.delete" }))) {
      throw new ControlPlaneError("NOT_FOUND", "Requested organization or resource was not found.");
    }
    const baseSpec = await buildApprovedServiceSpec(db, this.config, {
      organizationId: op.organizationId,
      serviceInstanceId: op.resourceId,
    });
    const spec = await this.#withSiteBoundServiceEnv(baseSpec);
    const revisionNumber = spec.revisionNumber ?? 0;

    await this.#safeUpdateStep(
      op.id,
      "validate_spec",
      "succeeded",
      `Validated revision #${String(revisionNumber)} specification`,
    );
    await this.#safeUpdateStep(
      op.id,
      "dispatch_ipc",
      "running",
      "Dispatching signed deploy request to docker-executor",
    );

    // An image pull can outlive the 60 s claim lease.
    await renewOperationLease(db, op.id, DEPLOY_LEASE_MS);
    const execResult = await executor.deployService(spec);

    await transitionOperation(db, op.id, "accepted");
    await this.#safeUpdateStep(
      op.id,
      "dispatch_ipc",
      "succeeded",
      "Runtime accepted container deployment",
    );

    await transitionOperation(db, op.id, "reconciling", { leaseDurationMs: DEPLOY_LEASE_MS });
    await this.#safeUpdateStep(
      op.id,
      "reconcile_state",
      "running",
      "Verifying observed container state",
    );

    const observedStatus = await recordDeployedState(db, executor, spec, execResult);

    await this.#safeUpdateStep(
      op.id,
      "reconcile_state",
      "succeeded",
      `Service state converged (${observedStatus})`,
    );
    await settleOperation(db, op.id, { status: "succeeded" }, async (tx) => {
      await appendAuditEvent(tx, {
        actorId: null,
        actorType: "system",
        organizationId: op.organizationId,
        action: "service.deploy.succeeded",
        targetType: "service_instance",
        targetId: spec.serviceInstanceId,
        details: {
          operationId: op.id,
          siteId: spec.siteId,
          revisionNumber,
          specHash: spec.specHash,
        },
      });
    });
    await this.edgeRouteReconciler?.reconcileSite(spec.siteId).catch(() => undefined);
  }

  async #executeServiceLifecycleAction(
    op: typeof operations.$inferSelect,
    kind: "service.restart" | "service.stop",
    payload: Record<string, unknown>,
  ): Promise<void> {
    const db = this.dbClient.db;
    const [svc] = await db
      .select()
      .from(serviceInstances)
      .where(
        and(
          eq(serviceInstances.id, op.resourceId),
          eq(serviceInstances.organizationId, op.organizationId),
        ),
      )
      .limit(1);

    const hostId = await this.#resolveTargetHostId(op, payload, svc?.siteId ?? null);
    const executor = await this.#executorForHost(hostId);
    if (!executor.isRuntimeAvailable) {
      throw executor === this.dockerExecutor
        ? new ControlPlaneError("NOT_SUPPORTED", "Docker executor runtime is unavailable")
        : new ControlPlaneError(
            "NODE_TUNNEL_OFFLINE",
            "The server hosting this resource is temporarily unavailable. Try again in a moment.",
            {
              retryable: true,
              details: [
                {
                  field: "hostId",
                  message: "The selected remote server is currently unreachable.",
                  reason: "node_tunnel_offline",
                },
              ],
            },
          );
    }

    if (!svc) {
      throw new ControlPlaneError(
        "NOT_FOUND",
        `Service instance '${op.resourceId}' not found`,
      );
    }

    const [rev] = svc.currentRevisionId
      ? await db
          .select()
          .from(stackRevisions)
          .where(eq(stackRevisions.id, svc.currentRevisionId))
          .limit(1)
      : [undefined];

    await this.#safeUpdateStep(
      op.id,
      "validate_spec",
      "succeeded",
      "Service lifecycle action validated",
    );
    await this.#safeUpdateStep(
      op.id,
      "dispatch_ipc",
      "running",
      `Dispatching ${kind} over signed IPC`,
    );

    let gone = false;
    let execResult: DockerExecutionResult;
    if (kind === "service.restart") {
      execResult = await this.#restartOrRecreate(op, svc, rev, executor);
    } else {
      await executor.releaseFencingLease?.(siteFencingWorkloadId(svc.siteId)).catch(() => undefined);
      execResult = await executor.stopService(svc.id).catch((err: unknown): DockerExecutionResult => {
        // D8: a container that is gone is already stopped; it is recorded missing and nothing is created.
        if (extractErrorCode(err) !== "NOT_FOUND") throw err;
        gone = true;
        return { operationId: op.id, status: "succeeded" };
      });
    }

    await transitionOperation(db, op.id, "accepted");
    await this.#safeUpdateStep(
      op.id,
      "dispatch_ipc",
      "succeeded",
      `Runtime ${kind} completed`,
    );

    await transitionOperation(db, op.id, "reconciling", { leaseDurationMs: DEPLOY_LEASE_MS });
    await this.#safeUpdateStep(
      op.id,
      "reconcile_state",
      "running",
      "Reconciling observed container state",
    );

    const obs = await executor.getObservedState(svc.id);
    const expectedFallbackStatus = kind === "service.stop" ? "stopped" : "running";
    const observedStatus = gone
      ? "missing"
      : obs?.observedStatus ?? execResult.containerStatus ?? expectedFallbackStatus;
    const dockerRef =
      execResult.internalDockerRef ??
      (obs as { internalDockerRef?: string } | null)?.internalDockerRef;

    if (dockerRef) {
      await rebindDockerResourceTransactional(db, svc.id, dockerRef, observedStatus);
    }

    await recordObservedStateReconciliationTransactional(db, {
      serviceInstanceId: svc.id,
      observedStatus,
      observedRevisionHash: obs?.observedRevisionHash ?? rev?.specHash ?? null,
      outOfBandModified: Boolean(obs?.outOfBandModified),
      rawState: {
        restartCount: extractRestartCount(obs),
      },
      observedAt: obs?.observedAt ? new Date(obs.observedAt) : new Date(),
    });

    await this.#safeUpdateStep(
      op.id,
      "reconcile_state",
      "succeeded",
      `Service state converged (${observedStatus})`,
    );
    await settleOperation(db, op.id, { status: "succeeded" });
    await this.edgeRouteReconciler?.reconcileSite(svc.siteId).catch(() => undefined);
  }

  /** D8: a restart of a gone container creates it again from the stored revision, only after a set-up that succeeded. */
  async #restartOrRecreate(
    op: typeof operations.$inferSelect,
    svc: typeof serviceInstances.$inferSelect,
    rev: typeof stackRevisions.$inferSelect | undefined,
    executor: DockerExecutorPort,
  ): Promise<DockerExecutionResult> {
    // #7: the secret files are on tmpfs, gone after a reboot or a stop; the executor writes them again.
    const revisionSecrets = rev
      ? await resolveRevisionSecrets(this.dbClient.db, this.config, {
          organizationId: op.organizationId,
          siteId: svc.siteId,
          secretRefs: (rev.secretRefs ?? {}) as Record<string, string>,
        })
      : undefined;
    const boundEnv = await this.managedServices?.resolveSiteBoundServiceEnv(svc.siteId);
    const secrets =
      boundEnv && Object.keys(boundEnv.envSecrets).length > 0
        ? Object.freeze({ ...(revisionSecrets ?? {}), ...boundEnv.envSecrets })
        : revisionSecrets;
    try {
      return await (secrets && Object.keys(secrets).length > 0
        ? executor.restartService(svc.id, secrets)
        : executor.restartService(svc.id));
    } catch (err) {
      if (extractErrorCode(err) !== "NOT_FOUND") throw err;
      const db = this.dbClient.db;
      const provision = await latestSiteOperation(db, { siteId: svc.siteId, kind: "site.provision" });
      // A site whose delete ever started is not rebuilt, even when the delete failed halfway (R195 1.2).
      if (provision?.status !== "succeeded" || (await latestSiteOperation(db, { siteId: svc.siteId, kind: "site.delete" }))) throw err;
      const baseSpec = await buildApprovedServiceSpec(db, this.config, {
        organizationId: op.organizationId,
        serviceInstanceId: svc.id,
      });
      const spec = await this.#withSiteBoundServiceEnv(baseSpec);
      await renewOperationLease(db, op.id, DEPLOY_LEASE_MS);
      const result = await executor.deployService(spec);
      await recordDeployedState(db, executor, spec, result);
      return result;
    }
  }

  /** Merges bound managed/external service credentials transiently in memory right before deployService IPC. */
  async #withSiteBoundServiceEnv<T extends ApprovedServiceSpec>(baseSpec: T): Promise<T> {
    if (!this.managedServices) return baseSpec;
    const boundEnv = await this.managedServices.resolveSiteBoundServiceEnv(baseSpec.siteId);
    if (Object.keys(boundEnv.envSecrets).length === 0) return baseSpec;
    // Never persist merged credentials in DB, outbox payloads, audit rows, or logs.
    const mergedSecrets = Object.freeze({
      ...(baseSpec.resolvedSecrets ?? {}),
      ...boundEnv.envSecrets,
    });
    return Object.freeze({ ...baseSpec, resolvedSecrets: mergedSecrets });
  }

  async #executeHostMaintenance(
    op: typeof operations.$inferSelect,
    payload: Record<string, unknown>,
  ): Promise<void> {
    const targetHostId = (await this.#resolveTargetHostId(op, payload)) ?? op.resourceId;
    const hostAgent = await this.#hostAgentForHost(targetHostId);
    if (!hostAgent.isRuntimeAvailable) {
      throw new ControlPlaneError(
        hostAgent === this.hostAgent ? "NOT_SUPPORTED" : "NODE_TUNNEL_OFFLINE",
        hostAgent === this.hostAgent
          ? "Host agent runtime is unavailable"
          : `Outbound tunnel for host '${targetHostId}' (host-agent) is offline.`,
      );
    }

    const db = this.dbClient.db;
    const hostAction =
      typeof payload["hostAction"] === "string" ? payload["hostAction"] : "";
    const reason =
      typeof payload["reason"] === "string" && payload["reason"].length > 0
        ? payload["reason"]
        : undefined;

    const command = createApprovedHostMaintenanceCommand({
      hostId: targetHostId,
      action: hostAction,
      reason,
    });

    await this.#safeUpdateStep(
      op.id,
      "validate_spec",
      "succeeded",
      `Allowlisted maintenance action '${command.action}' validated`,
    );
    await this.#safeUpdateStep(
      op.id,
      "dispatch_ipc",
      "running",
      "Dispatching signed maintenance request to host-agent",
    );

    const result = await hostAgent.executeMaintenance(command);

    await transitionOperation(db, op.id, "accepted");
    if (result.status === "failed") {
      throw new ControlPlaneError(
        "INTERNAL_ERROR",
        result.output
          ? redactSensitiveString(result.output.slice(0, 500))
          : "Host maintenance execution reported failure",
      );
    }

    await this.#safeUpdateStep(
      op.id,
      "dispatch_ipc",
      "succeeded",
      `Maintenance action '${command.action}' completed`,
    );
    await this.#safeUpdateStep(
      op.id,
      "reconcile_state",
      "succeeded",
      result.output
        ? redactSensitiveString(result.output.slice(0, 500))
        : "Host maintenance verified",
    );
    await settleOperation(db, op.id, { status: "succeeded" });
  }

  async #executeHostSecurity(
    op: typeof operations.$inferSelect,
    payload: Record<string, unknown>,
  ): Promise<void> {
    const targetHostId = (await this.#resolveTargetHostId(op, payload)) ?? op.resourceId;
    const hostAgent = await this.#hostAgentForHost(targetHostId);
    if (!hostAgent.isRuntimeAvailable) {
      throw new ControlPlaneError(
        hostAgent === this.hostAgent ? "NOT_SUPPORTED" : "NODE_TUNNEL_OFFLINE",
        hostAgent === this.hostAgent
          ? "Host agent runtime is unavailable"
          : `Outbound tunnel for host '${targetHostId}' (host-agent) is offline.`,
      );
    }

    const db = this.dbClient.db;
    const policyRef =
      typeof payload["policyRef"] === "string" ? payload["policyRef"] : "";
    const reason =
      typeof payload["reason"] === "string" && payload["reason"].length > 0
        ? payload["reason"]
        : undefined;

    const command = createApprovedHostSecurityCommand({
      hostId: targetHostId,
      policyRef,
      reason,
    });

    await this.#safeUpdateStep(
      op.id,
      "validate_spec",
      "succeeded",
      `Allowlisted security policy '${command.policyRef}' validated`,
    );
    await this.#safeUpdateStep(
      op.id,
      "dispatch_ipc",
      "running",
      "Dispatching signed security policy request to host-agent",
    );

    const result = await hostAgent.executeSecurityPolicy(command);

    await transitionOperation(db, op.id, "accepted");
    if (result.status === "failed") {
      throw new ControlPlaneError(
        "INTERNAL_ERROR",
        result.output
          ? redactSensitiveString(result.output.slice(0, 500))
          : "Host security policy execution reported failure",
      );
    }

    await this.#safeUpdateStep(
      op.id,
      "dispatch_ipc",
      "succeeded",
      `Security policy '${command.policyRef}' completed`,
    );
    await this.#safeUpdateStep(
      op.id,
      "reconcile_state",
      "succeeded",
      result.output
        ? redactSensitiveString(result.output.slice(0, 500))
        : "Host security posture verified",
    );
    if (command.policyRef === "apply_dedicated_nftables_22_80_443" && hostAgent === this.hostAgent) {
      await this.firewall?.sync();
    }
    await settleOperation(db, op.id, { status: "succeeded" });
  }

  /**
   * Read-only crash recovery for ambiguous in-flight operations (TH-08 / AC-F2-07).
   * NEVER invokes mutating deployService / restartService / stopService / executeMaintenance / executeSecurityPolicy.
   */
  public async recoverUnknownOperations(
    now: Date = new Date(),
  ): Promise<UnknownRecoveryResult> {
    if (this.#activeRecoveryPromise !== null) {
      return this.#activeRecoveryPromise;
    }

    const promise = this.#executeUnknownRecovery(now);
    this.#activeRecoveryPromise = promise;
    try {
      return await promise;
    } finally {
      this.#activeRecoveryPromise = null;
    }
  }

  async #executeUnknownRecovery(now: Date): Promise<UnknownRecoveryResult> {
    const db = this.dbClient.db;
    // Requeue stale claims left by a stopped worker while the operation is still queued.
    await db.transaction(async (tx) => {
      const staleEvents = await tx
        .select({ id: outboxEvents.id })
        .from(outboxEvents)
        .innerJoin(
          operations,
          eq(operations.id, sql`${outboxEvents.payload}->>'operationId'`),
        )
        .where(
          and(
            eq(outboxEvents.status, "processing"),
            eq(operations.status, "queued"),
            or(isNull(operations.leaseExpiresAt), lte(operations.leaseExpiresAt, now)),
          ),
        )
        .for("update");

      if (staleEvents.length > 0) {
        await tx
          .update(outboxEvents)
          .set({ status: "pending", lockedAt: null })
          .where(
            inArray(
              outboxEvents.id,
              staleEvents.map((row) => row.id),
            ),
          );
      }
    });

    const newlyMarked = await markExpiredOperationsUnknownTransactional(db, now);

    const recoveryErrors: RecoveryError[] = [];
    if (this.#lastStackRepairAt === null || now.getTime() - this.#lastStackRepairAt >= STACK_REPAIR_INTERVAL_MS) {
      // Set before the call: a repair that fails waits its minute too.
      this.#lastStackRepairAt = now.getTime();
      try {
        await repairOrphanedAppStackStatusesTransactional(db, new Date(now.getTime() - STACK_REPAIR_AGE_MS));
        this.#loggedRecoveryFailures.delete(STACK_REPAIR_LOG_KEY);
      } catch (err) {
        // Never stops the pass: the operations below are still recovered.
        recoveryErrors.push({ kind: "stack.repair", operationId: null, errorCode: extractErrorCode(err) });
      }
    }

    const unknownOps = await db
      .select()
      .from(operations)
      .where(eq(operations.status, "unknown"))
      .orderBy(asc(operations.submittedAt));
    // Counts of operations no longer unknown (settled, unlocked by hand, deleted) go here, so the map never grows
    // beyond the operations in doubt.
    this.recoveryReads.retain(unknownOps.map((op) => op.id));

    let convergedSucceeded = 0;
    let convergedFailed = 0;

    for (const op of unknownOps) {
      try {
        if (op.kind === "site.domains") {
          // Only routes changed: the site keeps its status and the reconciler re-enqueues.
          await this.#convergeUnknownToFailed(op, SITE_DOMAINS_INTERRUPTED);
          convergedFailed += 1;
        } else if (op.kind === "site.tls.apply") {
          // Read-only: nothing is replayed. A lost answer may have been served, and a change that names no version still
          // to apply leaves the converge pass idle: raising the desired generation makes the next pass try to publish the
          // stored set again, which the executor accepts only if it still passes the SNI checks (otherwise `unconverged`).
          await this.#convergeUnknownToFailed(op, SITE_TLS_INTERRUPTED, false, async (tx) => void (await bumpTlsDesiredGeneration(tx)));
          convergedFailed += 1;
        } else if (op.kind === "site.files.archive" || op.kind === "site.files.extract") {
          // File archive/extract operations never leave the site degraded and are never blindly replayed.
          await this.#convergeUnknownToFailed(op, SITE_FILES_INTERRUPTED);
          convergedFailed += 1;
        } else if (op.kind === "site.wordpress.inspect") {
          // A check changes nothing on the site: fail it and let the customer ask again.
          await this.#convergeUnknownToFailed(op, SITE_WORDPRESS_INTERRUPTED);
          convergedFailed += 1;
        } else if (
          op.kind === "site.move" ||
          op.kind === "host.drain" ||
          op.kind === "site.failover_restore"
        ) {
          const outboxPayload = await this.#readOperationOutboxPayload(op.id);
          const recovered: { result: "succeeded" | "failed" | null } = { result: null };
          const finish = recoveryFinish(op.id, async (tx) => {
            recovered.result = await this.#finishRecoveredOperation(tx, op);
          });
          const outcome = await runWithRecoveryFinish(finish, async () => {
            if (op.kind === "site.move") {
              if (!this.siteMoveApplier) {
                throw new ControlPlaneError("NOT_SUPPORTED", "Site move recovery is not available");
              }
              return this.siteMoveApplier.recover(
                op,
                outboxPayload as unknown as SiteMoveOutboxPayload | undefined,
                this.recoveryReads,
              );
            }
            if (op.kind === "site.failover_restore") {
              if (!this.siteFailoverRestoreApplier) {
                throw new ControlPlaneError(
                  "NOT_SUPPORTED",
                  "Site failover restore recovery is not available",
                );
              }
              return this.siteFailoverRestoreApplier.recover(
                op,
                outboxPayload as unknown as SiteFailoverRestoreOutboxPayload | undefined,
                this.recoveryReads,
              );
            }
            if (!this.hostDrainApplier) {
              throw new ControlPlaneError("NOT_SUPPORTED", "Host drain recovery is not available");
            }
            return this.hostDrainApplier.recover(
              op,
              outboxPayload as unknown as HostDrainOutboxPayload | undefined,
              this.recoveryReads,
            );
          });
          // Leave pending and unconfirmed moves/drains in `unknown` (with lock held) for later recovery or break-glass unlock.
          if (outcome === "pending" || outcome === "unconfirmed") {
            continue;
          }
          this.recoveryReads.forget(op.id);
          if (!finish.ran) recovered.result = await this.#finishRecoveredOperation(db, op);
          if (recovered.result === "succeeded") {
            convergedSucceeded += 1;
          } else {
            convergedFailed += 1;
          }
        } else if (
          (BACKUP_OPERATION_KINDS as readonly string[]).includes(op.kind) ||
          op.kind === "site.wordpress.update" ||
          op.kind === WORDPRESS_IMPORT_KIND ||
          op.kind === HOST_JOB_KIND ||
          SITE_OPERATION_KINDS.has(op.kind) ||
          APP_STACK_RUNTIME_KINDS.includes(op.kind) ||
          op.kind === STACK_TASK_KIND
        ) {
          // Backup, update, import, site and host job recovery never replay a change; each settles what it can.
          // The outbox settle and the row are written by the transaction that ends the operation (#427): an applier
          // that ends it through `settleOperation` runs `finish` as that transaction's last write.
          const recovered: { result: "succeeded" | "failed" | null } = { result: null };
          const finish = recoveryFinish(op.id, async (tx) => {
            recovered.result = await this.#finishRecoveredOperation(tx, op);
          });
          const outcome = await runWithRecoveryFinish(finish, async () =>
            op.kind === STACK_TASK_KIND
              ? await this.#appStackTasks.recover(op, this.recoveryReads) // a read: the command of a run is never started again
              : APP_STACK_RUNTIME_KINDS.includes(op.kind)
              ? await this.#appStacks.recover(op, this.recoveryReads)
              : op.kind === HOST_JOB_KIND
              ? await (await hostJobs()).recoverHostJob(db, this.hostAgent, op)
              : SITE_OPERATION_KINDS.has(op.kind)
              ? await this.siteProvisioner.recover(op, this.recoveryReads) // a read: waits while the executor still changes the site (#438)
              : op.kind === "site.wordpress.update"
              ? await this.#wordpressApplier.recover(op, this.recoveryReads)
              : op.kind === WORDPRESS_IMPORT_KIND
                ? await this.#wordpressImportApplier.recover(op, this.recoveryReads)
                : await this.#backupsApplier.recover(op, this.recoveryReads),
          );
          if (outcome === "pending") {
            continue;
          }
          this.recoveryReads.forget(op.id);
          if (outcome === "unconfirmed") {
            // Closed by the bound on reads (issue #183): its own audit row is written with it.
            await this.#settleAssociatedOutboxEvents(op.id, "failed", RECOVERY_UNCONFIRMED_TEXT);
            convergedFailed += 1;
            continue;
          }
          // A path that ended the operation without running `finish` is written as before, in separate statements.
          if (!finish.ran) recovered.result = await this.#finishRecoveredOperation(db, op);
          if (recovered.result === "succeeded") {
            convergedSucceeded += 1;
          } else {
            convergedFailed += 1;
          }
        } else if (
          op.kind === "service.deploy" ||
          op.kind === "service.restart" ||
          op.kind === "service.stop"
        ) {
          const [svc] = await db
            .select()
            .from(serviceInstances)
            .where(eq(serviceInstances.id, op.resourceId))
            .limit(1);

          const hostId = await this.#resolveTargetHostId(op, {}, svc?.siteId ?? null);
          let executor: DockerExecutorPort;
          try {
            executor = await this.#executorForHost(hostId);
          } catch (err) {
            const giveUp = this.recoveryReads.failed(op.id, err);
            if (giveUp === null) continue;
            const closed = await closeUnconfirmedOperation(db, op.id, giveUp, (tx) =>
              this.#settleNonTerminalSteps(op.id, "failed", RECOVERY_UNCONFIRMED_TEXT, tx),
            );
            if (!closed) continue;
            this.recoveryReads.forget(op.id);
            await this.#settleAssociatedOutboxEvents(op.id, "failed", RECOVERY_UNCONFIRMED_TEXT);
            convergedFailed += 1;
            continue;
          }

          if (!executor.isRuntimeAvailable) {
            if (executor !== this.dockerExecutor) {
              const offlineErr = new ControlPlaneError(
                "NODE_TUNNEL_OFFLINE",
                "The server hosting this resource is temporarily unavailable. Try again in a moment.",
                {
                  retryable: true,
                  details: [
                    {
                      field: "hostId",
                      message: "The selected remote server is currently unreachable.",
                      reason: "node_tunnel_offline",
                    },
                  ],
                },
              );
              const giveUp = this.recoveryReads.failed(op.id, offlineErr);
              if (giveUp === null) continue;
              const closed = await closeUnconfirmedOperation(db, op.id, giveUp, (tx) =>
                this.#settleNonTerminalSteps(op.id, "failed", RECOVERY_UNCONFIRMED_TEXT, tx),
              );
              if (!closed) continue;
              this.recoveryReads.forget(op.id);
              await this.#settleAssociatedOutboxEvents(op.id, "failed", RECOVERY_UNCONFIRMED_TEXT);
              convergedFailed += 1;
              continue;
            }
            await this.#convergeUnknownToFailed(
              op,
              "Operation interrupted while Docker executor runtime was unavailable; read-only recovery could not verify target state",
            );
            convergedFailed += 1;
            continue;
          }

          const [currentRev] =
            svc?.currentRevisionId
              ? await db
                  .select()
                  .from(stackRevisions)
                  .where(eq(stackRevisions.id, svc.currentRevisionId))
                  .limit(1)
              : [undefined];

          // Strictly read-only inspection (AC-F2-07)
          let obs: Awaited<ReturnType<DockerExecutorPort["getObservedState"]>>;
          try {
            obs = await executor.getObservedState(op.resourceId);
          } catch (err) {
            // Executor IPC temporarily unreachable; preserve 'unknown' status and lockKey for the next pass, until a
            // read that waiting does not cure has failed for the whole bound (issue #183). Then the operation is closed
            // as not confirmed and its steps fail, nothing sent. As when the runtime is unavailable above, the service
            // row keeps what the request wrote (wanted status, revision): the drift reconciler reads what runs, and
            // with the lock released every action on the service is offered again.
            const giveUp = this.recoveryReads.failed(op.id, err);
            if (giveUp === null) continue;
            const closed = await closeUnconfirmedOperation(db, op.id, giveUp, (tx) =>
              this.#settleNonTerminalSteps(op.id, "failed", RECOVERY_UNCONFIRMED_TEXT, tx),
            );
            if (!closed) continue;
            this.recoveryReads.forget(op.id);
            await this.#settleAssociatedOutboxEvents(op.id, "failed", RECOVERY_UNCONFIRMED_TEXT);
            convergedFailed += 1;
            continue;
          }
          this.recoveryReads.answered(op.id);
          // The executor still runs this deploy, restart or stop (a deploy waits up to 840 s for the proxy, longer than
          // the API's wait): what it shows is half done, so settling now would release the lock under a live call.
          // Left unknown with its lock; the next pass reads again, and sends nothing (#331).
          if (obs?.changing) continue;

          const targetMatched =
            op.kind === "service.stop"
              ? obs !== null && obs.observedStatus === "stopped"
              : obs !== null &&
                obs.observedStatus === "running" &&
                Boolean(currentRev?.specHash) &&
                obs.observedRevisionHash === currentRev?.specHash &&
                !obs.outOfBandModified;

          if (targetMatched && obs !== null) {
            if (svc) {
              await recordObservedStateReconciliationTransactional(db, {
                serviceInstanceId: svc.id,
                observedStatus: obs.observedStatus,
                observedRevisionHash: obs.observedRevisionHash ?? null,
                outOfBandModified: Boolean(obs.outOfBandModified),
                rawState: {
                  restartCount: extractRestartCount(obs),
                  recoveredFromUnknown: true,
                },
                observedAt: obs.observedAt ? new Date(obs.observedAt) : now,
              });
            }

            await this.#settleNonTerminalSteps(
              op.id,
              "succeeded",
              "Verified via read-only crash recovery reconciliation (TH-08)",
            );

            await settleOperation(db, op.id, { status: "succeeded" }, async (tx) => {
              await appendAuditEvent(tx, {
                actorId: null,
                actorType: "system",
                organizationId: op.organizationId,
                action: "operation.recovered.succeeded",
                targetType: "operation",
                targetId: op.id,
                details: {
                  kind: op.kind,
                  resourceType: op.resourceType,
                  resourceId: op.resourceId,
                },
              });
            });

            await this.#settleAssociatedOutboxEvents(op.id, "succeeded");

            convergedSucceeded += 1;
          } else {
            const mismatchDetail =
              obs === null
                ? "target container was absent during read-only recovery"
                : `observed container status '${obs.observedStatus}' (hash=${String(obs.observedRevisionHash)}) did not match desired target`;
            await this.#convergeUnknownToFailed(
              op,
              `Operation interrupted before convergence: ${mismatchDetail} (TH-08)`,
              op.kind === "service.stop" && obs?.observedStatus === "running",
            );
            convergedFailed += 1;
          }
        } else if (op.kind === "panel.container.restart" || op.kind === PANEL_CONTAINER_APPLY_KIND) {
          // Docker may have finished the restart; Health shows the truth, the operation says interrupted.
          await this.#settleNonTerminalSteps(op.id, "failed", "The restart was interrupted.");
          await (op.kind === PANEL_CONTAINER_APPLY_KIND ? recoverPanelContainerApply(db, op) : recoverPanelContainerRestart(db, op));
          await this.#settleAssociatedOutboxEvents(op.id, "failed", "The restart was interrupted.");
          convergedFailed += 1;
        } else {
          await this.#convergeUnknownToFailed(
            op,
            `Host operation '${op.kind}' was interrupted in flight; automatic replay is prohibited (TH-08)`,
          );
          convergedFailed += 1;
        }
      } catch (err) {
        // One recovery that throws leaves its operation as it is and never blocks the next (R141).
        recoveryErrors.push({ kind: op.kind, operationId: op.id, errorCode: extractErrorCode(err) });
      }
    }

    this.#logRecoveryFailures(
      recoveryErrors,
      unknownOps.map((op) => op.id),
    );

    return {
      markedUnknown: newlyMarked.length,
      convergedSucceeded,
      convergedFailed,
      ...(recoveryErrors.length > 0 ? { recoveryErrors } : {}),
    };
  }

  async #convergeUnknownToFailed(
    op: typeof operations.$inferSelect,
    reasonMessage: string,
    stopNotDone = false,
    // Runs in the same transaction, after the operation is failed.
    write?: (tx: HostingPanelDatabase) => Promise<void>,
  ): Promise<void> {
    const db = this.dbClient.db;
    const sanitizedReason = redactSensitiveString(reasonMessage);

    // One transaction: the steps, the end of the operation, its outbox events and its row stand or fall together. A pass
    // that cannot write the row leaves the operation unknown for the next one, which reads it again (#427).
    await db.transaction(async (tx) => {
      const t = tx as unknown as typeof db;
      await this.#settleNonTerminalSteps(op.id, "failed", sanitizedReason, t);
      await transitionOperation(t, op.id, "failed", {
        errorCode: "OPERATION_INTERRUPTED",
        errorMessage: sanitizedReason,
      });
      // The container still runs after a Stop left in doubt: it is wanted running again (R196 1.1).
      if (stopNotDone) {
        await t
          .update(serviceInstances)
          .set({ desiredStatus: "running", updatedAt: new Date() })
          .where(eq(serviceInstances.id, op.resourceId));
      }
      await write?.(t);
      await this.#settleAssociatedOutboxEvents(op.id, "failed", sanitizedReason, t);
      await appendAuditEvent(t, {
        actorId: null,
        actorType: "system",
        organizationId: op.organizationId,
        action: "operation.recovered.failed",
        targetType: "operation",
        targetId: op.id,
        details: {
          kind: op.kind,
          resourceType: op.resourceType,
          resourceId: op.resourceId,
          errorCode: "OPERATION_INTERRUPTED",
          reason: sanitizedReason,
        },
      });
    });
  }

  /**
   * The outbox settle and the `operation.recovered.*` row of an operation an applier's recovery has ended: written in
   * the transaction that ended it, or, when the path did not run `finish`, in separate statements (#427). The row says
   * what the operation ended with.
   */
  async #finishRecoveredOperation(
    db: HostingPanelDatabase,
    op: typeof operations.$inferSelect,
  ): Promise<"succeeded" | "failed"> {
    const [settled] = await db
      .select({
        status: operations.status,
        errorCode: operations.errorCode,
        errorMessage: operations.errorMessage,
      })
      .from(operations)
      .where(eq(operations.id, op.id))
      .limit(1);
    if (settled?.status === "succeeded") {
      await this.#settleAssociatedOutboxEvents(op.id, "succeeded", undefined, db);
      await appendAuditEvent(db, {
        actorId: null,
        actorType: "system",
        organizationId: op.organizationId,
        action: "operation.recovered.succeeded",
        targetType: "operation",
        targetId: op.id,
        details: {
          kind: op.kind,
          resourceType: op.resourceType,
          resourceId: op.resourceId,
        },
      });
      return "succeeded";
    }
    const reason = settled?.errorMessage ?? SITE_BACKUPS_INTERRUPTED;
    const errorCode = settled?.errorCode ?? "OPERATION_INTERRUPTED";
    await this.#settleAssociatedOutboxEvents(op.id, "failed", reason, db);
    await appendAuditEvent(db, {
      actorId: null,
      actorType: "system",
      organizationId: op.organizationId,
      action: "operation.recovered.failed",
      targetType: "operation",
      targetId: op.id,
      details: {
        kind: op.kind,
        resourceType: op.resourceType,
        resourceId: op.resourceId,
        errorCode,
        reason,
      },
    });
    return "failed";
  }

  async #readOperationOutboxPayload(
    operationId: string,
  ): Promise<Record<string, unknown> | undefined> {
    const [evt] = await this.dbClient.db
      .select({ payload: outboxEvents.payload })
      .from(outboxEvents)
      .where(sql`${outboxEvents.payload}->>'operationId' = ${operationId}`)
      .limit(1);
    return evt?.payload && typeof evt.payload === "object"
      ? (evt.payload as Record<string, unknown>)
      : undefined;
  }

  async #settleAssociatedOutboxEvents(
    operationId: string,
    outcome: "succeeded" | "failed",
    errorMessage?: string,
    db: HostingPanelDatabase = this.dbClient.db,
  ): Promise<void> {
    const candidateEvents = await db
      .select()
      .from(outboxEvents)
      .where(inArray(outboxEvents.status, ["pending", "processing"]));

    for (const evt of candidateEvents) {
      const payload = (evt.payload ?? {}) as Record<string, unknown>;
      if (payload["operationId"] === operationId) {
        if (outcome === "succeeded") {
          await completeOutboxEvent(db, evt.id);
        } else {
          await failOutboxEvent(
            db,
            evt.id,
            errorMessage ?? "Operation converged to failed during recovery",
          );
        }
      }
    }
  }

  readonly #siteOperationIds = new Set<string>();

  async #safeUpdateStep(
    operationId: string,
    stepKey: string,
    status: OperationStepStatus,
    message?: string,
  ): Promise<void> {
    if (this.#siteOperationIds.has(operationId)) {
      message =
        status === "succeeded"
          ? (SITE_STEP_TEXT[stepKey] ?? "Done")
          : status === "running"
            ? "In progress"
            : "Could not finish this step";
    }
    try {
      await updateOperationStepTransactional(
        this.dbClient.db,
        operationId,
        stepKey,
        status,
        message,
      );
    } catch {
      // Ignore if operation was enqueued without this optional step key
    }
  }

  async #markRunningStepsUnknown(
    operationId: string,
    message: string,
    db: HostingPanelDatabase = this.dbClient.db,
  ): Promise<void> {
    const steps = await db
      .select()
      .from(operationSteps)
      .where(eq(operationSteps.operationId, operationId))
      .orderBy(asc(operationSteps.id));

    for (const step of steps) {
      if (step.status === "running") {
        await updateOperationStepTransactional(
          db,
          operationId,
          step.key,
          "unknown",
          message,
        );
      }
    }
  }

  async #failRemainingSteps(operationId: string, message: string): Promise<void> {
    const db = this.dbClient.db;
    const steps = await db
      .select()
      .from(operationSteps)
      .where(eq(operationSteps.operationId, operationId))
      .orderBy(asc(operationSteps.id));

    for (const step of steps) {
      if (step.status === "running" || step.status === "unknown") {
        await updateOperationStepTransactional(
          db,
          operationId,
          step.key,
          "failed",
          message,
        );
      } else if (step.status === "pending") {
        await updateOperationStepTransactional(
          db,
          operationId,
          step.key,
          "skipped",
          "Skipped due to prior step failure",
        );
      }
    }
  }

  async #settleNonTerminalSteps(
    operationId: string,
    targetStatus: "succeeded" | "failed",
    message: string,
    db: HostingPanelDatabase = this.dbClient.db,
  ): Promise<void> {
    const steps = await db
      .select()
      .from(operationSteps)
      .where(eq(operationSteps.operationId, operationId))
      .orderBy(asc(operationSteps.id));

    for (const step of steps) {
      if (
        step.status === "pending" ||
        step.status === "running" ||
        step.status === "unknown"
      ) {
        await updateOperationStepTransactional(
          db,
          operationId,
          step.key,
          targetStatus,
          message,
        );
      }
    }
  }
}
