import { randomUUID } from "node:crypto";
import { Inject, Injectable, Optional } from "@nestjs/common";
import {
  APP_AUDIT_ACTIONS,
  APP_AUDIT_TARGET_TYPES,
  APP_STACK_BUSY_STATUSES,
  ApprovedStackPlanSchema,
  StoredStackPlanSchema,
  appStackComponentProfile,
  redactSensitiveString,
  type AppStackStatus,
  type ApprovedStackPlan,
  type CertProblem,
  type DnsStatus,
} from "@hosting-panel/contracts";
import {
  ACTIVE_OPERATION_LOCK_STATUSES,
  and,
  appendAuditEvent,
  appStackComponents,
  appStackDomains,
  appStackRevisions,
  appStacks,
  asc,
  enqueueAppStackOperationTransactional,
  eq,
  getAppStackRevision,
  hostAllocations,
  hosts,
  inArray,
  isNotNull,
  isNull,
  listAppStackComponents,
  listAppStackDomains,
  listAppStackHostsByStackIds,
  listDeletedAppStacksWithArchive,
  listEdgeNodes,
  operations,
  or,
  recordAppStackComponentHealthTransactional,
  recordAppStackComponentWritableTransactional,
  sql,
  touchAppStackComponentWritableObservedTransactional,
  updateAppStackDomainState,
  type AppStackDomainRow,
  type AppStackHostInfo,
  type AppStackRow,
  type DatabaseClient,
  type HostingPanelDatabase,
} from "@hosting-panel/database";
import { isStackExecutor, type CertificateStatusReport, type DockerExecutorPort } from "@hosting-panel/executor-contracts";
import type { AppTemplateValidationOptions } from "@hosting-panel/policy-engine";
import { APP_TEMPLATE_VALIDATION_OPTIONS_TOKEN } from "../app-templates/app-template-validation-options.js";
import { canonicalRequestHash } from "../common/request-hash.js";
import { NodeRouterService, type ResolvedSiteExecutor } from "../nodes/node-router.service.js";
import {
  ControlPlaneLeaderService,
  loopLeaseTtlMs,
  runWithLeaderIfEnabled,
} from "../runtime/control-plane-leader.service.js";
import { OutboxWorkerService } from "../runtime/outbox-worker.service.js";
import type { DnsLookup } from "../sites/dns-check.js";
import { CERT_REQUEST_TIMEOUT_MS, dnsCheckDue, evaluateDns, failedRetryAt, nextDnsCheckAt, notLaterThan, orderGapPassed, retryAfterOrderGap } from "../sites/domain-policy.js";
import {
  CONTROL_PLANE_CONFIG_TOKEN,
  DATABASE_CLIENT_TOKEN,
  DNS_LOOKUP_TOKEN,
  DOCKER_EXECUTOR_TOKEN,
  type ControlPlaneRuntimeConfig,
} from "../tokens.js";
import { discardAppStackArchives } from "./app-stack-archive-discard.js";
import { readAppStackStatus } from "./app-stack-health-commands.js";
import { lastAppStackAction } from "./app-stack-last-action.js";
import { AppStackLinksApplier } from "./app-stack-links-applier.js";
import { AppStackRestartMemory } from "./app-stack-restart-memory.js";
import {
  APP_STACK_MEASURE_BATCH,
  APP_STACK_MEASURE_EVERY_MS,
  APP_STACK_OBSERVE_BATCH,
  APP_STACK_OBSERVE_PASS_BUDGET_MS,
  APP_STACK_ROUTE_REFRESH_BACKOFF_MS,
  APP_STACK_ROUTE_REFRESH_INTERVAL_MS,
  APP_STACK_ROUTES_KEY_PREFIX,
  appStackAddressesHash,
  appStackHealthRows,
  appStackRoutePlanKeeping,
  appStackRoutesFollowAddresses,
  appStackRoutesHash,
  appStackRoutesHealthOnly,
  appStackRoutesPending,
  appStackRoutesUnrecorded,
} from "./app-stack-runtime-policy.js";

const FAILURE_WINDOW_MS = 10 * 60_000;
const LOCAL_CERT_BUCKET = "__local__";
/** The deleted applications whose download archive the first pass releases; the rest follow the next start (#357). */
const ARCHIVE_RELEASE_BATCH = 50;
const OBSERVED_STATUSES: AppStackStatus[] = ["running", "degraded", "failed", "unknown"];
const noActiveOperation = sql`NOT EXISTS (SELECT 1 FROM ${operations} WHERE ${operations.lockKey} = 'stack:' || ${appStacks.id} AND ${inArray(operations.status, [...ACTIVE_OPERATION_LOCK_STATUSES])})`;
/** What makes a stack worth reading; the write checks it again, because the read in between takes seconds. */
const observable = and(isNull(appStacks.deletedAt), isNotNull(appStacks.appliedRevisionId), inArray(appStacks.status, OBSERVED_STATUSES), noActiveOperation);
/** An applied plan with a component that runs the `standard` profile: the only one whose writable layer is measured (issue #47). */
const hasStandardComponent = sql<boolean>`EXISTS (SELECT 1 FROM ${appStackRevisions}, jsonb_array_elements(${appStackRevisions.plan} -> 'components') AS component WHERE ${appStackRevisions.id} = ${appStacks.appliedRevisionId} AND ${appStackRevisions.stackId} = ${appStacks.id} AND component ->> 'profile' = 'standard')`;
/** A size is still kept for a component: it is cleared, or measured again, even when no standard component is left (issue #47). */
const hasKeptSize = sql<boolean>`EXISTS (SELECT 1 FROM ${appStackComponents} WHERE ${appStackComponents.stackId} = ${appStacks.id} AND ${appStackComponents.writableBytes} IS NOT NULL)`;
const hasDomainRows = sql<boolean>`EXISTS (SELECT 1 FROM ${appStackDomains} WHERE ${appStackDomains.stackId} = ${appStacks.id})`;

interface StackRef {
  readonly stackId: string;
  readonly organizationId: string;
  readonly appliedRevisionId: string | null;
}

interface ManagedStack extends StackRef {
  readonly hostId: string;
  readonly status: AppStackStatus;
  readonly appliedRoutesHash: string | null;
  readonly appliedAddressesHash: string | null;
  readonly targetIpv4s: readonly string[];
  readonly hasDomains: boolean;
  /** An operation runs: only failed orders are classified, nothing else moves. */
  readonly busy: boolean;
}

function evaluateDnsAgainstTargets(
  observed: { a: readonly string[]; aaaa: readonly string[] },
  targetIpv4s: readonly string[],
): DnsStatus {
  if (targetIpv4s.length <= 1) {
    return evaluateDns(observed, targetIpv4s[0] ?? "");
  }
  if (observed.a.length === 0) return "not_found";
  const allowed = new Set(targetIpv4s);
  if (observed.a.some((ip) => !allowed.has(ip))) return "points_elsewhere";
  if (observed.aaaa.length > 0) return "ipv6_conflict";
  return "ok";
}

type DomainStateSet = Parameters<typeof updateAppStackDomainState>[1]["set"];

/**
 * Every 60 s: component health of idle stacks, the size of the writable layer of the containers that can grow one, the
 * DNS/ACME state of stack addresses, and a system `stack.deploy` that only changes routes when a running stack's routes no
 * longer match the addresses of its healthy targets. It never starts, stops, restarts or recreates a component (a layer
 * that grows large is an alert for the administrators, never a reason to stop it, issue #47) and never writes
 * app_stacks.status. All entry points share one promise chain.
 */
@Injectable()
export class AppStackObserverService {
  #stopped = false;
  #timer: NodeJS.Timeout | null = null;
  #serial: Promise<unknown> = Promise.resolve();
  /** A full pass queued and not started yet: a call meanwhile joins it, so a long pass is followed by one pass, not one per tick. */
  #waitingPass: Promise<void> | null = null;
  /** The release of the archives a delete left behind ran in this process (#357). */
  #archivesReleased = false;
  readonly #certSeenAt = new Map<string, number>();
  /** Stack id → when its last route refresh was queued, and the fingerprint of its saved addresses and options then. */
  readonly #routesQueuedAt = new Map<string, { readonly at: number; readonly addresses: string }>();
  /** The restart counts of the containers at the passes before, to tell a container that loops from one that is slow (#367). */
  readonly #restarts = new AppStackRestartMemory();

  public constructor(
    @Inject(DATABASE_CLIENT_TOKEN) private readonly dbClient: DatabaseClient,
    @Inject(DOCKER_EXECUTOR_TOKEN) private readonly executor: DockerExecutorPort,
    @Inject(DNS_LOOKUP_TOKEN) private readonly dns: DnsLookup,
    @Inject(CONTROL_PLANE_CONFIG_TOKEN) private readonly config: ControlPlaneRuntimeConfig,
    @Inject(OutboxWorkerService) private readonly outboxWorker: OutboxWorkerService,
    @Optional() @Inject(AppStackLinksApplier) private readonly links: AppStackLinksApplier | null = null,
    @Optional() @Inject(APP_TEMPLATE_VALIDATION_OPTIONS_TOKEN) private readonly validation: AppTemplateValidationOptions | null = null,
    @Optional() @Inject(ControlPlaneLeaderService) private readonly leader?: ControlPlaneLeaderService,
    @Optional() @Inject(NodeRouterService) private readonly nodeRouter?: NodeRouterService,
  ) {}

  public startBackgroundLoop(): void {
    const intervalMs = this.config.domainReconcileIntervalMs;
    if (this.#stopped || this.#timer || !intervalMs || intervalMs <= 0) return;
    const ttlMs = loopLeaseTtlMs(intervalMs);
    this.#timer = setInterval(() => {
      if (this.#stopped) return;
      void runWithLeaderIfEnabled(
        this.leader,
        "loop:app-stack-observer",
        ttlMs,
        () => (this.#stopped ? undefined : this.reconcileOnce()),
      ).catch(() => undefined);
    }, intervalMs);
    this.#timer.unref();
  }

  public async stop(): Promise<void> {
    this.#stopped = true;
    if (this.#timer !== null) {
      clearInterval(this.#timer);
      this.#timer = null;
    }
    await this.#serial;
  }

  public reconcileOnce(now = new Date()): Promise<void> {
    if (this.#waitingPass !== null) return this.#waitingPass;
    const pass = this.#queue(() => {
      this.#waitingPass = null;
      return this.#run(null, now, () => false);
    });
    this.#waitingPass = pass;
    return pass;
  }

  /**
   * After a domain add/remove/check/update; `forceDnsIds` looks those addresses up now even when not due,
   * `optionsChanged` (ADR-0037) queues the refresh without waiting out the pause after a failed action, and
   * `routesQueued` wakes the worker for the refresh the caller queued in its own transaction.
   */
  public reconcileStack(
    organizationId: string,
    stackId: string,
    now: Date,
    opts: { readonly forceDnsIds?: readonly string[]; readonly optionsChanged?: boolean; readonly routesQueued?: boolean } = {},
  ): Promise<void> {
    if (opts.routesQueued === true) this.outboxWorker.triggerAsync();
    return this.#queue(() =>
      this.#run({ organizationId, stackId }, now, (id) => opts.forceDnsIds?.includes(id) ?? false, opts.optionsChanged === true),
    );
  }

  /**
   * ADR-0037: queues the route refresh in the caller's transaction, which holds the stack row, so no action can be
   * queued between a change of the addresses and their refresh. Only when the saved addresses are not what the route
   * file holds, or one is being removed; the caller has checked that the routes of the stack follow its addresses. True
   * when one was queued.
   */
  public async queueRoutesRefresh(
    tx: HostingPanelDatabase,
    stack: Pick<AppStackRow, "id" | "organizationId" | "appliedRevisionId" | "appliedRoutesHash" | "appliedAddressesHash">,
    now: Date,
  ): Promise<boolean> {
    if (this.config.runtimeBackend === "disabled" || stack.appliedRevisionId === null) return false;
    const ref = { organizationId: stack.organizationId, stackId: stack.id };
    const every = await listAppStackDomains(tx, { ...ref, includeRemoving: true });
    const domains = every.filter((row) => row.removalRequestedAt === null);
    // An address being removed frees its host name only with a route file published without it (issue #112).
    if (!appStackRoutesPending({ ...stack, domains }) && !appStackRoutesUnrecorded({ ...stack, domains }) && domains.length === every.length) return false;
    await this.#enqueueRefresh(tx, { ...ref, appliedRevisionId: stack.appliedRevisionId });
    this.#routesQueuedAt.set(stack.id, { at: now.getTime(), addresses: appStackAddressesHash(domains, null) });
    return true;
  }

  /**
   * Once per start (#357): a delete that the recovery or an unlock settled released no download archive (the runtime's own
   * delete does), so the executor may still hold one for an application that is gone. It asks for each of them again, outside
   * any transaction. Best effort: a refusal leaves the mark for the next start and the archive expires by itself (ADR-0038 K13);
   * it never stops the pass. Only deleted applications are looked at. It runs at the end of a full pass, within what is
   * left of the pass budget: what the budget leaves is asked by the next pass.
   */
  async #releaseDeletedArchives(passStart: number): Promise<void> {
    if (this.#archivesReleased) return;
    try {
      const stackIds = await listDeletedAppStacksWithArchive(this.dbClient.db, ARCHIVE_RELEASE_BATCH);
      let allAttempted = true;
      for (const stackId of stackIds) {
        if (Date.now() - passStart >= APP_STACK_OBSERVE_PASS_BUDGET_MS) return;
        let executor = this.executor;
        if (this.nodeRouter) {
          try {
            const resolved = await this.nodeRouter.getExecutorForAppStack(stackId, {
              requireAvailable: false,
            });
            if (resolved.isRemote && !resolved.executor.isRuntimeAvailable) {
              // Remote worker is offline: leave archive unreleased so a later pass retries once reconnected.
              allAttempted = false;
              continue;
            }
            executor = resolved.executor;
          } catch {
            allAttempted = false;
            continue;
          }
        }
        await discardAppStackArchives(this.dbClient.db, executor, stackId);
      }
      if (allAttempted) this.#archivesReleased = true;
    } catch {
      // The archives expire by themselves; the next pass tries to list them again.
    }
  }

  #queue(work: () => Promise<void>): Promise<void> {
    const run = this.#serial.then(work);
    this.#serial = run.catch(() => undefined);
    return run;
  }

  async #run(
    only: { readonly organizationId: string; readonly stackId: string } | null,
    now: Date,
    forceDns: (domainId: string) => boolean,
    optionsChanged = false,
  ): Promise<void> {
    if (this.config.runtimeBackend === "disabled") return;
    const passStart = Date.now();
    if (only === null) {
      await this.#observeHealth(now, passStart);
      // Links between a database and an application that are still to attach or to detach (ADR-0039).
      await this.links?.retry();
    }
    const db = this.dbClient.db;
    const rows = await db
      .select({
        stackId: appStacks.id,
        organizationId: appStacks.organizationId,
        hostId: hosts.id,
        status: appStacks.status,
        appliedRevisionId: appStacks.appliedRevisionId,
        appliedRoutesHash: appStacks.appliedRoutesHash,
        appliedAddressesHash: appStacks.appliedAddressesHash,
        ipv4Address: hosts.ipv4Address,
        publicIpv4: hosts.publicIpv4,
        clusterId: hosts.clusterId,
        nodeRoles: hosts.nodeRoles,
        transportMode: hosts.transportMode,
        networkExposure: hosts.networkExposure,
        hasDomains: hasDomainRows,
      })
      .from(appStacks)
      .innerJoin(hostAllocations, eq(hostAllocations.id, appStacks.hostAllocationId))
      .innerJoin(hosts, eq(hosts.id, hostAllocations.hostId))
      .where(
        and(
          isNull(appStacks.deletedAt),
          ...(only ? [eq(appStacks.id, only.stackId), eq(appStacks.organizationId, only.organizationId)] : []),
          or(isNotNull(appStacks.appliedRoutesHash), hasDomainRows),
        ),
      );
    const edgeIpsByCluster = new Map<string, readonly string[]>();
    const loadEdgeIps = async (clusterId: string): Promise<readonly string[]> => {
      const cached = edgeIpsByCluster.get(clusterId);
      if (cached) return cached;
      const edgeHosts = (await listEdgeNodes(db, clusterId)).filter(
        (edge) => edge.networkExposure !== "nat-outbound",
      );
      const ips = [
        ...new Set(
          edgeHosts
            .map((edge) => edge.publicIpv4?.trim() || edge.ipv4Address)
            .filter((ip) => ip.length > 0),
        ),
      ];
      edgeIpsByCluster.set(clusterId, ips);
      return ips;
    };
    const managed: ManagedStack[] = [];
    for (const { ipv4Address, publicIpv4, clusterId, nodeRoles, transportMode, networkExposure, ...r } of rows) {
      let targetIpv4s: readonly string[] = [publicIpv4?.trim() || ipv4Address];
      // Worker-only hosts, NAT-outbound workers, remote workers, and multi-Edge clusters resolve DNS against cluster public Edge nodes.
      if (clusterId !== null) {
        const edgeIps = await loadEdgeIps(clusterId);
        if (
          edgeIps.length > 0 &&
          (!nodeRoles.includes("edge") ||
            networkExposure === "nat-outbound" ||
            transportMode === "remote-outbound" ||
            edgeIps.length > 1)
        ) {
          targetIpv4s = edgeIps;
        }
      }
      managed.push({
        ...r,
        targetIpv4s,
        busy: (APP_STACK_BUSY_STATUSES as readonly AppStackStatus[]).includes(r.status),
      });
    }

    for (const stack of managed.filter((s) => !s.busy)) {
      if (only) await this.#checkDns(stack, now, forceDns);
      else await this.#checkDns(stack, now, forceDns).catch(() => undefined);
    }

    // Group managed stacks by physical host (collapsing local-uds hosts into one local bucket)
    // so ACME/certificate status is queried per host and offline remote workers are isolated cleanly.
    const resolvedByHost = new Map<string, ResolvedSiteExecutor | null>();
    for (const hostId of new Set(managed.map((s) => s.hostId))) {
      if (!this.nodeRouter) {
        resolvedByHost.set(hostId, { hostId, isRemote: false, executor: this.executor });
      } else {
        try {
          resolvedByHost.set(
            hostId,
            await this.nodeRouter.resolveHostExecutor(hostId, { requireAvailable: false }),
          );
        } catch {
          resolvedByHost.set(hostId, null);
        }
      }
    }

    const stacksByBucket = new Map<string, ManagedStack[]>();
    const executorByBucket = new Map<string, DockerExecutorPort>();
    for (const stack of managed) {
      const resolved = resolvedByHost.get(stack.hostId);
      if (!resolved) continue;
      const bucket = resolved.isRemote ? stack.hostId : LOCAL_CERT_BUCKET;
      const list = stacksByBucket.get(bucket);
      if (list) list.push(stack);
      else stacksByBucket.set(bucket, [stack]);
      if (!executorByBucket.has(bucket)) executorByBucket.set(bucket, resolved.executor);
    }

    let enqueued = false;
    for (const [bucket, bucketStacks] of stacksByBucket) {
      const executor = executorByBucket.get(bucket)!;
      const withDomains = bucketStacks.filter((s) => s.hasDomains);
      let report: CertificateStatusReport | null = null;
      if (withDomains.length > 0 && (bucket === LOCAL_CERT_BUCKET || executor.isRuntimeAvailable)) {
        const requestedAt = (
          await db
            .select({ at: appStackDomains.certRequestedAt })
            .from(appStackDomains)
            .where(and(inArray(appStackDomains.stackId, withDomains.map((s) => s.stackId)), eq(appStackDomains.certStatus, "requested")))
        )
          // An order stamped later than now (a clock that was ahead) counts as placed now: its failures are asked for from now.
          .map((r) => (r.at ? notLaterThan(r.at, now).getTime() : undefined))
          .filter((t): t is number => t !== undefined);
        const failuresSince = new Date(requestedAt.length > 0 ? Math.min(...requestedAt) : now.getTime() - FAILURE_WINDOW_MS);
        // The site reconciler owns the panel_certificate heartbeat: a failed read only skips this host for this pass.
        report = await executor.getCertificateStatus({ failuresSince: failuresSince.toISOString() }).catch(() => null);
      }

      const isRemoteBucket = bucket !== LOCAL_CERT_BUCKET;
      for (const stack of bucketStacks) {
        const work = async () => {
          if (stack.hasDomains) {
            if (report === null) return;
            // On remote workers without local ACME (panel === null), keep centralized broker certs intact.
            if (!isRemoteBucket || report.acmeEnabled) {
              await this.#updateCertificates(stack, now, report);
            }
          }
          let effectiveAcmeEnabled = report?.acmeEnabled ?? false;
          if (isRemoteBucket && !effectiveAcmeEnabled && stack.hasDomains) {
            const stackDomains = await listAppStackDomains(db, stack);
            effectiveAcmeEnabled = stackDomains.some(
              (d) => d.certStatus === "active" && d.certExpiresAt !== null && d.certExpiresAt > now,
            );
          }
          enqueued = (await this.#refreshRoutes(stack, now, effectiveAcmeEnabled, optionsChanged)) || enqueued;
        };
        if (only) await work();
        else await work().catch(() => undefined);
      }
    }
    if (enqueued) this.outboxWorker.triggerAsync();
    // Last, within what is left of the pass budget: a size read can take up to the IPC timeout on the very layers it
    // looks for, and the links, the DNS, the certificates and the routes must not wait behind it.
    if (only === null) {
      await this.#measureWritable(now, passStart);
      // Last of all: up to ARCHIVE_RELEASE_BATCH calls to an executor that may be slow must delay no observation.
      await this.#releaseDeletedArchives(passStart);
    }
  }

  /**
   * Oldest observation first, at most APP_STACK_OBSERVE_BATCH applied stacks; a failed read records `unknown` now, so
   * the stack moves to the back of the queue instead of starving the others.
   */
  async #observeHealth(now: Date, passStart: number): Promise<void> {
    if (!this.nodeRouter && !isStackExecutor(this.executor)) return;
    const db = this.dbClient.db;
    const oldest = sql`(SELECT min(${appStackComponents.healthObservedAt}) FROM ${appStackComponents} WHERE ${appStackComponents.stackId} = ${appStacks.id})`;
    const candidates: StackRef[] = await db
      .select({ stackId: appStacks.id, organizationId: appStacks.organizationId, appliedRevisionId: appStacks.appliedRevisionId })
      .from(appStacks)
      .where(observable)
      .orderBy(sql`${oldest} ASC NULLS FIRST`, asc(appStacks.id))
      .limit(APP_STACK_OBSERVE_BATCH);
    if (candidates.length === 0) return;

    const hostByStackId = this.nodeRouter
      ? await listAppStackHostsByStackIds(db, candidates.map((s) => s.stackId))
      : new Map<string, AppStackHostInfo>();
    const resolvedByHost = new Map<string | null, ResolvedSiteExecutor | null>();
    const resolveForStack = async (stackId: string): Promise<ResolvedSiteExecutor | null> => {
      if (!this.nodeRouter) return { hostId: null, isRemote: false, executor: this.executor };
      const hostId = hostByStackId.get(stackId)?.hostId ?? null;
      if (resolvedByHost.has(hostId)) return resolvedByHost.get(hostId) ?? null;
      try {
        const resolved = await this.nodeRouter.resolveHostExecutor(hostId, { requireAvailable: false });
        resolvedByHost.set(hostId, resolved);
        return resolved;
      } catch {
        resolvedByHost.set(hostId, null);
        return null;
      }
    };

    for (const stack of candidates) {
      if (Date.now() - passStart >= APP_STACK_OBSERVE_PASS_BUDGET_MS) break;
      const work = async () => {
        const resolved = await resolveForStack(stack.stackId);
        if (resolved !== null && !isStackExecutor(resolved.executor)) return;
        // The stored plan: this read sends the executor the ids of the stack and the commands of the health checks the
        // template version gives (readAppStackStatus below), never a plan, and only the keys and health checks of its
        // components are used, so a plan the whole rule refuses still has its health read (issue #247).
        const plan = await this.#observedPlan(stack);
        if (plan === null) return;
        // The reading is as old as the moment its read began: a change that settles during the read is newer than it.
        const readAt = new Date(now.getTime() + (Date.now() - passStart));
        // Offline/unresolvable remote worker: record unknown without probing local Docker or stalling on offline RPC,
        // so the stack moves to the back of the queue instead of starving healthy hosts.
        const port =
          resolved === null || (resolved.isRemote && !resolved.executor.isRuntimeAvailable) || !isStackExecutor(resolved.executor)
            ? null
            : resolved.executor;
        const observed =
          port === null
            ? null
            : await readAppStackStatus({ db, validation: this.validation ?? undefined }, port, stack, plan).catch(() => null);
        await db.transaction(async (tx) => {
          // Lock the row, then look again in a second statement (a single locking select would test the old snapshot): a
          // stop, a delete or an operation that committed during the read is seen, one that comes later waits for this commit.
          const scope = and(eq(appStacks.id, stack.stackId), eq(appStacks.organizationId, stack.organizationId));
          const [locked] = await tx.select({ id: appStacks.id }).from(appStacks).where(scope).for("update");
          if (locked === undefined) return;
          const [still] = await tx.select({ id: appStacks.id }).from(appStacks).where(and(scope, observable)).limit(1);
          if (still === undefined) return;
          await recordAppStackComponentHealthTransactional(tx, {
            organizationId: stack.organizationId,
            stackId: stack.stackId,
            observedAt: readAt,
            components:
              observed === null
                ? plan.components.map((c) => ({ componentKey: c.key, health: "unknown" as const }))
                : appStackHealthRows(plan, observed, "observer", this.#restarts.looping(stack.stackId, observed, readAt.getTime())),
          });
        });
      };
      await work().catch(() => undefined);
    }
  }

  /**
   * The size of the writable layer of the containers of an application that has a `standard` component (issue #47), for
   * the administrators' alert. After the health pass and inside its budget: at most APP_STACK_MEASURE_BATCH applications
   * per pass, one after the other, the one measured longest ago first, and one again only after APP_STACK_MEASURE_EVERY_MS.
   * An application that no longer has a `standard` component but still keeps a size is taken too, to clear it (nothing is
   * asked of the Engine for it), so the alert closes.
   * It reads and stores; it never starts, stops, restarts or recreates anything, whatever the size. A read that failed keeps
   * the sizes known and only moves the time, so the application goes to the back of the queue.
   */
  async #measureWritable(now: Date, passStart: number): Promise<void> {
    if (!this.nodeRouter && !isStackExecutor(this.executor)) return;
    const db = this.dbClient.db;
    // The oldest time of a row that has one, as the health pass reads it: a row no measure writes (a component the applied
    // plan does not have yet) must not keep the stack due for ever, and only a stack with no time at all is never measured.
    const measuredAt = sql`(SELECT min(${appStackComponents.writableObservedAt}) FROM ${appStackComponents} WHERE ${appStackComponents.stackId} = ${appStacks.id})`;
    const dueBefore = new Date(now.getTime() - APP_STACK_MEASURE_EVERY_MS);
    const candidates: StackRef[] = await db
      .select({ stackId: appStacks.id, organizationId: appStacks.organizationId, appliedRevisionId: appStacks.appliedRevisionId })
      .from(appStacks)
      .where(and(observable, or(hasStandardComponent, hasKeptSize), sql`(${measuredAt} IS NULL OR ${measuredAt} <= ${dueBefore.toISOString()}::timestamptz)`))
      .orderBy(sql`${measuredAt} ASC NULLS FIRST`, asc(appStacks.id))
      .limit(APP_STACK_MEASURE_BATCH);
    if (candidates.length === 0) return;

    const hostByStackId = this.nodeRouter
      ? await listAppStackHostsByStackIds(db, candidates.map((s) => s.stackId))
      : new Map<string, AppStackHostInfo>();
    const resolvedByHost = new Map<string | null, ResolvedSiteExecutor | null>();
    const resolveForStack = async (stackId: string): Promise<ResolvedSiteExecutor | null> => {
      if (!this.nodeRouter) return { hostId: null, isRemote: false, executor: this.executor };
      const hostId = hostByStackId.get(stackId)?.hostId ?? null;
      if (resolvedByHost.has(hostId)) return resolvedByHost.get(hostId) ?? null;
      try {
        const resolved = await this.nodeRouter.resolveHostExecutor(hostId, { requireAvailable: false });
        resolvedByHost.set(hostId, resolved);
        return resolved;
      } catch {
        resolvedByHost.set(hostId, null);
        return null;
      }
    };

    for (const stack of candidates) {
      if (Date.now() - passStart >= APP_STACK_OBSERVE_PASS_BUDGET_MS) break;
      const work = async () => {
        const resolved = await resolveForStack(stack.stackId);
        if (resolved !== null && !isStackExecutor(resolved.executor)) return;
        const plan = await this.#observedPlan(stack);
        // As old as the moment the read began: a change that settles during the read is newer than it.
        const readAt = new Date(now.getTime() + (Date.now() - passStart));
        const standard = new Set(plan === null ? [] : plan.components.filter((c) => appStackComponentProfile(c) === "standard").map((c) => c.key));
        // A plan that cannot be read is not asked about: it is tried again after the quarter hour, like a failed read. A plan
        // with no standard component has nothing to ask either: the sizes it still keeps are cleared below.
        const asked = plan !== null && standard.size > 0;
        const answer =
          !asked || resolved === null || (resolved.isRemote && !resolved.executor.isRuntimeAvailable) || !isStackExecutor(resolved.executor)
            ? null
            : await resolved.executor.getAppStackWritableSizes({ stackId: stack.stackId, organizationId: stack.organizationId }).catch(() => null);
        await db.transaction(async (tx) => {
          // The same lock and second look as the health write: a stop, a delete or an operation that committed during the
          // read is seen, and one that comes later waits for this commit.
          const scope = and(eq(appStacks.id, stack.stackId), eq(appStacks.organizationId, stack.organizationId));
          const [locked] = await tx.select({ id: appStacks.id }).from(appStacks).where(scope).for("update");
          if (locked === undefined) return;
          const [still] = await tx.select({ id: appStacks.id }).from(appStacks).where(and(scope, observable)).limit(1);
          if (still === undefined) return;
          const ref = { organizationId: stack.organizationId, stackId: stack.stackId, observedAt: readAt };
          const rows = (await listAppStackComponents(tx, ref)).map((c) => c.componentKey);
          if (plan === null || (asked && answer === null)) {
            await touchAppStackComponentWritableObservedTransactional(tx, { ...ref, componentKeys: plan === null ? rows : plan.components.map((c) => c.key) });
            return;
          }
          const sizes = new Map((answer?.components ?? []).map((c) => [c.componentKey, c.writableBytes]));
          await recordAppStackComponentWritableTransactional(tx, {
            ...ref,
            // A strict component's root filesystem is read-only: nothing is kept for it, and neither for a row the applied
            // plan has no standard component for (a rollback to a version 1 plan, a profile changed to strict, a component
            // of the desired plan only). A standard one the answer does not name, or names with no size, is unknown now,
            // not a size that still holds.
            components: [...new Set([...plan.components.map((c) => c.key), ...rows])].map((componentKey) => ({
              componentKey,
              writableBytes: standard.has(componentKey) ? (sizes.get(componentKey) ?? null) : null,
            })),
          });
        });
      };
      await work().catch(() => undefined);
    }
  }

  /** The whole rule: what is published through the proxy reaches the executor, so a plan it refuses is not used. */
  async #appliedPlan(stack: StackRef): Promise<ApprovedStackPlan | null> {
    const parsed = ApprovedStackPlanSchema.safeParse(await this.#storedPlan(stack));
    return parsed.success ? parsed.data : null;
  }

  /** The stored reading, for the health pass only (issue #247): it never sends a plan anywhere. */
  async #observedPlan(stack: StackRef): Promise<ApprovedStackPlan | null> {
    const parsed = StoredStackPlanSchema.safeParse(await this.#storedPlan(stack));
    return parsed.success ? parsed.data : null;
  }

  async #storedPlan(stack: StackRef): Promise<unknown> {
    if (stack.appliedRevisionId === null) return null;
    const revision = await getAppStackRevision(this.dbClient.db, { ...stack, revisionId: stack.appliedRevisionId });
    return revision?.plan;
  }

  async #checkDns(stack: ManagedStack, now: Date, force: (domainId: string) => boolean): Promise<void> {
    const db = this.dbClient.db;
    for (const row of await listAppStackDomains(db, stack)) {
      if (!force(row.id) && !dnsCheckDue(row, now)) continue;
      let observed = { a: [] as string[], aaaa: [] as string[] };
      let status: DnsStatus;
      try {
        observed = await this.dns.lookup(row.hostname);
        status = evaluateDnsAgainstTargets(observed, stack.targetIpv4s);
      } catch {
        status = "lookup_failed";
      }
      await updateAppStackDomainState(db, {
        domainId: row.id,
        set: {
          dnsStatus: status,
          dnsObserved: observed,
          dnsCheckedAt: now,
          dnsAttempts: status === "ok" ? 0 : row.dnsAttempts + 1,
          dnsNextCheckAt: nextDnsCheckAt(now, status, row.dnsAttempts),
        },
      });
    }
  }

  async #updateCertificates(stack: ManagedStack, now: Date, report: CertificateStatusReport): Promise<void> {
    // CP-01: an unreadable or half-written store never moves a certificate state.
    if (!report.readable) return;
    const stored = new Map(report.certificates.map((c) => [c.hostname, c]));

    for (const row of await listAppStackDomains(this.dbClient.db, stack)) {
      // An order time later than now (a clock that ran ahead) is read as now and stored as now, in any state, so the
      // 15-minute gap ends 15 minutes later instead of waiting for the clock. A failed row's retry time moves to the end
      // of that gap when it is earlier, so the page does not promise a time that has passed (#298).
      if (row.certRequestedAt && row.certRequestedAt > now) {
        const retryAt = row.certStatus === "failed" ? retryAfterOrderGap(row.certRetryAt, now) : row.certRetryAt;
        await this.#transition(row, { certRequestedAt: now, ...(retryAt === row.certRetryAt ? {} : { certRetryAt: retryAt }) });
        row.certRequestedAt = now;
        row.certRetryAt = retryAt;
      }
      const cert = stored.get(row.hostname);
      // A busy stack's failing name must lose its resolver, or every proxy reload re-orders it.
      if (stack.busy && (row.certStatus !== "requested" || cert)) continue;
      const failures = report.failures
        .filter((f) => f.hostname === row.hostname)
        .sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
      // DNS-01 needs no A record, only the proxy's DNS resolver.
      const dnsReady = row.certChallenge === "dns-01" ? report.dnsChallenge === true : row.dnsStatus === "ok";

      if (cert) {
        const expiresAt = new Date(cert.notAfter);
        // A new certificate always brings a new expiry: that stands in for the serial, which is not stored.
        const isNew = row.certStatus !== "active" || row.certExpiresAt?.getTime() !== expiresAt.getTime();
        if (isNew) {
          const ok = await this.#transition(row, {
            certStatus: "active",
            certExpiresAt: expiresAt,
            certTrusted: report.trusted,
            certProblem: null,
            certAttempts: 0,
            certRetryAt: null,
          });
          if (ok) {
            this.#certSeenAt.set(row.id, now.getTime());
            await this.#audit(stack, row, "site.certificate.issued", {
              hostname: row.hostname,
              serialNumber: cert.serialNumber,
              expiresAt: expiresAt.toISOString(),
            });
          }
          continue;
        }
        const seenAt = this.#certSeenAt.get(row.id) ?? 0;
        const renewFailure = failures.find((f) => f.kind === "renew" && Date.parse(f.at) > seenAt);
        const problem = renewFailure?.problem ?? row.certProblem;
        if (problem !== row.certProblem || report.trusted !== row.certTrusted) {
          await this.#transition(row, { certProblem: problem, certTrusted: report.trusted });
        }
        continue;
      }

      if (row.certStatus === "active") {
        // The store lost it (e.g. a CA switch): Traefik re-obtains it under the same resolver.
        await this.#transition(row, { certStatus: "requested", certRequestedAt: now });
        continue;
      }

      if (row.certStatus === "requested") {
        const since = row.certRequestedAt?.getTime() ?? 0;
        const failure = failures.find((f) => Date.parse(f.at) >= since);
        if (failure) {
          await this.#fail(stack, row, failure.problem, failure.detail, now);
        } else if (
          now.getTime() - since >= CERT_REQUEST_TIMEOUT_MS &&
          // CP-01: a row whose real certificate is still valid keeps its resolver (e.g. the store lost it).
          !(row.certExpiresAt !== null && row.certExpiresAt > now)
        ) {
          await this.#fail(stack, row, "other", "No certificate and no reported failure within 10 minutes", now);
        } else if (!dnsReady && row.certExpiresAt === null) {
          // Only a fresh request is DNS-gated; a re-request of a lost certificate (expiry kept) stays.
          await this.#transition(row, { certStatus: "none" });
        }
        continue;
      }

      const due = row.certStatus === "none" || (row.certRetryAt !== null && row.certRetryAt <= now);
      // At most one order per 15 min, even when DNS flaps and requested→none is followed by "Check now".
      const gapOk = orderGapPassed(row.certRequestedAt, now);
      if (due && gapOk && dnsReady && row.status === "active" && report.acmeEnabled) {
        // certExpiresAt null marks a fresh request (see the DNS gate above).
        const ok = await this.#transition(row, { certStatus: "requested", certRequestedAt: now, certExpiresAt: null });
        if (ok) await this.#audit(stack, row, "site.certificate.requested", { hostname: row.hostname, challenge: row.certChallenge });
      }
    }
  }

  async #fail(stack: ManagedStack, row: AppStackDomainRow, problem: CertProblem, detail: string, now: Date): Promise<void> {
    // Never earlier than a retry already scheduled (within the longest backoff); only "Check now" may bring it forward.
    const retryAt = failedRetryAt(now, problem, row.certAttempts, row.certRetryAt);
    const ok = await this.#transition(row, {
      certStatus: "failed",
      certProblem: problem,
      certAttempts: row.certAttempts + 1,
      certRetryAt: retryAt,
    });
    // Raw ACME text is admin-only (customers lack audit.read), redacted and capped at 1 KiB.
    if (ok) {
      await this.#audit(stack, row, "site.certificate.failed", {
        hostname: row.hostname,
        problem,
        detail: redactSensitiveString(detail).slice(0, 1024),
        challenge: row.certChallenge,
      });
    }
  }

  /** Guarded on the state we read: false means another writer won, and the change is dropped. */
  #transition(row: AppStackDomainRow, set: DomainStateSet): Promise<boolean> {
    return updateAppStackDomainState(this.dbClient.db, { domainId: row.id, expect: { certStatus: row.certStatus }, set });
  }

  /** Site action names, so the 24 h certificate throttle (action + hostname) is shared with sites. */
  #audit(stack: ManagedStack, row: AppStackDomainRow, action: string, details: Record<string, unknown>) {
    return appendAuditEvent(this.dbClient.db, {
      actorId: null,
      actorType: "system",
      organizationId: stack.organizationId,
      action,
      targetType: APP_AUDIT_TARGET_TYPES.domain,
      targetId: row.id,
      details,
    });
  }

  /**
   * Returns true when a route refresh (a routes-only system stack.deploy of the applied revision) was queued. A newer
   * desired revision that was not installed does not hold it: the refresh publishes the revision that runs.
   */
  async #refreshRoutes(stack: ManagedStack, now: Date, acmeEnabled: boolean, optionsChanged: boolean): Promise<boolean> {
    const { appliedRevisionId } = stack;
    if (stack.status !== "running" && stack.status !== "degraded") return false;
    const db = this.dbClient.db;
    // The last action on the application, as the address and option changes read it (a run of a task, or a prune or a download
    // that has finished, is none: it does not touch the routes, and it must not hide a stop that did not finish).
    const last = await lastAppStackAction(db, stack.stackId);
    if (!appStackRoutesFollowAddresses(stack, last)) return false;
    const plan = await this.#appliedPlan(stack);
    if (plan === null) return false;
    const every = await listAppStackDomains(db, { ...stack, includeRemoving: true });
    // Issue #112: an address being removed keeps its host name until a route file without it is published, so the
    // refresh is retried after one that failed even when the routes it would publish are the stored ones.
    const removing = every.some((row) => row.removalRequestedAt !== null);
    const routes = { plan, domains: every.filter((row) => row.removalRequestedAt === null), now, acmeEnabled };
    // The saved addresses and options: they move only when the customer changes them, never with health.
    const addresses = appStackAddressesHash(routes.domains, null);
    const queued = this.#routesQueuedAt.get(stack.stackId);
    // Changed since the last refresh was queued or, when none was queued since the API started, since the last
    // successful publication (the stored fingerprint).
    const changed =
      queued !== undefined
        ? queued.addresses !== addresses
        : appStackRoutesPending({ ...stack, domains: routes.domains }) || appStackRoutesUnrecorded({ ...stack, domains: routes.domains });
    // A change of the options is the customer's own request, made once, and changed addresses are not a retry of the
    // refresh that failed: neither waits out the pause after a failed action.
    if (
      !optionsChanged &&
      !changed &&
      last?.status === "failed" &&
      last.completedAt &&
      now.getTime() - last.completedAt.getTime() < APP_STACK_ROUTE_REFRESH_BACKOFF_MS
    ) {
      return false;
    }
    // The refresh publishes the addresses of the targets that are healthy. A target stored `unknown` (its check has not
    // finished its first run, or it could not be read) is no evidence of a change: the routes published with or without
    // it are left as they are, so no refresh withdraws them for the minutes the check takes to pass (issue #377).
    const stored = await db
      .select({ componentKey: appStackComponents.componentKey, health: appStackComponents.health })
      .from(appStackComponents)
      .where(and(eq(appStackComponents.stackId, stack.stackId), eq(appStackComponents.organizationId, stack.organizationId)));
    const keysOf = (health: string) => new Set(stored.filter((c) => c.health === health).map((c) => c.componentKey));
    const { entries } = appStackRoutePlanKeeping({
      ...routes,
      include: keysOf("healthy"),
      undecided: keysOf("unknown"),
      appliedRoutesHash: stack.appliedRoutesHash,
    });
    // Routes that match the addresses but whose fingerprint is not the saved addresses' (published before the fingerprint
    // existed, issue #113, or a change the file does not show that a refresh missed or that failed, issue #275) are
    // refreshed once more, only to record it: the executor is called only when the routes differ. The refresh that
    // records it ends the case, so this cannot repeat.
    const pending = appStackRoutesPending({ ...stack, domains: routes.domains });
    if (!removing && !pending && (entries.length > 0 ? appStackRoutesHash(entries) : null) === stack.appliedRoutesHash) return false;
    // A flapping target is refreshed at most every five minutes; a change of the addresses (one removed) or of their
    // options never waits (a new path to a target the published routes leave out would otherwise read as a health change).
    if (
      queued !== undefined &&
      queued.addresses === addresses &&
      now.getTime() - queued.at < APP_STACK_ROUTE_REFRESH_INTERVAL_MS &&
      appStackRoutesHealthOnly({ ...routes, appliedRoutesHash: stack.appliedRoutesHash })
    ) {
      return false;
    }

    const { organizationId, stackId } = stack;
    try {
      await db.transaction((tx) => this.#enqueueRefresh(tx as unknown as HostingPanelDatabase, { organizationId, stackId, appliedRevisionId }));
      this.#routesQueuedAt.set(stackId, { at: now.getTime(), addresses });
      return true;
    } catch (err) {
      const code = (err as { code?: unknown } | null)?.code;
      if (code === "RESOURCE_LOCKED" || code === "INVALID_TRANSITION") return false; // The next pass retries.
      throw err;
    }
  }

  /** The routes-only system stack.deploy of the applied revision and its audit row, in the given transaction. */
  async #enqueueRefresh(
    tx: HostingPanelDatabase,
    stack: { readonly organizationId: string; readonly stackId: string; readonly appliedRevisionId: string | null },
  ): Promise<void> {
    const { organizationId, stackId, appliedRevisionId } = stack;
    const queued = await enqueueAppStackOperationTransactional(tx, {
      organizationId,
      stackId,
      kind: "stack.deploy",
      requestedByUserId: null,
      idempotencyKey: `${APP_STACK_ROUTES_KEY_PREFIX}${randomUUID().replace(/-/g, "")}`,
      requestHash: canonicalRequestHash({
        route: "app.stack.deploy",
        organizationId,
        stackId,
        body: { revisionId: appliedRevisionId, trigger: "routes" },
      }),
      revision: null,
      routesOnly: true,
      destroyData: false,
    });
    if (queued.idempotentReplay) return;
    await appendAuditEvent(tx, {
      actorType: "system",
      actorId: null,
      organizationId,
      action: APP_AUDIT_ACTIONS.stackDeploy,
      targetType: APP_AUDIT_TARGET_TYPES.stack,
      targetId: stackId,
      details: {
        operationId: queued.operation?.id ?? null,
        deploymentId: queued.deployment?.id ?? null,
        revisionId: appliedRevisionId,
        templateVersionId: queued.revision?.templateVersionId ?? null,
        status: queued.stack.status,
        trigger: "routes",
      },
    });
  }
}
