import { Inject, Injectable, Optional } from "@nestjs/common";
import {
  canTransitionOperation,
  isTerminalOperationStatus,
  redactSensitiveString,
  type SiteHostRoute,
} from "@hosting-panel/contracts";
import {
  and,
  appendAuditEvent,
  enqueueOperationTransactional,
  eq,
  holdRoutesBeforePublish,
  latestSiteOperation,
  listSiteDomains,
  operationSteps,
  operations,
  renewOperationLease,
  serviceInstances,
  settleOperation,
  sites,
  transitionOperation,
  updateOperationStepTransactional,
  type DatabaseClient,
  type HostingPanelDatabase,
} from "@hosting-panel/database";
import type { DockerExecutorPort } from "@hosting-panel/executor-contracts";
import { ControlPlaneError } from "../common/control-plane.error.js";
import { EdgeRouteReconcilerService } from "../edge/edge-route-reconciler.service.js";
import { NodeRouterService } from "../nodes/node-router.service.js";
import { buildApprovedServiceSpec } from "../runtime/service-spec.js";
import { SITE_STEP_LEASE_MS, SiteJobFailedError } from "../runtime/site-provisioner.js";
import { findApiSiteType } from "../site-types/index.js";
import {
  CONTROL_PLANE_CONFIG_TOKEN,
  DATABASE_CLIENT_TOKEN,
  DOCKER_EXECUTOR_TOKEN,
  type ControlPlaneRuntimeConfig,
} from "../tokens.js";
import { SITE_DOMAINS_STEPS, buildSiteHostRoutes, certificateUsable, desiredWordpressUrl, routePlanHash } from "./domain-policy.js";

type SiteDomainsStep = (typeof SITE_DOMAINS_STEPS)[number]["key"];

// Shown to every org member: fixed texts only.
const STEP_DONE: Readonly<Record<SiteDomainsStep, string>> = {
  prepare: "Ready for the change",
  update_address: "Site address updated",
  publish: "Web addresses published",
};
const STEP_RUNNING = "In progress";
const STEP_NOTHING = "Nothing to change";
const STEP_FAILED = "Could not finish this step";
const STEP_SKIPPED = "Skipped due to prior step failure";
export const SITE_DOMAINS_FAILED = "The web address change did not finish. We'll try again shortly.";
export const SITE_DOMAINS_INTERRUPTED = "This change was interrupted. We'll try again shortly.";

/** Queues a site.domains run under the site lock, so it never overlaps any other site operation. */
export function enqueueSiteDomainsOperation(
  db: HostingPanelDatabase,
  input: {
    organizationId: string;
    siteId: string;
    requestedByUserId?: string;
    idempotencyKey?: string;
    targetHostId?: string | null;
  },
) {
  return enqueueOperationTransactional(db, {
    organizationId: input.organizationId,
    kind: "site.domains",
    resourceType: "site",
    resourceId: input.siteId,
    ...(input.requestedByUserId ? { requestedByUserId: input.requestedByUserId } : {}),
    ...(input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : {}),
    ...(input.targetHostId !== undefined ? { targetHostId: input.targetHostId } : {}),
    lockKey: `site:${input.siteId}`,
    steps: SITE_DOMAINS_STEPS,
  });
}

@Injectable()
export class SiteDomainsApplier {
  public constructor(
    @Inject(DATABASE_CLIENT_TOKEN) private readonly dbClient: DatabaseClient,
    @Inject(DOCKER_EXECUTOR_TOKEN) private readonly executor: DockerExecutorPort,
    @Inject(CONTROL_PLANE_CONFIG_TOKEN) private readonly config: ControlPlaneRuntimeConfig,
    @Optional() @Inject(NodeRouterService) private readonly nodeRouter?: NodeRouterService,
    @Optional() @Inject(EdgeRouteReconcilerService) private readonly edgeRouteReconciler?: EdgeRouteReconcilerService,
  ) {}

  /**
   * Publishes the site's route plan. When the site must change address, every host first serves
   * without redirects, then the address switches, then the final plan goes out: no redirect loop.
   * On failure the site keeps its status; the reconciler re-enqueues.
   */
  public async apply(op: typeof operations.$inferSelect): Promise<void> {
    const db = this.dbClient.db;
    const { organizationId, resourceId: siteId } = op;
    let current: SiteDomainsStep = "prepare";

    const step = async (key: SiteDomainsStep, work: (() => Promise<void>) | null): Promise<void> => {
      current = key;
      await renewOperationLease(db, op.id, SITE_STEP_LEASE_MS);
      if (!work) {
        await updateOperationStepTransactional(db, op.id, key, "skipped", STEP_NOTHING);
        return;
      }
      await updateOperationStepTransactional(db, op.id, key, "running", STEP_RUNNING);
      await work();
      await updateOperationStepTransactional(db, op.id, key, "succeeded", STEP_DONE[key]);
    };

    try {
      const [site] = await db
        .select()
        .from(sites)
        .where(and(eq(sites.id, siteId), eq(sites.organizationId, organizationId)))
        .limit(1);
      const [svc] = await db
        .select()
        .from(serviceInstances)
        .where(and(eq(serviceInstances.siteId, siteId), eq(serviceInstances.organizationId, organizationId)))
        .limit(1);
      const type = site ? findApiSiteType(site.siteType) : null;
      if (!site || !type || !svc) {
        throw new ControlPlaneError("NOT_FOUND", `Managed site '${siteId}' is incomplete`);
      }

      const now = new Date();
      const rows = await listSiteDomains(db, siteId);
      const spec = await buildApprovedServiceSpec(db, this.config, {
        organizationId,
        serviceInstanceId: svc.id,
        allocateUpstreamPort: false,
      });
      const resolved = this.nodeRouter
        ? op.targetHostId
          ? await this.nodeRouter.resolveHostExecutor(op.targetHostId)
          : await this.nodeRouter.getExecutorForSite(siteId)
        : { hostId: null, isRemote: false, executor: this.executor };
      const executor = resolved.executor;
      const { acmeEnabled } = await executor.getCertificateStatus({ failuresSince: now.toISOString() });
      const effectiveAcmeEnabled =
        acmeEnabled || (resolved.isRemote && rows.some((r) => r.certMode === "acme" && certificateUsable(r, now)));
      const primary = rows.find((r) => r.isPrimary && r.status === "active");
      const currentUrl = site.siteUrl ?? (primary ? `http://${primary.hostname}` : null);
      const wanted = desiredWordpressUrl(rows, now, currentUrl, effectiveAcmeEnabled);
      const provisioned = (await latestSiteOperation(db, { siteId, kind: "site.provision" }))?.status === "succeeded";
      const switchUrl = provisioned && wanted !== null && currentUrl !== null && wanted !== currentUrl;
      // A type with no address job is skipped like a site that needs no switch.
      const addressJob = switchUrl ? type.addressJob(site, wanted, currentUrl) : null;
      // The names are recorded first: a file the executor wrote whose answer is lost is still known to the panel.
      const publish = async (hosts: readonly SiteHostRoute[]): Promise<void> => {
        await holdRoutesBeforePublish(db, siteId, hosts);
        if (resolved.isRemote) {
          // Remote workers do not run Traefik ingress; route publishing goes through cluster edge nodes.
          await this.edgeRouteReconciler?.reconcileSite(siteId);
          return;
        }
        await executor.applySiteRoutes({
          siteId,
          serviceInstanceId: svc.id,
          containerName: spec.containerName,
          internalPort: spec.internalPort ?? 80,
          hosts,
        });
        await this.edgeRouteReconciler?.reconcileSite(siteId).catch(() => undefined);
      };

      const transition = buildSiteHostRoutes(rows, now, { transition: true, acmeEnabled: effectiveAcmeEnabled });
      await step("prepare", addressJob ? () => publish(transition) : null);

      await step(
        "update_address",
        addressJob
          ? async () => {
              const result = await executor.runSiteJob({
                jobId: `job_${op.id.replace(/^op_/, "")}_url`,
                kind: addressJob.kind,
                siteId,
                organizationId,
                serviceInstanceId: svc.id,
                params: addressJob.params,
              });
              if (result.exitCode !== 0) throw new SiteJobFailedError(result.exitCode, result.outputTail);
              // The site is on the new address now: a restart before publish must re-publish the
              // safe transition plan, and a retry must not run the switch again from a stale address.
              await db
                .update(sites)
                .set({
                  siteUrl: wanted,
                  appliedRoutes: transition,
                  appliedRoutesHash: routePlanHash(transition, wanted),
                  updatedAt: new Date(),
                })
                .where(eq(sites.id, siteId));
            }
          : null,
      );

      const final = buildSiteHostRoutes(rows, now, { acmeEnabled: effectiveAcmeEnabled });
      await step("publish", () => publish(final));

      // The routes are recorded as published only together with the operation's end.
      await settleOperation(db, op.id, { status: "succeeded" }, async (tx) => {
        await tx
          .update(sites)
          .set({
            appliedRoutes: final,
            appliedRoutesHash: routePlanHash(final, wanted),
            updatedAt: new Date(),
          })
          .where(eq(sites.id, siteId));
        await appendAuditEvent(tx, {
          actorId: null,
          actorType: "system",
          organizationId,
          action: "site.domains.applied",
          targetType: "site",
          targetId: siteId,
          details: { operationId: op.id, wordpressUrl: addressJob ? wanted : null },
        });
      });
      await this.edgeRouteReconciler?.reconcileSite(siteId).catch(() => undefined);
    } catch (err) {
      await this.#settleFailure(op, current, err);
      throw err;
    }
  }

  async #settleFailure(op: typeof operations.$inferSelect, failedStep: SiteDomainsStep, err: unknown): Promise<void> {
    const db = this.dbClient.db;
    const steps = await db.select().from(operationSteps).where(eq(operationSteps.operationId, op.id));
    for (const s of steps) {
      if (s.key === failedStep && !["succeeded", "failed", "skipped", "cancelled"].includes(s.status)) {
        await updateOperationStepTransactional(db, op.id, s.key, "failed", STEP_FAILED);
      } else if (s.status === "pending") {
        await updateOperationStepTransactional(db, op.id, s.key, "skipped", STEP_SKIPPED);
      }
    }
    const [latest] = await db.select().from(operations).where(eq(operations.id, op.id)).limit(1);
    if (latest && !isTerminalOperationStatus(latest.status) && canTransitionOperation(latest.status, "failed")) {
      const errorCode =
        err instanceof ControlPlaneError
          ? err.code
          : (err as { code?: unknown } | null)?.code === "NODE_TUNNEL_OFFLINE"
            ? "NODE_TUNNEL_OFFLINE"
            : "INTERNAL_ERROR";
      await transitionOperation(db, op.id, "failed", {
        errorCode,
        errorMessage: SITE_DOMAINS_FAILED,
      });
    }
    // Raw job output is admin-only (customers lack audit.read), redacted and capped at 1 KiB.
    const jobFailure = err instanceof SiteJobFailedError ? err : null;
    const raw = jobFailure ? jobFailure.outputTail : err instanceof Error ? err.message : String(err);
    await appendAuditEvent(db, {
      actorId: null,
      actorType: "system",
      organizationId: op.organizationId,
      action: "site.domains.failed",
      targetType: "site",
      targetId: op.resourceId,
      details: {
        operationId: op.id,
        step: failedStep,
        exitCode: jobFailure?.exitCode ?? null,
        outputTail: redactSensitiveString(raw).slice(0, 1024),
      },
    });
  }
}
