import { Inject, Injectable, Optional } from "@nestjs/common";
import {
  HOST_DRAIN_IDEMPOTENCY_KEY_PREFIX,
  PLATFORM_OPS_ORG_ID,
  type OperationStatus,
} from "@hosting-panel/contracts";
import {
  and,
  appendAuditEvent,
  asc,
  eq,
  hostAllocations,
  hosts,
  listHostedSitesForHost,
  nodePools,
  operations,
  renewOperationLease,
  settleOperation,
  sql,
  type DatabaseClient,
} from "@hosting-panel/database";
import {
  BACKUP_LEASE_MS,
  extractKnownErrorCode,
  updateOpenStep,
} from "../backups/site-backups-applier.js";
import { ControlPlaneError } from "../common/control-plane.error.js";
import { EdgeDnsReconcilerService } from "../dns/edge-dns-reconciler.service.js";
import { EdgeRouteReconcilerService } from "../edge/edge-route-reconciler.service.js";
import type { RecoveryOutcome, RecoveryReadBound } from "../runtime/recovery-read-bound.js";
import { SiteHaService } from "../sites/site-ha.service.js";
import { DATABASE_CLIENT_TOKEN } from "../tokens.js";
import {
  HOST_DRAIN_STEPS,
  buildActiveOrgIdsByHostId,
  selectBestDrainTargetHost,
  type HostDrainOutboxPayload,
  type HostDrainStepKey,
} from "./host-drain.service.js";
import { NodeRouterService } from "./node-router.service.js";

export type HostDrainOperationRef = Pick<
  typeof operations.$inferSelect,
  "id" | "organizationId" | "kind" | "resourceId"
> & {
  readonly targetHostId?: string | null;
};

interface FailedDrainSite {
  readonly siteId: string;
  readonly reason: string;
}

const ACTIVE_CHILD_STATUSES: ReadonlySet<OperationStatus> = new Set([
  "queued",
  "processing",
  "accepted",
  "reconciling",
]);

function escapeLikePattern(value: string): string {
  return value.replace(/[\\%_]/g, "\\$&");
}

@Injectable()
export class HostDrainApplier {
  public leaseMs = BACKUP_LEASE_MS;
  public pollMs = 2_000;
  public childTimeoutMs = 30 * 60_000;

  // Do NOT inject OutboxWorkerService here (circular DI); callers pass triggerOutbox on apply().
  public constructor(
    @Inject(DATABASE_CLIENT_TOKEN) private readonly dbClient: DatabaseClient,
    @Inject(SiteHaService) private readonly siteHa: SiteHaService,
    @Optional() @Inject(NodeRouterService) private readonly nodeRouter?: NodeRouterService,
    @Optional()
    @Inject(EdgeRouteReconcilerService)
    private readonly edgeRouteReconciler?: EdgeRouteReconcilerService,
    @Optional()
    @Inject(EdgeDnsReconcilerService)
    private readonly edgeDnsReconciler?: EdgeDnsReconcilerService,
  ) {}

  /** Executes a `host.drain` operation: excludes host from routing, evacuates sites sequentially, and finalizes state. */
  public async apply(
    op: HostDrainOperationRef,
    payload: HostDrainOutboxPayload,
    triggerOutbox?: () => void,
    signal?: AbortSignal,
  ): Promise<void> {
    const db = this.dbClient.db;
    const hostId = payload.hostId;

    // Step 1: validate_spec
    this.#throwIfAborted(signal);
    await this.#renewLeaseOrAmbiguous(op.id);
    await updateOpenStep(db, op.id, "validate_spec", "running", "Checking drain requirements");

    const [host] = await db.select().from(hosts).where(eq(hosts.id, hostId)).limit(1);
    if (!host || (host.status !== "draining" && host.status !== "drained")) {
      const reason = !host ? "host_not_found" : `host_status_${host.status}`;
      const message = !host
        ? "Host not found for drain."
        : "Host is no longer in draining state.";
      await this.#failBeforeEvacuation(op.id, hostId, payload.actorId, reason, message);
      return;
    }
    await updateOpenStep(db, op.id, "validate_spec", "succeeded", "Drain requirements checked");

    // Step 2: exclude_from_routing
    this.#throwIfAborted(signal);
    await this.#renewLeaseOrAmbiguous(op.id);
    await updateOpenStep(
      db,
      op.id,
      "exclude_from_routing",
      "running",
      "Excluding server from Edge routing and DNS",
    );
    await this.edgeRouteReconciler?.reconcileHost(hostId).catch(() => undefined);
    await this.edgeDnsReconciler?.reconcileHost(hostId).catch(() => undefined);
    await updateOpenStep(
      db,
      op.id,
      "exclude_from_routing",
      "succeeded",
      "Server excluded from routing",
    );

    // Step 3: evacuate_sites (sequentially so each site sees live allocations and keeps load controlled)
    this.#throwIfAborted(signal);
    await this.#renewLeaseOrAmbiguous(op.id);
    await updateOpenStep(db, op.id, "evacuate_sites", "running", "Evacuating hosted sites");

    const hostedSites = await listHostedSitesForHost(db, hostId);
    const movedSiteIds: string[] = [];
    const failedSiteIds: FailedDrainSite[] = [];

    for (const site of hostedSites) {
      this.#throwIfAborted(signal);
      await this.#renewLeaseOrAmbiguous(op.id);

      const targetHostId = payload.targetHostId ?? (await this.#selectLiveTargetHost(host, site));
      if (!targetHostId) {
        failedSiteIds.push({ siteId: site.siteId, reason: "no_drain_target_available" });
        continue;
      }

      // Uses reserved HOST_DRAIN_IDEMPOTENCY_KEY_PREFIX (#354).
      const drainMoveIdempotencyKey = `${HOST_DRAIN_IDEMPOTENCY_KEY_PREFIX}${op.id}:${site.siteId}`;
      let acceptedOperationId: string;
      try {
        const accepted = await this.siteHa.enqueueMoveSite(
          site.siteId,
          {
            targetHostId,
            ...(payload.backupTargetId ? { backupTargetId: payload.backupTargetId } : {}),
          },
          payload.actorId,
          drainMoveIdempotencyKey,
        );
        acceptedOperationId = accepted.operationId;
      } catch (err) {
        failedSiteIds.push({
          siteId: site.siteId,
          reason: extractKnownErrorCode(err) ?? "INTERNAL_ERROR",
        });
        continue;
      }

      triggerOutbox?.();

      const childOutcome = await this.#waitForChildMove(op.id, acceptedOperationId, signal);
      if (childOutcome.succeeded) {
        movedSiteIds.push(site.siteId);
      } else {
        failedSiteIds.push({ siteId: site.siteId, reason: childOutcome.reason });
      }
    }

    if (failedSiteIds.length === 0) {
      await updateOpenStep(
        db,
        op.id,
        "evacuate_sites",
        "succeeded",
        hostedSites.length === 0
          ? "No sites to evacuate"
          : `Evacuated ${String(movedSiteIds.length)} site(s)`,
      );
    } else {
      await updateOpenStep(
        db,
        op.id,
        "evacuate_sites",
        "failed",
        `Moved ${String(movedSiteIds.length)} site(s); ${String(failedSiteIds.length)} failed`,
      );
    }

    // Step 4: finalize_drain
    this.#throwIfAborted(signal);
    await this.#renewLeaseOrAmbiguous(op.id);
    await updateOpenStep(db, op.id, "finalize_drain", "running", "Finalizing server drain");

    const remainingSites = await listHostedSitesForHost(db, hostId);
    if (failedSiteIds.length === 0 && remainingSites.length === 0) {
      const settled = await settleOperation(db, op.id, { status: "succeeded" }, async (tx) => {
        await tx
          .update(hosts)
          .set({ status: "drained", updatedAt: new Date() })
          .where(and(eq(hosts.id, hostId), eq(hosts.status, "draining")));
        await updateOpenStep(tx, op.id, "finalize_drain", "succeeded", "Server drained");
        await appendAuditEvent(tx, {
          actorId: payload.actorId,
          actorType: payload.actorId ? "user" : "system",
          organizationId: PLATFORM_OPS_ORG_ID,
          action: "host.drain.finished",
          targetType: "host",
          targetId: hostId,
          details: {
            operationId: op.id,
            hostId,
            movedSiteIds,
            drained: true,
          },
        });
      });

      if (settled) {
        await this.edgeRouteReconciler?.reconcileHost(hostId).catch(() => undefined);
        await this.edgeDnsReconciler?.reconcileHost(hostId).catch(() => undefined);
      }
      return;
    }

    // Leave host in `draining` so traffic stays excluded and the operator can retry or inspect failures.
    const summary = `Host drain incomplete: ${String(failedSiteIds.length)} site move(s) failed, ${String(remainingSites.length)} site(s) remain on host.`;
    await settleOperation(
      db,
      op.id,
      { status: "failed", errorCode: "INTERNAL_ERROR", errorMessage: summary },
      async (tx) => {
        await updateOpenStep(tx, op.id, "finalize_drain", "failed", summary);
        await appendAuditEvent(tx, {
          actorId: payload.actorId,
          actorType: payload.actorId ? "user" : "system",
          organizationId: PLATFORM_OPS_ORG_ID,
          action: "host.drain.failed",
          targetType: "host",
          targetId: hostId,
          details: {
            operationId: op.id,
            hostId,
            movedSiteIds,
            failedSiteIds,
            remainingSiteCount: remainingSites.length,
          },
        });
      },
    );
  }

  /**
   * Read-only recovery check for an interrupted `host.drain`: waits while child `site.move`
   * operations remain active, settles when drained or completely evacuated without failed children.
   */
  public async recover(
    op: HostDrainOperationRef,
    payload?: HostDrainOutboxPayload,
    _reads?: RecoveryReadBound,
  ): Promise<RecoveryOutcome> {
    const db = this.dbClient.db;
    const hostId = payload?.hostId ?? op.targetHostId ?? op.resourceId;
    const childKeyPattern = `${HOST_DRAIN_IDEMPOTENCY_KEY_PREFIX}${escapeLikePattern(op.id)}:%`;

    const [hostRow, childOps, remainingSites] = await Promise.all([
      db.select({ status: hosts.status }).from(hosts).where(eq(hosts.id, hostId)).limit(1),
      db
        .select({
          id: operations.id,
          status: operations.status,
          resourceId: operations.resourceId,
        })
        .from(operations)
        .where(sql`${operations.idempotencyKey} LIKE ${childKeyPattern} ESCAPE '\\'`),
      listHostedSitesForHost(db, hostId),
    ]);

    const host = hostRow[0] ?? null;
    if (childOps.some((child) => ACTIVE_CHILD_STATUSES.has(child.status))) {
      return "pending";
    }

    const hasUnsuccessfulChild = childOps.some(
      (child) =>
        child.status === "failed" ||
        child.status === "cancelled" ||
        child.status === "unknown",
    );

    if (
      host &&
      (host.status === "drained" ||
        (host.status === "draining" && remainingSites.length === 0 && !hasUnsuccessfulChild))
    ) {
      const movedSiteIds = childOps
        .filter((child) => child.status === "succeeded")
        .map((child) => child.resourceId);

      const settled = await settleOperation(db, op.id, { status: "succeeded" }, async (tx) => {
        if (host.status !== "drained") {
          await tx
            .update(hosts)
            .set({ status: "drained", updatedAt: new Date() })
            .where(and(eq(hosts.id, hostId), eq(hosts.status, "draining")));
        }
        for (const stepKey of HOST_DRAIN_STEPS) {
          await updateOpenStep(tx, op.id, stepKey, "succeeded", "Verified during drain recovery");
        }
        await appendAuditEvent(tx, {
          actorId: payload?.actorId ?? null,
          actorType: "system",
          organizationId: PLATFORM_OPS_ORG_ID,
          action: "host.drain.finished",
          targetType: "host",
          targetId: hostId,
          details: {
            operationId: op.id,
            hostId,
            movedSiteIds,
            drained: true,
            recovered: true,
          },
        });
      });

      if (settled) {
        await this.edgeRouteReconciler?.reconcileHost(hostId).catch(() => undefined);
        await this.edgeDnsReconciler?.reconcileHost(hostId).catch(() => undefined);
      }
      return "settled";
    }

    return "unconfirmed";
  }

  async #selectLiveTargetHost(
    drainingHost: typeof hosts.$inferSelect,
    site: { readonly organizationId: string; readonly nodePoolId: string | null },
  ): Promise<string | null> {
    const db = this.dbClient.db;
    const [allHosts, allPools, allAllocations] = await Promise.all([
      db.select().from(hosts).orderBy(asc(hosts.name), asc(hosts.id)),
      db.select().from(nodePools),
      db.select().from(hostAllocations),
    ]);
    const poolById = new Map(allPools.map((pool) => [pool.id, pool]));
    const activeOrgIdsByHostId = buildActiveOrgIdsByHostId(allAllocations);

    const selected = selectBestDrainTargetHost({
      drainingHostId: drainingHost.id,
      drainingHostClusterId: drainingHost.clusterId ?? null,
      drainingHostFaultDomainId: drainingHost.faultDomainId ?? null,
      site,
      allHosts,
      poolById,
      activeOrgIdsByHostId,
      nodeRouter: this.nodeRouter,
    });
    return selected.selected ? selected.hostId : null;
  }

  async #waitForChildMove(
    drainOperationId: string,
    childOperationId: string,
    signal?: AbortSignal,
  ): Promise<{ readonly succeeded: true } | { readonly succeeded: false; readonly reason: string }> {
    const db = this.dbClient.db;
    const startedMs = Date.now();

    for (;;) {
      this.#throwIfAborted(signal);
      await this.#renewLeaseOrAmbiguous(drainOperationId);

      const [child] = await db
        .select({
          status: operations.status,
          errorCode: operations.errorCode,
        })
        .from(operations)
        .where(eq(operations.id, childOperationId))
        .limit(1);

      if (!child) {
        return { succeeded: false, reason: "operation_missing" };
      }
      if (child.status === "succeeded") {
        return { succeeded: true };
      }
      if (!ACTIVE_CHILD_STATUSES.has(child.status)) {
        return { succeeded: false, reason: child.errorCode ?? child.status };
      }

      if (Date.now() - startedMs >= this.childTimeoutMs) {
        throw new ControlPlaneError(
          "OPERATION_AMBIGUOUS",
          "Host drain timed out waiting for an active site move to finish.",
        );
      }

      await this.#delay(this.pollMs, signal);
    }
  }

  async #failBeforeEvacuation(
    operationId: string,
    hostId: string,
    actorId: string | null,
    reason: string,
    message: string,
  ): Promise<void> {
    const db = this.dbClient.db;
    await settleOperation(
      db,
      operationId,
      { status: "failed", errorCode: "VALIDATION_ERROR", errorMessage: message },
      async (tx) => {
        await updateOpenStep(tx, operationId, "validate_spec", "failed", message);
        for (const stepKey of HOST_DRAIN_STEPS.slice(1) as readonly HostDrainStepKey[]) {
          await updateOpenStep(tx, operationId, stepKey, "skipped", "Drain validation failed");
        }
        await appendAuditEvent(tx, {
          actorId,
          actorType: actorId ? "user" : "system",
          organizationId: PLATFORM_OPS_ORG_ID,
          action: "host.drain.failed",
          targetType: "host",
          targetId: hostId,
          details: {
            operationId,
            hostId,
            movedSiteIds: [],
            failedSiteIds: [],
            reason,
          },
        });
      },
    );
  }

  #throwIfAborted(signal?: AbortSignal): void {
    if (signal?.aborted) {
      throw new ControlPlaneError(
        "OPERATION_AMBIGUOUS",
        "Server shutting down during host drain.",
      );
    }
  }

  async #renewLeaseOrAmbiguous(operationId: string): Promise<void> {
    try {
      await renewOperationLease(this.dbClient.db, operationId, this.leaseMs);
    } catch {
      throw new ControlPlaneError(
        "OPERATION_AMBIGUOUS",
        "Could not renew host drain operation lease.",
      );
    }
  }

  #delay(ms: number, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) {
      return Promise.reject(
        new ControlPlaneError("OPERATION_AMBIGUOUS", "Server shutting down during host drain."),
      );
    }
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        clearTimeout(timer);
        reject(
          new ControlPlaneError(
            "OPERATION_AMBIGUOUS",
            "Server shutting down during host drain.",
          ),
        );
      };
      const timer = setTimeout(() => {
        signal?.removeEventListener("abort", onAbort);
        resolve();
      }, Math.max(0, ms));
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }
}
