import { randomBytes } from "node:crypto";
import { Inject, Injectable, Optional } from "@nestjs/common";
import {
  canTransitionOperation,
  isTerminalOperationStatus,
  mysqlNativePasswordHash,
  redactSensitiveString,
  siteDatabasePrefix,
} from "@hosting-panel/contracts";
import {
  and,
  appendAuditEvent,
  asc,
  bumpTlsDesiredGeneration,
  deleteEncryptedSecretTransactional,
  domains,
  encryptedSecrets,
  ensureSiteHostAllocationTransactional,
  eq,
  findSiteHostInfo,
  holdRoutesBeforePublish,
  hostAllocations,
  hosts,
  latestSiteOperation,
  listSiteDatabases,
  listSiteManagedServiceBindings,
  listSiteReplicas,
  moveSiteToOrganizationTransactional,
  operationSteps,
  operations,
  releaseHostUpstreamPortsForWorkload,
  renewOperationLease,
  resolveDecryptedSecretRefs,
  serviceInstances,
  settleOperation,
  SiteHostAllocationError,
  sites,
  transitionOperation,
  updateOperationStepTransactional,
  upsertEncryptedSecretTransactional,
  type DatabaseClient,
  type HostingPanelDatabase,
} from "@hosting-panel/database";
import { isUnreadableChangeAnswer } from "@hosting-panel/docker-executor";
import type { DockerExecutorPort, SiteJobRequest } from "@hosting-panel/executor-contracts";
import { ControlPlaneError } from "../common/control-plane.error.js";
import { EdgeRouteReconcilerService } from "../edge/edge-route-reconciler.service.js";
import { siteFencingWorkloadId } from "../ha/ha-helpers.js";
import { ManagedServicesService } from "../ha/managed-services.service.js";
import { NodeRouterService, type ResolvedSiteExecutor } from "../nodes/node-router.service.js";
import {
  CONTROL_PLANE_CONFIG_TOKEN,
  DATABASE_CLIENT_TOKEN,
  DOCKER_EXECUTOR_TOKEN,
  type ControlPlaneRuntimeConfig,
} from "../tokens.js";
import { findApiSiteType, type ApiSiteType } from "../site-types/index.js";
import { routePlanHash } from "../sites/domain-policy.js";
import { generateDatabasePassword } from "../sites/site-databases.service.js";
import { siteLimitError } from "../sites/site-limit.js";
import { SiteSftpService } from "../sites/site-sftp.service.js";
import { networkRangeFullFailure } from "./network-range.js";
import { closeUnconfirmedOperation, RECOVERY_UNCONFIRMED_TEXT, type RecoveryOutcome, type RecoveryReadBound } from "./recovery-read-bound.js";
import { buildApprovedServiceSpec, recordDeployedState } from "./service-spec.js";

/** The claim sets a 60 s lease; one site job may take up to 510 s, so each step renews it first. */
export const SITE_STEP_LEASE_MS = 12 * 60_000;

/** The steps of a managed site's service.deploy, restart and stop. */
export const SERVICE_STEPS = [
  { key: "validate_spec", label: "Check the request" },
  { key: "dispatch_ipc", label: "Apply the change" },
  { key: "reconcile_state", label: "Check the site" },
] as const;

/** The steps of a site.provision: the database and install steps only when the type has them. */
export function siteProvisionSteps(type: ApiSiteType): { key: string; label: string }[] {
  return [
    ...(type.definition.database ? [{ key: "create_database", label: "Prepare the database" }] : []),
    { key: "deploy_site", label: "Start the site" },
    ...(type.install ? [{ key: type.install.step, label: type.install.label }] : []),
    { key: "publish_site", label: "Publish the site" },
    { key: "finish", label: "Finish" },
  ];
}

export const SITE_DELETE_STEPS = [
  { key: "drop_database", label: "Remove the database" },
  { key: "remove_site", label: "Remove the site" },
  { key: "finish", label: "Finish" },
] as const;

export const SITE_REASSIGN_STEPS = [
  { key: "move_ownership", label: "Change the owner" },
  { key: "redeploy", label: "Restart the site" },
] as const;

type SiteDeleteStep = (typeof SITE_DELETE_STEPS)[number]["key"];
type SiteReassignStep = (typeof SITE_REASSIGN_STEPS)[number]["key"];

const REASSIGN_STEP_DONE: Readonly<Record<SiteReassignStep, string>> = {
  move_ownership: "Owner changed",
  redeploy: "Site restarted",
};
export const SITE_REASSIGN_FAILED = "The owner change did not finish";

const DELETE_STEP_DONE: Readonly<Record<SiteDeleteStep, string>> = {
  drop_database: "Database removed",
  remove_site: "Site removed",
  finish: "Your site was deleted",
};
export const SITE_DELETE_FAILED = "Site could not be deleted";

/** True when a failure may have taken effect; any other failure did not happen for sure. */
export function isAmbiguousFailure(err: unknown): boolean {
  const e = err as { code?: unknown; ambiguousOutcome?: unknown } | null | undefined;
  return e?.code === "OPERATION_AMBIGUOUS" || e?.ambiguousOutcome === true;
}

// Step and operation messages are shown to every org member: fixed texts only.
const STEP_DONE: Readonly<Record<string, string>> = {
  create_database: "Database ready",
  deploy_site: "Site started",
  publish_site: "Site published",
  finish: "Your site is ready",
};
const STEP_RUNNING = "In progress";
const STEP_FAILED = "Could not finish this step";
const STEP_SKIPPED = "Skipped due to prior step failure";
export const SITE_SETUP_FAILED = "Site setup did not finish";
/** What a site operation says when recovery finds nothing of it still running: it did not finish, and nothing is replayed. */
export const SITE_OPERATION_INTERRUPTED = "This operation was interrupted before it finished.";

/**
 * The resource side of a site operation that ended without its outcome being known, as the recovery and a failed step
 * both write it: the site is `degraded`, the state the customer reads as "check it, then try again". The break-glass
 * unlock closes a site operation with this too (issue #201).
 */
export async function markSiteDegraded(db: HostingPanelDatabase, siteId: string, at: Date = new Date()): Promise<void> {
  await db.update(sites).set({ status: "degraded", updatedAt: at }).where(eq(sites.id, siteId));
}

/** Fails the steps of an operation that are not over, the way the worker's recovery does for the operations it closes. */
async function failOpenSteps(db: HostingPanelDatabase, operationId: string, message: string): Promise<void> {
  const steps = await db.select().from(operationSteps).where(eq(operationSteps.operationId, operationId)).orderBy(asc(operationSteps.id));
  for (const step of steps) {
    if (step.status === "pending" || step.status === "running" || step.status === "unknown") {
      await updateOperationStepTransactional(db, operationId, step.key, "failed", message);
    }
  }
}

/** Database name and user of a site's database. */
export function siteDatabaseIdentifier(siteId: string): string {
  return siteDatabasePrefix(siteId);
}

export class SiteJobFailedError extends Error {
  public constructor(
    public readonly exitCode: number,
    public readonly outputTail: string,
  ) {
    super(`Site job exited with code ${String(exitCode)}`);
  }
}

@Injectable()
export class SiteProvisioner {
  public constructor(
    @Inject(DATABASE_CLIENT_TOKEN) private readonly dbClient: DatabaseClient,
    @Inject(DOCKER_EXECUTOR_TOKEN) private readonly executor: DockerExecutorPort,
    @Inject(CONTROL_PLANE_CONFIG_TOKEN) private readonly config: ControlPlaneRuntimeConfig,
    @Inject(SiteSftpService) private readonly sftp: SiteSftpService,
    // A stored type in, its definition or null out; the seam tests pass a type that is in no registry.
    @Optional() private readonly resolveSiteType: (value: string | null | undefined) => ApiSiteType | null = findApiSiteType,
    @Optional() @Inject(NodeRouterService) private readonly nodeRouter?: NodeRouterService,
    @Optional() @Inject(EdgeRouteReconcilerService) private readonly edgeRouteReconciler?: EdgeRouteReconcilerService,
    @Optional() @Inject(ManagedServicesService) private readonly managedServices?: ManagedServicesService,
  ) {}

  async #resolveExecutor(
    siteId: string,
    options?: { readonly requireAvailable?: boolean },
    fallbackHostId?: string | null,
  ): Promise<ResolvedSiteExecutor> {
    if (!this.nodeRouter) {
      return { hostId: null, isRemote: false, executor: this.executor };
    }
    const resolved = await this.nodeRouter.getExecutorForSite(siteId, options);
    if (resolved.hostId !== null || !fallbackHostId) {
      return resolved;
    }
    return this.nodeRouter.resolveHostExecutor(fallbackHostId, options);
  }

  /** Runs the site.provision steps; on failure settles the operation and the site, then rethrows. */
  public async provision(
    op: typeof operations.$inferSelect,
    payload: Record<string, unknown>,
  ): Promise<void> {
    const db = this.dbClient.db;
    const organizationId = op.organizationId;
    const siteId = op.resourceId;
    let current = "create_database";

    const step = async (key: string, work: () => Promise<void>, done = STEP_DONE[key]!): Promise<void> => {
      current = key;
      await renewOperationLease(db, op.id, SITE_STEP_LEASE_MS);
      await updateOperationStepTransactional(db, op.id, key, "running", STEP_RUNNING);
      await work();
      await updateOperationStepTransactional(db, op.id, key, "succeeded", done);
    };

    try {
      // A site whose delete ever started is not built again, even when the delete failed halfway (R195 1.2, #322).
      if (await latestSiteOperation(db, { siteId, kind: "site.delete" })) {
        throw new ControlPlaneError("NOT_FOUND", `Site '${siteId}' was asked to be deleted`);
      }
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
      const [siteDb] = await listSiteDatabases(db, { organizationId, siteId });
      const [primary] = await db
        .select()
        .from(domains)
        .where(and(eq(domains.siteId, siteId), eq(domains.isPrimary, true)))
        .limit(1);
      const type = site ? this.resolveSiteType(site.siteType) : null;
      const boundEnv = site
        ? await this.managedServices?.resolveSiteBoundServiceEnv(site.id)
        : undefined;
      const hasExternalDb = boundEnv?.hasExternalDatabase === true;
      if (!site || !type || !svc || (type.definition.database && !siteDb && !hasExternalDb) || !primary) {
        throw new ControlPlaneError("NOT_FOUND", `Managed site '${siteId}' is incomplete`);
      }

      const jobId = (suffix: string) => `job_${op.id.replace(/^op_/, "")}_${suffix}`;
      const dbParams = siteDb ? { dbName: siteDb.dbName, dbUser: siteDb.dbUser } : null;
      const shouldProvisionLocalDb = dbParams !== null && !hasExternalDb;
      current = shouldProvisionLocalDb ? "create_database" : "deploy_site";
      const { executor } = await this.#resolveExecutor(siteId, undefined, op.targetHostId);
      const install = type.install;
      const deploy = async () => {
        const baseSpec = await buildApprovedServiceSpec(db, this.config, {
          organizationId,
          serviceInstanceId: svc.id,
          ...(op.targetHostId ? { targetHostId: op.targetHostId } : {}),
        });
        // Merge external service credentials strictly in memory before IPC; never persist or log them.
        const mergedSecrets =
          boundEnv && Object.keys(boundEnv.envSecrets).length > 0
            ? Object.freeze({ ...(baseSpec.resolvedSecrets ?? {}), ...boundEnv.envSecrets })
            : baseSpec.resolvedSecrets;
        const spec = mergedSecrets
          ? Object.freeze({ ...baseSpec, resolvedSecrets: mergedSecrets })
          : baseSpec;
        // The names are recorded first: a file the executor wrote whose answer is lost is still known to the panel.
        await holdRoutesBeforePublish(db, siteId, spec.hostRoutes ?? []);
        await recordDeployedState(db, executor, spec, await executor.deployService(spec));
        return spec;
      };

      if (shouldProvisionLocalDb) {
        await step("create_database", async () => {
          await this.#runJob(
            {
              jobId: jobId("db"),
              kind: "db.provision",
              siteId,
              organizationId,
              params: dbParams,
              resolvedSecrets: await this.#secrets(op, { HP_DB_PASSWORD: "SITE_DB_PASSWORD" }),
            },
            executor,
          );
        });
      } else if (hasExternalDb) {
        await updateOperationStepTransactional(
          db,
          op.id,
          "create_database",
          "skipped",
          "External database configured",
        ).catch(() => undefined);
      }

      await step("deploy_site", async () => {
        await deploy();
      });

      if (install) {
        await step(install.step, async () => {
          if (await this.#installedByEarlierAttempt(siteId, install.step)) return;
          const [adminSecret] = install.adminSecretKey
            ? await db
                .select({ id: encryptedSecrets.id })
                .from(encryptedSecrets)
                .where(and(eq(encryptedSecrets.siteId, siteId), eq(encryptedSecrets.secretKey, install.adminSecretKey)))
                .limit(1)
            : [];
          const job = install.job({
            phpVersion: site.phpVersion,
            siteUrl: `http://${primary.hostname}`,
            database: dbParams,
            hasAdminSecret: adminSecret !== undefined,
            field: (key) => stringField(payload, key),
          });
          const externalDbName = hasExternalDb ? boundEnv?.envSecrets["WORDPRESS_DB_NAME"] : undefined;
          const externalDbUser = hasExternalDb ? boundEnv?.envSecrets["WORDPRESS_DB_USER"] : undefined;
          const externalDbPassword = hasExternalDb ? boundEnv?.envSecrets["WORDPRESS_DB_PASSWORD"] : undefined;
          const jobParams: Record<string, string> = {
            ...job.params,
            ...(hasExternalDb && boundEnv?.externalDbHost ? { dbHost: boundEnv.externalDbHost } : {}),
            ...(externalDbName ? { dbName: externalDbName } : {}),
            ...(externalDbUser ? { dbUser: externalDbUser } : {}),
          };
          const secretRefsToResolve = job.secrets
            ? Object.fromEntries(
                Object.entries(job.secrets).filter(
                  ([envName]) => !(externalDbPassword && envName === "HP_DB_PASSWORD"),
                ),
              )
            : undefined;
          const resolvedJobSecrets: Record<string, string> =
            secretRefsToResolve && Object.keys(secretRefsToResolve).length > 0
              ? { ...(await this.#secrets(op, secretRefsToResolve)) }
              : {};
          if (externalDbPassword) {
            resolvedJobSecrets["HP_DB_PASSWORD"] = externalDbPassword;
          }
          // The suffix is part of the job id the executor has always seen: kept for every type.
          await this.#runJob(
            {
              jobId: jobId("wp"),
              kind: job.kind,
              siteId,
              organizationId,
              serviceInstanceId: svc.id,
              params: jobParams,
              ...(Object.keys(resolvedJobSecrets).length > 0 ? { resolvedSecrets: resolvedJobSecrets } : {}),
            },
            executor,
          );
        }, install.done);
      }

      await step("publish_site", async () => {
        await db
          .update(domains)
          .set({ status: "active", updatedAt: new Date() })
          .where(eq(domains.siteId, siteId));
        const hosts = (await deploy()).hostRoutes ?? [];
        // A retry never moves an address already switched to https back to http.
        const siteUrl = site.siteUrl ?? `http://${primary.hostname}`;
        await db
          .update(sites)
          .set({
            appliedRoutes: [...hosts],
            appliedRoutesHash: routePlanHash(hosts, siteUrl),
            siteUrl,
            updatedAt: new Date(),
          })
          .where(eq(sites.id, siteId));
      });

      // Every executor step is done; the bookkeeping commits with the operation's end.
      current = "finish";
      await renewOperationLease(db, op.id, SITE_STEP_LEASE_MS);
      await updateOperationStepTransactional(db, op.id, "finish", "running", STEP_RUNNING);
      await settleOperation(db, op.id, { status: "succeeded" }, async (tx) => {
        const adminSecrets = install?.adminSecretKey
          ? await tx
              .select({ id: encryptedSecrets.id })
              .from(encryptedSecrets)
              .where(and(eq(encryptedSecrets.siteId, siteId), eq(encryptedSecrets.secretKey, install.adminSecretKey)))
          : [];
        for (const secret of adminSecrets) {
          await deleteEncryptedSecretTransactional(tx, { organizationId, secretId: secret.id, actorId: null });
        }
        await tx.update(sites).set({ status: "ready", updatedAt: new Date() }).where(eq(sites.id, siteId));
        await updateOperationStepTransactional(tx, op.id, "finish", "succeeded", STEP_DONE["finish"]!);
        await appendAuditEvent(tx, {
          actorId: null,
          actorType: "system",
          organizationId,
          action: "site.provision.succeeded",
          targetType: "site",
          targetId: siteId,
          details: { operationId: op.id },
        });
      });
      await this.edgeRouteReconciler?.reconcileSite(siteId).catch(() => undefined);
    } catch (err) {
      await this.#settleFailure(op, current, err, SITE_SETUP_FAILED, "site.provision.failed");
      throw err;
    }
  }

  /**
   * Runs site.delete. Databases go first, so a drop failure leaves the site still serving;
   * every row is kept on failure and the delete can be requested again.
   */
  public async remove(op: typeof operations.$inferSelect): Promise<void> {
    const db = this.dbClient.db;
    const organizationId = op.organizationId;
    const siteId = op.resourceId;
    let current: SiteDeleteStep = "drop_database";

    const step = async (key: SiteDeleteStep, work: () => Promise<void>): Promise<void> => {
      current = key;
      await renewOperationLease(db, op.id, SITE_STEP_LEASE_MS);
      await updateOperationStepTransactional(db, op.id, key, "running", STEP_RUNNING);
      await work();
      await updateOperationStepTransactional(db, op.id, key, "succeeded", DELETE_STEP_DONE[key]);
    };

    try {
      // Resolve and pin the site's host executor and clusterId BEFORE deleting any DB rows.
      const { executor } = await this.#resolveExecutor(siteId, undefined, op.targetHostId);
      const siteHost = await findSiteHostInfo(db, siteId).catch(() => null);
      const [hostCluster] = siteHost
        ? await db
            .select({ clusterId: hosts.clusterId })
            .from(hosts)
            .where(eq(hosts.id, siteHost.hostId))
            .limit(1)
        : [undefined];
      const clusterId = hostCluster?.clusterId ?? null;
      const siteDbs = await listSiteDatabases(db, { organizationId, siteId });
      const [bindings, existingReplicas] = await Promise.all([
        listSiteManagedServiceBindings(db, siteId),
        listSiteReplicas(db, siteId),
      ]);
      const hasExternalDatabase = bindings.some(
        (binding) =>
          binding.managedServiceMode === "external" &&
          (binding.managedServiceKind === "mariadb-ha" || binding.managedServiceKind === "postgres-ha"),
      );
      const services = await db
        .select()
        .from(serviceInstances)
        .where(and(eq(serviceInstances.siteId, siteId), eq(serviceInstances.organizationId, organizationId)));

      await step("drop_database", async () => {
        if (hasExternalDatabase) {
          return;
        }
        for (const [i, siteDb] of siteDbs.entries()) {
          await this.#runJob(
            {
              jobId: `job_${op.id.replace(/^op_/, "")}_drop${String(i)}`,
              kind: "db.drop",
              siteId,
              organizationId,
              params: { dbName: siteDb.dbName, dbUser: siteDb.dbUser },
            },
            executor,
          );
        }
        try {
          await executor.siteDatabases({ siteId, op: "dropAll" });
        } catch (err) {
          if ((err as { code?: unknown } | null)?.code !== "NOT_SUPPORTED") {
            throw err;
          }
        }
      });

      await step("remove_site", async () => {
        await executor.releaseFencingLease?.(siteFencingWorkloadId(siteId)).catch(() => undefined);
        await this.sftp.removeSite(op.organizationId, siteId);
        for (const svc of services) await executor.deleteService(svc.id);
        await executor.purgeSite(siteId);

        const primaryHostId = siteHost?.hostId ?? null;
        const secondaryHostIds = [
          ...new Set(
            existingReplicas
              .map((replica) => replica.hostId)
              .filter((hostId) => hostId !== primaryHostId),
          ),
        ];
        for (const secondaryHostId of secondaryHostIds) {
          const peerExecutor = this.nodeRouter
            ? (
                await this.nodeRouter
                  .resolveHostExecutor(secondaryHostId, { requireAvailable: false })
                  .catch(() => null)
              )?.executor
            : null;
          if (!peerExecutor) continue;
          await peerExecutor.releaseFencingLease?.(siteFencingWorkloadId(siteId)).catch(() => undefined);
          for (const svc of services) {
            await peerExecutor.deleteService(svc.id).catch(() => undefined);
          }
          await peerExecutor.purgeSite(siteId).catch(() => undefined);
        }
      });

      // Every executor step is done; the bookkeeping commits with the operation's end.
      current = "finish";
      await renewOperationLease(db, op.id, SITE_STEP_LEASE_MS);
      await updateOperationStepTransactional(db, op.id, "finish", "running", STEP_RUNNING);
      await settleOperation(db, op.id, { status: "succeeded" }, async (tx) => {
        const [manual] = await tx
          .select({ id: domains.id })
          .from(domains)
          .where(and(eq(domains.siteId, siteId), eq(domains.certMode, "manual")))
          .limit(1);
        await tx.delete(sites).where(and(eq(sites.id, siteId), eq(sites.organizationId, organizationId)));
        // The manual set shrinks with the site's domains: the next convergence drops their certificates.
        if (manual) await bumpTlsDesiredGeneration(tx);
        await updateOperationStepTransactional(tx, op.id, "finish", "succeeded", DELETE_STEP_DONE.finish);
        await appendAuditEvent(tx, {
          actorId: null,
          actorType: "system",
          organizationId,
          action: "site.delete.succeeded",
          targetType: "site",
          targetId: siteId,
          details: { operationId: op.id },
        });
      });
      await releaseHostUpstreamPortsForWorkload(db, "site", siteId).catch(() => undefined);
      await (clusterId
        ? this.edgeRouteReconciler?.reconcileCluster(clusterId)
        : this.edgeRouteReconciler?.reconcileSite(siteId)
      )?.catch(() => undefined);
    } catch (err) {
      await this.#settleFailure(op, current, err, SITE_DELETE_FAILED, "site.delete.failed");
      throw err;
    }
  }

  /**
   * Runs site.reassign: moves the site, its secrets and its operations (this one included) to the
   * target org, then redeploys so the running site carries the new owner. Every update after the
   * move uses the target org; the payload's stamped organizationId is never read.
   */
  public async reassign(op: typeof operations.$inferSelect, payload: Record<string, unknown>): Promise<void> {
    const db = this.dbClient.db;
    const siteId = op.resourceId;
    const to = stringField(payload, "toOrganizationId");
    let owner = op.organizationId;
    let current: SiteReassignStep = "move_ownership";

    const step = async (key: SiteReassignStep, work: () => Promise<void>): Promise<void> => {
      current = key;
      await renewOperationLease(db, op.id, SITE_STEP_LEASE_MS);
      await updateOperationStepTransactional(db, op.id, key, "running", STEP_RUNNING);
      await work();
      await updateOperationStepTransactional(db, op.id, key, "succeeded", REASSIGN_STEP_DONE[key]);
    };

    try {
      const [site] = await db.select().from(sites).where(eq(sites.id, siteId)).limit(1);
      if (!site) throw new ControlPlaneError("NOT_FOUND", `Site '${siteId}' not found`);
      // A site whose delete ever started is neither moved nor rebuilt, even when the delete failed halfway (R195 1.2, #322).
      if (await latestSiteOperation(db, { siteId, kind: "site.delete" })) {
        throw new ControlPlaneError("NOT_FOUND", `Site '${siteId}' was asked to be deleted`);
      }
      const from = site.organizationId;
      owner = from;

      const siteHost = await findSiteHostInfo(db, siteId);
      if (!siteHost) {
        throw new ControlPlaneError("NOT_FOUND", `Host allocation for site '${siteId}' not found`);
      }
      const siteHostId = siteHost.hostId;
      const previousHostId = siteHostId;
      // Resolve and verify the remote executor BEFORE mutating ownership in the DB so an offline
      // remote worker never leaves the former org holding live database credentials.
      const { executor } = await this.#resolveExecutor(siteId, undefined, siteHostId);

      const [moveStep] = await db
        .select({ status: operationSteps.status })
        .from(operationSteps)
        .where(and(eq(operationSteps.operationId, op.id), eq(operationSteps.key, "move_ownership")))
        .limit(1);
      // "skipped" at enqueue: the same owner change is re-issued to finish a half-done move.
      if (moveStep?.status !== "skipped") {
        await step("move_ownership", async () => {
          if (from !== to) {
            // Preserve the site on its existing host: reuse (to, siteHostId) or same-daemon local-uds allocation,
            // otherwise enforce strict admission on siteHostId itself (never cross-rebind across physical nodes).
            await db.transaction(async (tx) => {
              const t = tx as unknown as HostingPanelDatabase;
              const [sameHostAlloc] = await tx
                .select({ id: hostAllocations.id })
                .from(hostAllocations)
                .where(
                  and(
                    eq(hostAllocations.organizationId, to),
                    eq(hostAllocations.hostId, siteHostId),
                    eq(hostAllocations.status, "active"),
                  ),
                )
                .orderBy(asc(hostAllocations.createdAt), asc(hostAllocations.id))
                .limit(1);

              const [sameLocalDaemonAlloc] =
                !sameHostAlloc && siteHost.transportMode === "local-uds"
                  ? await tx
                      .select({ id: hostAllocations.id })
                      .from(hostAllocations)
                      .innerJoin(hosts, eq(hostAllocations.hostId, hosts.id))
                      .where(
                        and(
                          eq(hostAllocations.organizationId, to),
                          eq(hostAllocations.status, "active"),
                          eq(hosts.transportMode, "local-uds"),
                        ),
                      )
                      .orderBy(asc(hostAllocations.createdAt), asc(hostAllocations.id))
                      .limit(1)
                  : [undefined];

              const toHostAllocationId =
                sameHostAlloc?.id ??
                sameLocalDaemonAlloc?.id ??
                (
                  await ensureSiteHostAllocationTransactional(t, {
                    hostId: siteHostId,
                    organizationId: to,
                  }).catch((err: unknown) => {
                    if (err instanceof SiteHostAllocationError) {
                      throw new ControlPlaneError(err.code, err.message, {
                        details: [{ field: "hostId", message: err.message, reason: err.reason }],
                      });
                    }
                    throw err;
                  })
                ).allocation.id;

              await moveSiteToOrganizationTransactional(t, {
                siteId,
                fromOrganizationId: from,
                toOrganizationId: to,
                toHostAllocationId,
                masterKey: this.config.secretsMasterKey.toString("hex"),
              }).catch((err: unknown) => {
                // The target may have filled up since the move was queued: record QUOTA_EXCEEDED, not INTERNAL_ERROR.
                throw siteLimitError(err);
              });
            });
            owner = to;
          }
          // Best-effort: failed apply marks SFTP dirty for the periodic loop without failing or repeating the move.
          await this.sftp.ensureApplied(false, siteHostId).catch(() => undefined);
        });
      } else if (from !== to) {
        throw new ControlPlaneError("VALIDATION_ERROR", `Site '${siteId}' is not owned by '${to}'`);
      }

      await step("redeploy", async () => {
        // The former owner knows every database password of the site: all of them change (C1).
        await this.#rotateSiteDatabasePassword(op, site, to, executor);
        await rotateExtraDatabaseUsers(executor, siteId);
        const services = await db
          .select({ id: serviceInstances.id, desiredStatus: serviceInstances.desiredStatus })
          .from(serviceInstances)
          .where(and(eq(serviceInstances.siteId, siteId), eq(serviceInstances.organizationId, to)));
        for (const svc of services) {
          const spec = await buildApprovedServiceSpec(db, this.config, { organizationId: to, serviceInstanceId: svc.id });
          await recordDeployedState(db, executor, spec, await executor.deployService(spec));
          // The new owner needs a new container, but a service its owner stopped stays stopped.
          if (svc.desiredStatus === "stopped") {
            await executor.stopService(svc.id).catch(async (err: unknown) => {
              // The container serves: the wanted state says so (R195 1.3).
              if (!isAmbiguousFailure(err)) {
                await db
                  .update(serviceInstances)
                  .set({ desiredStatus: "running", updatedAt: new Date() })
                  .where(eq(serviceInstances.id, svc.id));
              }
              throw err;
            });
          }
        }
      });

      await settleOperation(db, op.id, { status: "succeeded" }, async (tx) => {
        // A failed setup stays degraded, so its Try again survives the owner change.
        if ((await latestSiteOperation(tx, { siteId, kind: "site.provision" }))?.status === "succeeded") {
          await tx
            .update(sites)
            .set({ status: "ready", updatedAt: new Date() })
            .where(and(eq(sites.id, siteId), eq(sites.status, "degraded")));
        }
        await appendAuditEvent(tx, {
          actorId: null,
          actorType: "system",
          organizationId: to,
          action: "admin.site.reassign.succeeded",
          targetType: "site",
          targetId: siteId,
          details: { operationId: op.id, from, to },
        });
      });
      const updatedHost = await findSiteHostInfo(db, siteId).catch(() => null);
      if (updatedHost && updatedHost.hostId !== previousHostId) {
        await releaseHostUpstreamPortsForWorkload(db, "site", siteId, previousHostId).catch(() => undefined);
      }
      await this.edgeRouteReconciler?.reconcileSite(siteId).catch(() => undefined);
    } catch (err) {
      await this.#settleFailure({ ...op, organizationId: owner }, current, err, SITE_REASSIGN_FAILED, "admin.site.reassign.failed");
      throw err;
    }
  }

  /**
   * C1: a new SITE_DB_PASSWORD, written first into the configuration the site keeps in its own files
   * (one it cannot rewrite stops here, before MariaDB changes), then set by db.provision, which also
   * cuts the account's connections. A rerun picks another password and converges the same way.
   */
  async #rotateSiteDatabasePassword(
    op: typeof operations.$inferSelect,
    site: typeof sites.$inferSelect,
    organizationId: string,
    executor: DockerExecutorPort,
  ): Promise<void> {
    const db = this.dbClient.db;
    const [siteDb] = await listSiteDatabases(db, { organizationId, siteId: site.id });
    const [svc] = await db
      .select({ id: serviceInstances.id })
      .from(serviceInstances)
      .where(and(eq(serviceInstances.siteId, site.id), eq(serviceInstances.organizationId, organizationId)))
      .limit(1);
    const writer = findApiSiteType(site.siteType)?.databasePasswordJob ?? null;
    if (!siteDb || (writer && !svc)) return;
    // Stored only once the site holds it, so a failed job leaves the stored secret as MariaDB and the site have it.
    const password = randomBytes(32).toString("hex");
    const secrets = (refs: Record<string, string>) =>
      resolveDecryptedSecretRefs(db, { organizationId, siteId: site.id, secretRefs: refs, masterKey: this.config.secretsMasterKey });
    const jobId = (suffix: string) => `job_${op.id.replace(/^op_/, "")}_${suffix}`;
    if (writer && svc) {
      const job = writer.job(site);
      const resolved = job.secrets ? { ...(await secrets(job.secrets)) } : undefined;
      for (const [name, ref] of Object.entries(job.secrets ?? {})) {
        if (ref === "SITE_DB_PASSWORD" && resolved) resolved[name] = password;
      }
      await this.#runJob(
        {
          jobId: jobId("dbpw"),
          kind: job.kind,
          siteId: site.id,
          organizationId,
          serviceInstanceId: svc.id,
          params: job.params,
          ...(resolved ? { resolvedSecrets: resolved } : {}),
        },
        executor,
      );
    }
    await upsertEncryptedSecretTransactional(db, {
      organizationId,
      siteId: site.id,
      secretKey: "SITE_DB_PASSWORD",
      value: password,
      masterKey: this.config.secretsMasterKey,
      actorId: null,
    });
    await this.#runJob(
      {
        jobId: jobId("db"),
        kind: "db.provision",
        siteId: site.id,
        organizationId,
        params: { dbName: siteDb.dbName, dbUser: siteDb.dbUser },
        resolvedSecrets: await secrets({ HP_DB_PASSWORD: "SITE_DB_PASSWORD" }),
      },
      executor,
    );
  }

  async #runJob(req: SiteJobRequest, executor: DockerExecutorPort): Promise<void> {
    const result = await executor.runSiteJob(req);
    if (result.exitCode !== 0) {
      throw new SiteJobFailedError(result.exitCode, result.outputTail);
    }
  }

  async #secrets(
    op: typeof operations.$inferSelect,
    refs: Record<string, string>,
  ): Promise<Readonly<Record<string, string>>> {
    return resolveDecryptedSecretRefs(this.dbClient.db, {
      organizationId: op.organizationId,
      siteId: op.resourceId,
      secretRefs: refs,
      masterKey: this.config.secretsMasterKey,
    });
  }

  /** A retry after a later step failed finds the install done and skips the job. */
  async #installedByEarlierAttempt(siteId: string, stepKey: string): Promise<boolean> {
    const rows = await this.dbClient.db
      .select({ id: operationSteps.id })
      .from(operationSteps)
      .innerJoin(operations, eq(operationSteps.operationId, operations.id))
      .where(
        and(
          eq(operations.resourceId, siteId),
          eq(operations.kind, "site.provision"),
          eq(operationSteps.key, stepKey),
          eq(operationSteps.status, "succeeded"),
        ),
      )
      .limit(1);
    return rows.length > 0;
  }

  /**
   * Recovery of a site.provision, site.delete or site.reassign left `unknown`: its answer was lost, or the API stopped
   * in the middle (#438). Read-only, as every recovery (TH-08): the only call to the executor is getObservedState, and
   * nothing is sent again. "pending" while the executor still changes a service of the site (a deploy waits up to 840 s
   * for the proxy and a removal may outlast the API's wait), or runs a job, a purge or the drop of its databases, which
   * no service shows (#459, #480): the read names the site for that. The operation then keeps its lock and its site as
   * they are and the next pass reads again. With nothing running it is failed as interrupted and the site is degraded,
   * in one transaction, for the customer to try again. A read that keeps failing is bounded by `reads` (#183).
   */
  public async recover(op: typeof operations.$inferSelect, reads: RecoveryReadBound): Promise<RecoveryOutcome> {
    const db = this.dbClient.db;
    const handleUnreadable = async (err: unknown): Promise<RecoveryOutcome> => {
      const giveUp = reads.failed(op.id, err);
      if (giveUp === null) return "pending";
      const closed = await closeUnconfirmedOperation(db, op.id, giveUp, async (tx) => {
        await failOpenSteps(tx, op.id, RECOVERY_UNCONFIRMED_TEXT);
        await markSiteDegraded(tx, op.resourceId);
      });
      return closed ? "unconfirmed" : "pending";
    };

    let resolved: ResolvedSiteExecutor;
    try {
      resolved = await this.#resolveExecutor(op.resourceId, { requireAvailable: false }, op.targetHostId);
    } catch (err) {
      return handleUnreadable(err);
    }

    const { executor, isRemote } = resolved;
    if (isRemote && !executor.isRuntimeAvailable) {
      return handleUnreadable(
        new ControlPlaneError(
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
        ),
      );
    }

    // Without a local runtime there is nothing to read: the operation is settled from what the panel knows, as before.
    if (executor.isRuntimeAvailable) {
      const services = await db
        .select({ id: serviceInstances.id })
        .from(serviceInstances)
        .where(eq(serviceInstances.siteId, op.resourceId))
        .orderBy(asc(serviceInstances.id));
      // A missing service still reports site-wide calls. Site IDs are distinct from service IDs.
      if (services.length === 0) services.push({ id: op.resourceId });
      for (const svc of services) {
        let changing: boolean;
        try {
          changing = (await executor.getObservedState(svc.id, op.resourceId))?.changing === true;
        } catch (err) {
          // The executor cannot be read for now: the operation stays unknown with its lock, until the bound is spent.
          return handleUnreadable(err);
        }
        if (changing) {
          reads.answered(op.id);
          return "pending";
        }
      }
      reads.answered(op.id);
    }

    // One transaction ends it, as every recovery does: the steps, the site and the operation, then the outbox settle and
    // the `operation.recovered.failed` row that the worker runs as its last write (#427). An operation settled or
    // unlocked by hand since the pass read it is refused by settleOperation: nothing of this pass is written.
    const settled = await settleOperation(
      db,
      op.id,
      { status: "failed", errorCode: "OPERATION_INTERRUPTED", errorMessage: SITE_OPERATION_INTERRUPTED },
      async (tx) => {
        await failOpenSteps(tx, op.id, SITE_OPERATION_INTERRUPTED);
        await markSiteDegraded(tx, op.resourceId);
      },
    );
    return settled ? "settled" : "pending";
  }

  async #settleFailure(
    op: typeof operations.$inferSelect,
    failedStep: string,
    err: unknown,
    publicMessage: string,
    auditAction: string,
  ): Promise<void> {
    // A lost answer is not a failure: the executor may still run the call. The operation is left as it is for the
    // worker, which parks it `unknown` under its lock, and the site keeps its state until recovery has read whether the
    // executor still changes it (#438). An answer that arrived and cannot be read is a call that ended: waiting cures
    // nothing, and it fails the setup as before (#202).
    if (isAmbiguousFailure(err) && !isUnreadableChangeAnswer(err)) return;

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
      // A full range of network addresses is the administrator's to fix, and the page says so (#99).
      const rangeFull = networkRangeFullFailure(err);
      await transitionOperation(db, op.id, "failed", {
        errorCode: rangeFull?.code ?? (err instanceof ControlPlaneError ? err.code : "INTERNAL_ERROR"),
        errorMessage: rangeFull?.text ?? publicMessage,
      });
    }
    await markSiteDegraded(db, op.resourceId);

    // Raw job output is admin-only: customers lack audit.read.
    const jobFailure = err instanceof SiteJobFailedError ? err : null;
    await appendAuditEvent(db, {
      actorId: null,
      actorType: "system",
      organizationId: op.organizationId,
      action: auditAction,
      targetType: "site",
      targetId: op.resourceId,
      details: {
        operationId: op.id,
        step: failedStep,
        exitCode: jobFailure?.exitCode ?? null,
        outputTail: jobFailure
          ? jobFailure.outputTail
          : redactSensitiveString(err instanceof Error ? err.message : String(err)).slice(0, 4096),
      },
    });
  }
}

// Rotate every extra MariaDB user's password on site transfer while ignoring backends without database support.
async function rotateExtraDatabaseUsers(executor: DockerExecutorPort, siteId: string): Promise<void> {
  const primaryUser = siteDatabasePrefix(siteId);
  try {
    const listed = await executor.siteDatabases({ siteId, op: "list" });
    for (const user of listed.users) {
      if (user.primary || user.name === primaryUser) {
        continue;
      }
      await executor.siteDatabases({
        siteId,
        op: "setUserPassword",
        user: user.name,
        passwordHash: mysqlNativePasswordHash(generateDatabasePassword()),
      });
    }
  } catch (err) {
    if ((err as { code?: unknown } | null)?.code !== "NOT_SUPPORTED") {
      throw err;
    }
  }
}

function stringField(payload: Record<string, unknown>, key: string): string {
  const value = payload[key];
  if (typeof value !== "string") {
    throw new ControlPlaneError("VALIDATION_ERROR", `Provision payload is missing '${key}'`);
  }
  return value;
}
