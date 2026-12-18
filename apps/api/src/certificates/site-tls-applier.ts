import { Inject, Injectable, Optional } from "@nestjs/common";
import {
  canTransitionOperation,
  isTerminalOperationStatus,
  type CertChallenge,
  type SiteHostRoute,
  type TlsVersionProblem,
} from "@hosting-panel/contracts";
import {
  and,
  appendAuditEvent,
  bumpTlsDesiredGeneration,
  domains,
  eq,
  holdRoutesBeforePublish,
  hosts,
  inArray,
  listEdgeNodes,
  listEdgeTlsPublishStates,
  listSiteDomains,
  lockTlsPublishState,
  operationSteps,
  operations,
  renewOperationLease,
  serviceInstances,
  settleOperation,
  sites,
  sql,
  tlsCertificateVersions,
  tlsCertificates,
  tlsPublishState,
  updateOperationStepTransactional,
  upsertEdgeTlsPublishState,
  type DatabaseClient,
  type DomainRow,
  type HostingPanelDatabase,
} from "@hosting-panel/database";
import type { DockerExecutorPort } from "@hosting-panel/executor-contracts";
import { ControlPlaneError } from "../common/control-plane.error.js";
import { EdgeRouteReconcilerService } from "../edge/edge-route-reconciler.service.js";
import { NodeRouterService } from "../nodes/node-router.service.js";
import { buildApprovedServiceSpec } from "../runtime/service-spec.js";
import { SITE_STEP_LEASE_MS, isAmbiguousFailure } from "../runtime/site-provisioner.js";
import { buildSiteHostRoutes, desiredWordpressUrl, routePlanHash } from "../sites/domain-policy.js";
import { findApiSiteType } from "../site-types/index.js";
import {
  CONTROL_PLANE_CONFIG_TOKEN,
  DATABASE_CLIENT_TOKEN,
  DOCKER_EXECUTOR_TOKEN,
  type ControlPlaneRuntimeConfig,
} from "../tokens.js";
import { lockDnsProviderRow } from "./dns-provider.service.js";
import { TLS_APPLY_STEPS } from "./tls-assignment.js";
import {
  TlsPublishService,
  executorReason,
  type TlsExpectation,
  type TlsPublishResult,
  type TlsSet,
} from "./tls-publish.service.js";

// HCP-SPEC-004 A5: `site.tls.apply` hands the key material to the executor just in time, publishes the manual set with
// the fingerprints the proxy must serve, switches the routes of hosts that change mode, and only then flips the
// domain rows. Every refusal or failure leaves the database as it was; texts shown to customers are fixed.

type TlsStep = (typeof TLS_APPLY_STEPS)[number]["key"];

const STEP_DONE: Readonly<Record<TlsStep, string>> = {
  stage: "Certificate sent to the server",
  publish: "Certificate in use",
  routes: "Web addresses updated",
};
const STEP_RUNNING = "In progress";
const STEP_NOTHING = "Nothing to change";
const STEP_FAILED = "Could not finish this step";
const STEP_SKIPPED = "Skipped due to prior step failure";
export const SITE_TLS_FAILED = "The certificate change did not finish. Your site keeps the certificate it had.";
export const SITE_TLS_INTERRUPTED = "This certificate change was interrupted. Your site keeps the certificate it had.";
const APPLY_FAILED_MESSAGE = "The certificate could not be put in use.";

interface TlsProgress {
  step: TlsStep;
  published: boolean;
  publishedHosts: (string | null)[];
  usedEdgeFleet: boolean;
  /** Sites whose routes call was started: restored on failure, their applied hash forgotten when in doubt. */
  routeSites: string[];
  /** What a served publish took out of the ACME store: audited on failure too (ids and hostnames only). */
  evicted: { resolver: string; main: string }[];
  collateralHosts: string[];
}

interface TlsChangeInput {
  readonly domainId: string;
  readonly versionId: string | null;
}

interface TlsApplyInput {
  readonly changes: readonly TlsChangeInput[];
  readonly evictAcme: boolean;
  readonly challenge: CertChallenge | null;
}

/** One site the change touches: its rows now, and what they and their routes become. */
interface SiteCtx {
  site: typeof sites.$inferSelect;
  svc: typeof serviceInstances.$inferSelect;
  hostId: string | null;
  rows: DomainRow[];
  changes: readonly TlsChangeInput[];
  switchesMode: boolean;
  overlayRows: DomainRow[];
  finalRoutes: SiteHostRoute[];
  hashUrl: string | null;
  publish: () => Promise<void>;
}

/** Fixed-text failure carrying the problem slug stored on the version and the reason shown in `details`. */
class TlsApplyError extends ControlPlaneError {
  public constructor(
    code: ConstructorParameters<typeof ControlPlaneError>[0],
    message: string,
    public readonly problem: TlsVersionProblem,
    reason: string,
    retryable?: boolean,
  ) {
    super(code, message, {
      details: [{ field: "versionId", reason, message }],
      ...(retryable !== undefined ? { retryable } : {}),
    });
  }
}

const OUTCOME_ERRORS: Readonly<Record<string, () => TlsApplyError>> = {
  not_served_reverted: () =>
    new TlsApplyError("CERTIFICATE_SNI_MISMATCH", "The server did not serve the certificate; the previous setup was restored.", "sni_mismatch", "not_served"),
  acme_eviction_required: () =>
    new TlsApplyError(
      "CERTIFICATE_SNI_MISMATCH",
      "An automatic certificate is in the way. An administrator must complete this change.",
      "acme_eviction_required",
      "acme_certificate_conflict",
    ),
  manual_overlap: () =>
    new TlsApplyError("CERTIFICATE_SNI_MISMATCH", "Another imported certificate would be served for the same web address.", "manual_overlap", "manual_overlap"),
  captures_host: () =>
    new TlsApplyError("CERTIFICATE_IN_USE", "This certificate would also be served for another web address.", "captures_host", "captures_host"),
  start_failed_restored: () =>
    new TlsApplyError("CERTIFICATE_APPLY_FAILED", APPLY_FAILED_MESSAGE, "apply_failed", "proxy_start_restored"),
};

/** Whatever went wrong becomes a fixed-text error: an executor message (or anything it echoed) never travels on. */
function toFixedError(err: unknown): TlsApplyError {
  if (err instanceof TlsApplyError) return err;
  const code = (err as { code?: unknown } | null)?.code;
  if (code === "NODE_TUNNEL_OFFLINE") {
    return new TlsApplyError(
      "NODE_TUNNEL_OFFLINE",
      "The server hosting this site is temporarily unavailable. Try again in a moment.",
      "apply_failed",
      "node_tunnel_offline",
      true,
    );
  }
  const { reason } = executorReason(err);
  const retryable = reason === "TLS_MANIFEST_CONFLICT" || reason === "TLS_VERSION_MISSING" || reason === "TLS_VERSION_CONFLICT";
  if (!retryable && (code === "CERTIFICATE_INVALID" || code === "CERTIFICATE_EXPIRED" || code === "CERTIFICATE_HOSTNAME_MISMATCH")) {
    return new TlsApplyError(code, APPLY_FAILED_MESSAGE, "apply_failed", reason ?? "apply_failed");
  }
  return new TlsApplyError("CERTIFICATE_APPLY_FAILED", APPLY_FAILED_MESSAGE, "apply_failed", "apply_failed");
}

function parsePayload(payload: Record<string, unknown>): TlsApplyInput {
  const raw = payload["changes"];
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new ControlPlaneError("VALIDATION_ERROR", "The certificate change has no domains.");
  }
  const changes = raw.map((c): TlsChangeInput => {
    const e = c as { domainId?: unknown; versionId?: unknown } | null;
    if (typeof e?.domainId !== "string" || (e.versionId !== null && typeof e.versionId !== "string")) {
      throw new ControlPlaneError("VALIDATION_ERROR", "The certificate change is malformed.");
    }
    return { domainId: e.domainId, versionId: e.versionId };
  });
  const challenge = payload["challenge"];
  return {
    changes,
    evictAcme: payload["evictAcme"] === true,
    challenge: challenge === "http-01" || challenge === "dns-01" ? challenge : null,
  };
}

@Injectable()
export class SiteTlsApplier {
  public constructor(
    @Inject(DATABASE_CLIENT_TOKEN) private readonly dbClient: DatabaseClient,
    @Inject(DOCKER_EXECUTOR_TOKEN) private readonly executor: DockerExecutorPort,
    @Inject(CONTROL_PLANE_CONFIG_TOKEN) private readonly config: ControlPlaneRuntimeConfig,
    @Inject(TlsPublishService) private readonly publisher: TlsPublishService,
    @Optional() @Inject(NodeRouterService) private readonly nodeRouter?: NodeRouterService,
    @Optional() @Inject(EdgeRouteReconcilerService) private readonly edgeRouteReconciler?: EdgeRouteReconcilerService,
  ) {}

  /** Runs one queued `site.tls.apply` under the publish mutex. Throws a fixed-text error after settling a failure. */
  public apply(op: typeof operations.$inferSelect, payload: Record<string, unknown>): Promise<void> {
    return this.publisher.runExclusive(() => this.#run(op, parsePayload(payload)));
  }

  async #run(op: typeof operations.$inferSelect, input: TlsApplyInput): Promise<void> {
    const db = this.dbClient.db;
    const { organizationId, resourceId: siteId } = op;
    const progress: TlsProgress = {
      step: "stage",
      published: false,
      publishedHosts: [],
      usedEdgeFleet: false,
      routeSites: [],
      evicted: [],
      collateralHosts: [],
    };
    const restoreRoutes = new Map<string, () => Promise<void>>();

    const step = async (key: TlsStep, work: (() => Promise<void>) | null): Promise<void> => {
      progress.step = key;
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
      // The domains of the change may sit on several sites of the organisation: every one of them is staged and settled.
      const named = await db
        .select({ id: domains.id, siteId: domains.siteId })
        .from(domains)
        .where(and(inArray(domains.id, input.changes.map((c) => c.domainId)), eq(domains.organizationId, organizationId)));
      const siteIds = [...new Set([siteId, ...named.map((d) => d.siteId)])].sort();
      const ctxs: SiteCtx[] = [];
      for (const id of siteIds) {
        const [site] = await db
          .select()
          .from(sites)
          .where(and(eq(sites.id, id), eq(sites.organizationId, organizationId)))
          .limit(1);
        const [svc] = await db
          .select()
          .from(serviceInstances)
          .where(and(eq(serviceInstances.siteId, id), eq(serviceInstances.organizationId, organizationId)))
          .limit(1);
        const type = site ? findApiSiteType(site.siteType) : null;
        if (!site || !type || !svc) {
          throw new ControlPlaneError("NOT_FOUND", `Managed site '${id}' is incomplete`);
        }
        const hostId = this.nodeRouter
          ? ((await this.nodeRouter.resolveSiteHost(id))?.hostId ?? (id === siteId ? (op.targetHostId ?? null) : null))
          : null;
        ctxs.push({
          site,
          svc,
          hostId,
          rows: await listSiteDomains(db, id),
          changes: [],
          switchesMode: false,
          overlayRows: [],
          finalRoutes: [],
          hashUrl: null,
          publish: async () => undefined,
        });
      }

      const now = new Date();
      const rowById = new Map(ctxs.flatMap((c) => c.rows).map((r) => [r.id, r]));
      const versionIds = [...new Set(input.changes.flatMap((c) => (c.versionId === null ? [] : [c.versionId])))];
      const versions = new Map(
        (versionIds.length === 0
          ? []
          : await db
              .select({
                id: tlsCertificateVersions.id,
                certificateId: tlsCertificateVersions.certificateId,
                notAfter: tlsCertificateVersions.notAfter,
                fingerprintSha256: tlsCertificateVersions.fingerprintSha256,
              })
              .from(tlsCertificateVersions)
              .where(and(inArray(tlsCertificateVersions.id, versionIds), eq(tlsCertificateVersions.organizationId, organizationId)))
        ).map((v) => [v.id, v]),
      );
      for (const change of input.changes) {
        if (!rowById.has(change.domainId) || (change.versionId !== null && !versions.has(change.versionId))) {
          throw new ControlPlaneError("NOT_FOUND", "A web address or certificate of this change no longer exists.");
        }
      }

      const distinctHostIds = [...new Set(ctxs.map((c) => c.hostId))];
      const executorByHost = new Map<string | null, DockerExecutorPort>();
      const isRemoteByHost = new Map<string | null, boolean>();
      const acmeByHost = new Map<string | null, boolean>();
      for (const hostId of distinctHostIds) {
        const resolved = this.nodeRouter
          ? await this.nodeRouter.resolveHostExecutor(hostId)
          : { hostId, isRemote: false, executor: this.executor };
        executorByHost.set(hostId, resolved.executor);
        isRemoteByHost.set(hostId, resolved.isRemote);
      }
      const [anyRemoteHost] = await db
        .select({ id: hosts.id })
        .from(hosts)
        .where(and(eq(hosts.transportMode, "remote-outbound"), eq(hosts.enrollmentStatus, "enrolled")))
        .limit(1);
      const multiNodeMode = anyRemoteHost !== undefined;
      const hasRemoteSite = distinctHostIds.some((id) => isRemoteByHost.get(id) === true);
      let eligibleEdgeNodes: Awaited<ReturnType<typeof listEdgeNodes>> = [];
      if (multiNodeMode || hasRemoteSite) {
        const nonNullHostIds = distinctHostIds.filter((id): id is string => id !== null);
        const hostRows =
          nonNullHostIds.length > 0
            ? await db
                .select({ id: hosts.id, clusterId: hosts.clusterId })
                .from(hosts)
                .where(inArray(hosts.id, nonNullHostIds))
            : [];
        const clusterIds = new Set(hostRows.map((h) => h.clusterId));
        if (clusterIds.size === 0 || clusterIds.has(null)) {
          eligibleEdgeNodes = (await listEdgeNodes(db)).filter(
            (edge) => edge.networkExposure !== "nat-outbound",
          );
        } else {
          const seenEdgeIds = new Set<string>();
          for (const cid of clusterIds) {
            if (!cid) continue;
            for (const edge of await listEdgeNodes(db, cid)) {
              if (edge.networkExposure !== "nat-outbound" && !seenEdgeIds.has(edge.id)) {
                seenEdgeIds.add(edge.id);
                eligibleEdgeNodes.push(edge);
              }
            }
          }
        }
      }
      // In multi-node mode, even CP-hosted sites publish the full Edge TLS set across all eligible Edges
      // so remote-worker certificates are never evicted and remote Edges stay in sync.
      const useEdgeFleet = (multiNodeMode || hasRemoteSite) && eligibleEdgeNodes.length > 0;
      let localCpAcmeEnabled: boolean | undefined;
      for (const hostId of distinctHostIds) {
        const hostExecutor = executorByHost.get(hostId)!;
        let { acmeEnabled } = await hostExecutor.getCertificateStatus({ failuresSince: now.toISOString() });
        if (!acmeEnabled && useEdgeFleet && isRemoteByHost.get(hostId) === true) {
          localCpAcmeEnabled ??= await this.executor
            .getCertificateStatus({ failuresSince: now.toISOString() })
            .then((r) => r.acmeEnabled)
            .catch(() => false);
          acmeEnabled = localCpAcmeEnabled;
        }
        acmeByHost.set(hostId, acmeEnabled);
      }
      const toManual = input.changes.filter((c) => c.versionId !== null);
      const toAcme = input.changes.filter((c) => c.versionId === null);

      const domainHostId = new Map<string, string | null>();
      const acmeEnabledByDomain = new Map<string, boolean>();
      // Per site, the rows as they will be after the settle: what the route plan and the manual set are computed from.
      for (const ctx of ctxs) {
        const ctxAcmeEnabled = acmeByHost.get(ctx.hostId) ?? true;
        for (const row of ctx.rows) {
          domainHostId.set(row.id, ctx.hostId);
          acmeEnabledByDomain.set(row.id, ctxAcmeEnabled);
        }
        const mine = input.changes.filter((c) => ctx.rows.some((r) => r.id === c.domainId));
        ctx.changes = mine;
        ctx.switchesMode = mine.some((c) => (rowById.get(c.domainId)!.certMode === "manual") !== (c.versionId !== null));
        ctx.overlayRows = ctx.rows.map((row): DomainRow => {
          const change = mine.find((c) => c.domainId === row.id);
          if (!change) return row;
          if (change.versionId !== null) {
            return {
              ...row,
              certMode: "manual",
              manualCertificateVersionId: change.versionId,
              certStatus: "active",
              certProblem: null,
              certRetryAt: null,
              certAttempts: 0,
              certExpiresAt: versions.get(change.versionId)!.notAfter,
            };
          }
          return {
            ...row,
            certMode: "acme",
            manualCertificateVersionId: null,
            certStatus: ctxAcmeEnabled ? "requested" : "none",
            certProblem: null,
            certExpiresAt: null,
            certChallenge: input.challenge ?? row.certChallenge,
          };
        });
      }
      const switchesMode = ctxs.some((c) => c.switchesMode);

      const desired = await this.publisher.readDesiredGeneration();
      const overlay = new Map(input.changes.map((c) => [c.domainId, c.versionId] as const));
      const setByHost = new Map<string | null, TlsSet>();
      const edgeSet = useEdgeFleet ? await this.publisher.buildSet(overlay) : null;
      if (!useEdgeFleet) {
        for (const hostId of distinctHostIds) {
          setByHost.set(hostId, await this.publisher.buildSetForHost(hostId, overlay));
        }
      }
      // A host going back to ACME must stop serving the version it had: its fingerprint is the "not" expectation.
      const leavingIds = [
        ...new Set(
          toAcme.flatMap((c) => {
            const old = rowById.get(c.domainId)!;
            return old.certMode === "manual" && old.manualCertificateVersionId ? [old.manualCertificateVersionId] : [];
          }),
        ),
      ];
      const leaving = new Map(
        (leavingIds.length === 0
          ? []
          : await db
              .select({ id: tlsCertificateVersions.id, fingerprint: tlsCertificateVersions.fingerprintSha256 })
              .from(tlsCertificateVersions)
              .where(inArray(tlsCertificateVersions.id, leavingIds))
        ).map((v) => [v.id, v.fingerprint] as const),
      );
      const expectForHost = (hostId: string | null): TlsExpectation[] => [
        ...toManual
          .filter((c) => domainHostId.get(c.domainId) === hostId)
          .map((c) => ({
            hostname: rowById.get(c.domainId)!.hostname.toLowerCase(),
            fingerprintSha256: versions.get(c.versionId!)!.fingerprintSha256,
          })),
        ...toAcme
          .filter((c) => domainHostId.get(c.domainId) === hostId)
          .flatMap((c) => {
            const old = rowById.get(c.domainId)!;
            const fingerprint = old.manualCertificateVersionId ? leaving.get(old.manualCertificateVersionId) : undefined;
            return fingerprint ? [{ hostname: old.hostname.toLowerCase(), notFingerprintSha256: fingerprint }] : [];
          }),
      ];

      for (const ctx of ctxs) {
        const { site, svc, rows } = ctx;
        const ctxAcmeEnabled = acmeByHost.get(ctx.hostId) ?? true;
        const ctxExecutor = executorByHost.get(ctx.hostId)!;
        const primary = rows.find((r) => r.isPrimary && r.status === "active");
        const currentUrl = site.siteUrl ?? (primary ? `http://${primary.hostname}` : null);
        const wanted = desiredWordpressUrl(ctx.overlayRows, now, currentUrl, ctxAcmeEnabled);
        const spec = await buildApprovedServiceSpec(db, this.config, { organizationId, serviceInstanceId: svc.id });
        const isRemote = isRemoteByHost.get(ctx.hostId) === true;
        const publishRoutes = async (routeHosts: readonly SiteHostRoute[]) => {
          if (isRemote) {
            // Remote workers do not run Traefik ingress; Edge routes reconcile post-commit once DB rows reflect the change.
            return;
          }
          await ctxExecutor.applySiteRoutes({
            siteId: site.id,
            serviceInstanceId: svc.id,
            containerName: spec.containerName,
            internalPort: spec.internalPort ?? 80,
            hosts: routeHosts,
          });
        };
        ctx.finalRoutes = buildSiteHostRoutes(ctx.overlayRows, now, { transition: wanted !== currentUrl, acmeEnabled: ctxAcmeEnabled });
        // The hash keeps the not-yet-switched WordPress address, so the domain reconciler finishes that switch.
        ctx.hashUrl = site.siteUrl !== null && wanted !== site.siteUrl ? site.siteUrl : wanted;
        // The names are recorded first: a file the executor wrote whose answer is lost is still known to the panel.
        ctx.publish = async () => {
          await holdRoutesBeforePublish(db, site.id, ctx.finalRoutes);
          await publishRoutes(ctx.finalRoutes);
        };
        restoreRoutes.set(site.id, () => publishRoutes(buildSiteHostRoutes(rows, now, { acmeEnabled: ctxAcmeEnabled })));
      }

      const generationsByHost = new Map<string | null, number>();
      let edgeMaxGeneration = 0;
      let fleetAllConverged = false;
      let edgeServedHostIds: string[] = [];
      let edgeFailedEdges: readonly { readonly hostId: string; readonly lastError: string }[] = [];
      const edgeHostIds = eligibleEdgeNodes.map((e) => e.id);
      const hasEntriesToStage = useEdgeFleet
        ? edgeSet!.entries.length > 0
        : [...setByHost.values()].some((hostSet) => hostSet.entries.length > 0);
      const runStage = () =>
        step(
          "stage",
          hasEntriesToStage
            ? async () => {
                if (useEdgeFleet) {
                  for (const edge of eligibleEdgeNodes) {
                    if (
                      edge.transportMode === "remote-outbound" &&
                      this.nodeRouter &&
                      !this.nodeRouter.isTunnelConnected(edge.id, "docker-executor")
                    ) {
                      continue;
                    }
                    await this.publisher.putMissingOnHost(edge.id, edgeSet!).catch(() => undefined);
                  }
                  return;
                }
                for (const hostId of distinctHostIds) {
                  const hostSet = setByHost.get(hostId)!;
                  if (hostSet.entries.length === 0) continue;
                  await this.publisher.putMissingOnHost(hostId, hostSet);
                }
              }
            : null,
        );
      const runPublish = () =>
        step("publish", async () => {
          if (hasRemoteSite && !useEdgeFleet) {
            throw new TlsApplyError(
              "CERTIFICATE_APPLY_FAILED",
              APPLY_FAILED_MESSAGE,
              "apply_failed",
              "no_edge_nodes",
            );
          }
          if (useEdgeFleet) {
            const edgeExpect = distinctHostIds.flatMap((hostId) => expectForHost(hostId));
            const fanOut = await this.publisher.publishSetToEdgeFleet(edgeSet!, {
              hostIds: edgeHostIds,
              desiredGeneration: desired,
              expect: edgeExpect,
              evictAcme: input.evictAcme,
              // Defer edge_tls_publish_state writes until settle commits so rejected speculative applies leave no stale lastError.
              updateEdgeState: false,
            });
            edgeServedHostIds = fanOut.servedHostIds;
            edgeFailedEdges = fanOut.failedEdges;
            if (fanOut.servedHostIds.length > 0) {
              progress.published = true;
              progress.usedEdgeFleet = true;
              progress.publishedHosts.push(...fanOut.servedHostIds);
              progress.evicted.push(...fanOut.evicted);
              progress.collateralHosts.push(...fanOut.collateralHosts);
              edgeMaxGeneration = fanOut.maxGeneration;
            }
            if (fanOut.failureOutcome !== undefined) {
              throw (OUTCOME_ERRORS[fanOut.failureOutcome] ?? OUTCOME_ERRORS["start_failed_restored"]!)();
            }
            if (fanOut.servedHostIds.length === 0) {
              throw fanOut.failureError ?? new Error("No edge nodes served the TLS certificate.");
            }
            fleetAllConverged = fanOut.allConverged;
            return;
          }
          for (const hostId of distinctHostIds) {
            const hostSet = setByHost.get(hostId)!;
            const hostResult: TlsPublishResult = await this.publisher.publishSetOnHost(hostId, hostSet, {
              expect: expectForHost(hostId),
              evictAcme: input.evictAcme,
            });
            if (hostResult.outcome !== "served") {
              throw (OUTCOME_ERRORS[hostResult.outcome] ?? OUTCOME_ERRORS["start_failed_restored"]!)();
            }
            progress.published = true;
            progress.publishedHosts.push(hostId);
            generationsByHost.set(hostId, hostResult.generation);
            progress.evicted.push(...hostResult.evicted.map((e) => ({ resolver: e.resolver, main: e.main })));
            progress.collateralHosts.push(...hostResult.collateralHosts);
          }
        });
      const runRoutes = () =>
        step(
          "routes",
          switchesMode
            ? async () => {
                for (const ctx of ctxs.filter((c) => c.switchesMode)) {
                  progress.routeSites.push(ctx.site.id);
                  await ctx.publish();
                }
              }
            : null,
        );

      await runStage();
      if (toAcme.length > 0) {
        // Back to ACME: the host must route as ACME before the manual certificate leaves the store.
        await runRoutes();
        await runPublish();
      } else {
        await runPublish();
        await runRoutes();
      }

      let generation = edgeMaxGeneration;
      const removedSet = new Set<string>();
      if (!useEdgeFleet) {
        for (const hostId of distinctHostIds) {
          const hostGen = generationsByHost.get(hostId) ?? 0;
          if (hostGen > generation) generation = hostGen;
          const hostExecutor = executorByHost.get(hostId)!;
          const hostRemoved = await hostExecutor
            .manualTls({ action: "gc", baseGeneration: hostGen })
            .then((r) => r.removed)
            .catch(() => [] as string[]);
          for (const id of hostRemoved) removedSet.add(id);
        }
      }
      const removed = [...removedSet];

      await settleOperation(db, op.id, { status: "succeeded" }, async (tx) => {
        await this.#settleSuccess(tx, {
          op,
          sites: ctxs.map((c) => ({
            siteId: c.site.id,
            domainIds: c.changes.map((ch) => ch.domainId),
            routes: c.switchesMode ? { plan: c.finalRoutes, hash: routePlanHash(c.finalRoutes, c.hashUrl) } : null,
          })),
          changes: input.changes,
          versions,
          challenge: input.challenge,
          acmeEnabledByDomain,
          now,
          generation,
          desired,
          publishedHostIds: progress.publishedHosts.filter((id): id is string => id !== null),
          includesLocalHost: distinctHostIds.some((id) => isRemoteByHost.get(id) !== true),
          usedEdgeFleet: useEdgeFleet,
          fleetAllConverged,
          edgeServedHostIds,
          edgeFailedEdges,
          removed,
          evicted: progress.evicted,
          collateralHosts: progress.collateralHosts,
        });
      });

      if (useEdgeFleet && this.edgeRouteReconciler) {
        for (const ctx of ctxs) {
          await this.edgeRouteReconciler.reconcileSite(ctx.site.id).catch(() => undefined);
        }
      }
    } catch (err) {
      await this.#settleFailure(op, input, progress, err, restoreRoutes);
    }
  }

  async #settleSuccess(
    tx: HostingPanelDatabase,
    r: {
      op: typeof operations.$inferSelect;
      sites: readonly { siteId: string; domainIds: readonly string[]; routes: { plan: SiteHostRoute[]; hash: string } | null }[];
      changes: readonly TlsChangeInput[];
      versions: ReadonlyMap<string, { id: string; certificateId: string; notAfter: Date }>;
      challenge: CertChallenge | null;
      acmeEnabledByDomain: ReadonlyMap<string, boolean>;
      now: Date;
      generation: number;
      desired: number;
      publishedHostIds: readonly string[];
      includesLocalHost: boolean;
      usedEdgeFleet: boolean;
      fleetAllConverged: boolean;
      edgeServedHostIds: readonly string[];
      edgeFailedEdges: readonly { readonly hostId: string; readonly lastError: string }[];
      removed: readonly string[];
      evicted: readonly { resolver: string; main: string }[];
      collateralHosts: readonly string[];
    },
  ): Promise<void> {
    // The order of the row locks, as the enqueue (the assignment check), the converge pass, a certificate delete and
    // the challenge PATCH keep it (#431): the DNS provider row (DNS-01 only), then the site rows in id order, then the
    // TLS publish state, then the domain rows, the versions and the certificates. Every writer of a site's domain rows
    // (add, remove, set primary, move) takes that site's row first, so holding the site rows here keeps them out of
    // the domain rows below; a settle that took the domain rows first waited for a writer that held the site row and
    // wanted the same domain rows.
    //
    // DNS-01 is only written while the DNS provider is still set up. The administrator may have cleared it after the
    // switch was queued (a queued switch is no DNS-01 domain yet, so the clear passed): the address then keeps its
    // method, as an address the reconciler would never order. The provider row is locked first, as the enqueue and
    // the challenge PATCH do, and the lock holds until the commit, so a clear that comes later finds the DNS-01 domain.
    let challenge = r.challenge;
    let challengeDropped = false;
    const toAcme = r.changes.filter((c) => c.versionId === null).map((c) => c.domainId);
    const dnsChallenge = challenge === "dns-01" && toAcme.length > 0;
    if (dnsChallenge && !(await lockDnsProviderRow(tx))) {
      challenge = null;
      challengeDropped = true;
    }
    await tx
      .select({ id: sites.id })
      .from(sites)
      .where(inArray(sites.id, r.sites.map((s) => s.siteId)))
      .orderBy(sites.id)
      .for("update");
    await lockTlsPublishState(tx);
    if (dnsChallenge) {
      await tx.select({ id: domains.id }).from(domains).where(inArray(domains.id, toAcme)).orderBy(domains.id).for("update");
    }
    const left = new Set<string>();
    // An address removed while this run was in flight was still automatic, so its removal did not bump the generation.
    let addressGone = false;
    for (const change of r.changes) {
      if (change.versionId !== null) {
        const version = r.versions.get(change.versionId)!;
        const [before] = await tx.select({ mode: domains.certMode, version: domains.manualCertificateVersionId }).from(domains).where(eq(domains.id, change.domainId));
        if (before?.mode === "manual" && before.version && before.version !== change.versionId) left.add(before.version);
        const updated = await tx
          .update(domains)
          .set({
            certMode: "manual",
            manualCertificateVersionId: change.versionId,
            certStatus: "active",
            certProblem: null,
            certRetryAt: null,
            certAttempts: 0,
            certExpiresAt: version.notAfter,
            certTrusted: true,
            updatedAt: r.now,
          })
          .where(eq(domains.id, change.domainId))
          .returning({ id: domains.id });
        if (updated.length === 0) addressGone = true;
      } else {
        const domainAcmeEnabled = r.acmeEnabledByDomain.get(change.domainId) ?? true;
        const [before] = await tx.select({ mode: domains.certMode, version: domains.manualCertificateVersionId }).from(domains).where(eq(domains.id, change.domainId));
        if (before?.mode === "manual" && before.version) left.add(before.version);
        await tx
          .update(domains)
          .set({
            certMode: "acme",
            manualCertificateVersionId: null,
            certStatus: domainAcmeEnabled ? "requested" : "none",
            certProblem: null,
            certRetryAt: null,
            certAttempts: 0,
            certExpiresAt: null,
            certRequestedAt: domainAcmeEnabled ? r.now : null,
            ...(challenge ? { certChallenge: challenge } : {}),
            updatedAt: r.now,
          })
          .where(eq(domains.id, change.domainId));
      }
    }

    // Versions the changed domains left and nobody else uses: inactive (never touches another run's `applying`).
    const inactivated = (await this.publisher.inactivateUnused(tx)).filter((id) => left.has(id));
    const targetIds = [...new Set(r.changes.flatMap((c) => (c.versionId === null ? [] : [c.versionId])))];
    for (const versionId of targetIds) {
      const version = r.versions.get(versionId)!;
      await tx
        .update(tlsCertificateVersions)
        .set({ status: "active", activatedAt: r.now, lastCheckedAt: r.now, lastErrorCode: null, publishGeneration: r.generation })
        .where(eq(tlsCertificateVersions.id, versionId));
      await tx.update(tlsCertificates).set({ activeVersionId: versionId, updatedAt: r.now }).where(eq(tlsCertificates.id, version.certificateId));
    }
    for (const site of r.sites) {
      if (!site.routes) continue;
      await tx
        .update(sites)
        .set({ appliedRoutes: site.routes.plan, appliedRoutesHash: site.routes.hash, updatedAt: r.now })
        .where(eq(sites.id, site.siteId));
    }
    const enrolledRemoteHosts = await tx
      .select({ id: hosts.id })
      .from(hosts)
      .where(and(eq(hosts.transportMode, "remote-outbound"), eq(hosts.enrollmentStatus, "enrolled")));
    const publishedAllHosts = r.usedEdgeFleet
      ? r.fleetAllConverged
      : enrolledRemoteHosts.length === 0 ||
        (r.includesLocalHost && enrolledRemoteHosts.every((h) => r.publishedHostIds.includes(h.id)));
    if (r.usedEdgeFleet) {
      const existingEdgeStates =
        r.edgeFailedEdges.length > 0 ? await listEdgeTlsPublishStates(tx) : [];
      const prevConfirmedByHost = new Map(
        existingEdgeStates.map((s) => [s.hostId, s.confirmedGeneration]),
      );
      for (const hostId of r.edgeServedHostIds) {
        await upsertEdgeTlsPublishState(tx, {
          hostId,
          desiredGeneration: r.desired,
          confirmedGeneration: r.desired,
          lastError: null,
        });
      }
      for (const failed of r.edgeFailedEdges) {
        const prevConfirmed = prevConfirmedByHost.get(failed.hostId) ?? 0;
        await upsertEdgeTlsPublishState(tx, {
          hostId: failed.hostId,
          desiredGeneration: r.desired,
          confirmedGeneration: Math.min(prevConfirmed, r.desired),
          lastError: failed.lastError,
        });
      }
    }
    if (publishedAllHosts) {
      await tx
        .update(tlsPublishState)
        .set({ confirmedGeneration: sql`greatest(${tlsPublishState.confirmedGeneration}, ${r.desired})`, updatedAt: r.now })
        .where(eq(tlsPublishState.id, "default"));
    }
    // The publish served the version for a name that is gone: the next converge pass republishes the database set and
    // retires it. Without this the confirmed generation above would hide it.
    if (addressGone) await bumpTlsDesiredGeneration(tx);
    for (const site of r.sites) {
      await appendAuditEvent(tx, {
        actorId: null,
        actorType: "system",
        organizationId: r.op.organizationId,
        action: "site.tls_certificate.applied",
        targetType: "site",
        targetId: site.siteId,
        details: {
          operationId: r.op.id,
          domainIds: site.domainIds,
          versionIds: targetIds,
          inactivatedVersionIds: inactivated,
          removedVersionIds: [...r.removed],
          evicted: r.evicted.map((e) => ({ resolver: e.resolver, main: e.main })),
          collateralHosts: [...r.collateralHosts],
          // The enqueue's row said `dns-01`: the provider was removed since, so the address kept its method.
          ...(challengeDropped ? { challengeDropped: true } : {}),
        },
      });
    }
  }

  /** The routes call may have taken effect without the database knowing: forget the applied hash so the next reconcile republishes. */
  async #parkAmbiguous(op: typeof operations.$inferSelect, progress: TlsProgress): Promise<never> {
    if (progress.routeSites.length > 0) {
      await this.dbClient.db
        .update(sites)
        .set({ appliedRoutesHash: null, updatedAt: new Date() })
        .where(inArray(sites.id, progress.routeSites))
        .catch(() => undefined);
    }
    throw new ControlPlaneError("OPERATION_AMBIGUOUS", SITE_TLS_INTERRUPTED, {
      details: [{ field: "versionId", reason: "apply_failed", message: SITE_TLS_INTERRUPTED }],
    });
  }

  async #settleFailure(
    op: typeof operations.$inferSelect,
    input: TlsApplyInput,
    progress: TlsProgress,
    err: unknown,
    restoreRoutes: ReadonlyMap<string, () => Promise<void>>,
  ): Promise<never> {
    const db = this.dbClient.db;
    // A lost answer may have taken effect: the worker parks the operation as unknown, its recovery raises the desired
    // generation (also for a change that names no version still to apply) and the next converge pass tries to publish
    // the stored set again; the executor accepts it only if it still passes the SNI checks, otherwise the pass answers
    // `unconverged` until an apply succeeds.
    // The worker stores the message of what we throw, so it is fixed text, never the executor's.
    if (isAmbiguousFailure(err)) return this.#parkAmbiguous(op, progress);
    const fixed = toFixedError(err);

    try {
      for (const id of progress.routeSites) await restoreRoutes.get(id)?.();
      if (progress.publishedHosts.length > 0) {
        if (progress.usedEdgeFleet) {
          const currentFullSet = await this.publisher.buildSet();
          const servedEdgeIds = progress.publishedHosts.filter((id): id is string => id !== null);
          const back = await this.publisher.publishSetToEdgeFleet(currentFullSet, {
            hostIds: servedEdgeIds,
            expect: [],
            updateEdgeState: false,
          });
          if (!back.allConverged) throw new Error("rollback not served");
        } else {
          for (const hostId of progress.publishedHosts) {
            const currentForHost = await this.publisher.buildSetForHost(hostId);
            const back = await this.publisher.publishSetOnHost(hostId, currentForHost, { expect: [] });
            if (back.outcome !== "served") throw new Error("rollback not served");
          }
        }
      }
    } catch {
      // The executor may hold a set the database does not: the operation stays in doubt, its recovery raises the desired
      // generation and the next converge pass tries to publish the stored set again (only if it still passes the SNI
      // checks; otherwise the pass answers `unconverged` until an apply succeeds).
      return this.#parkAmbiguous(op, progress);
    }

    const steps = await db.select().from(operationSteps).where(eq(operationSteps.operationId, op.id));
    for (const s of steps) {
      if (s.key === progress.step && !["succeeded", "failed", "skipped", "cancelled"].includes(s.status)) {
        await updateOperationStepTransactional(db, op.id, s.key, "failed", STEP_FAILED);
      } else if (s.status === "pending") {
        await updateOperationStepTransactional(db, op.id, s.key, "skipped", STEP_SKIPPED);
      }
    }

    const targetIds = [...new Set(input.changes.flatMap((c) => (c.versionId === null ? [] : [c.versionId])))];
    const [latest] = await db.select().from(operations).where(eq(operations.id, op.id)).limit(1);
    if (latest && !isTerminalOperationStatus(latest.status) && canTransitionOperation(latest.status, "failed")) {
      await settleOperation(db, op.id, { status: "failed", errorCode: fixed.code, errorMessage: SITE_TLS_FAILED }, async (tx) => {
        if (targetIds.length > 0) {
          await tx
            .update(tlsCertificateVersions)
            .set({ status: "failed", lastErrorCode: fixed.problem })
            .where(and(inArray(tlsCertificateVersions.id, targetIds), eq(tlsCertificateVersions.status, "applying")));
        }
        const [first] = targetIds.length > 0
          ? await tx
              .select({ certificateId: tlsCertificateVersions.certificateId })
              .from(tlsCertificateVersions)
              .where(eq(tlsCertificateVersions.id, targetIds[0]!))
          : [];
        await appendAuditEvent(tx, {
          actorId: null,
          actorType: "system",
          organizationId: op.organizationId,
          action: "site.tls_certificate.apply_failed",
          targetType: first ? "tls_certificate" : "site",
          targetId: first?.certificateId ?? op.resourceId,
          details: {
            operationId: op.id,
            siteId: op.resourceId,
            versionId: targetIds[0] ?? null,
            step: progress.step,
            code: fixed.code,
            ...(progress.evicted.length > 0 ? { evicted: progress.evicted } : {}),
            ...(progress.collateralHosts.length > 0 ? { collateralHosts: progress.collateralHosts } : {}),
          },
        });
      });
    }
    throw fixed;
  }
}
