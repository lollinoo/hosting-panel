import { Inject, Injectable, Optional } from "@nestjs/common";
import {
  EdgeTlsFleetStatusDtoSchema,
  OPERATION_TERMINAL_STATUSES,
  MANUAL_TLS_MAX_EXPECTATIONS,
  type EdgeTlsFleetStatusDto,
  type EdgeTlsNodeStatusDto,
} from "@hosting-panel/contracts";
import {
  and,
  desc,
  domains,
  eq,
  hostAllocations,
  hosts,
  inArray,
  isNotNull,
  listEdgeNodes,
  listEdgeTlsPublishStates,
  lockTlsPublishState,
  not,
  operations,
  readTlsVersionKey,
  sites,
  sql,
  tlsCertificateVersions,
  tlsCertificates,
  tlsPublishState,
  upsertEdgeTlsPublishState,
  type DatabaseClient,
  type DatabaseExecutor,
  type HostingPanelDatabase,
} from "@hosting-panel/database";
import type { DockerExecutorPort, ManualTlsResult } from "@hosting-panel/executor-contracts";
import { sanitizePublicErrorMessage } from "../common/control-plane.error.js";
import { NodeRouterService } from "../nodes/node-router.service.js";
import {
  ControlPlaneLeaderService,
  loopLeaseTtlMs,
  runWithLeaderIfEnabled,
} from "../runtime/control-plane-leader.service.js";
import {
  CONTROL_PLANE_CONFIG_TOKEN,
  DATABASE_CLIENT_TOKEN,
  DOCKER_EXECUTOR_TOKEN,
  type ControlPlaneRuntimeConfig,
} from "../tokens.js";
import { recordExpiryAudits } from "./tls-expiry.js";

// HCP-SPEC-004 A5/A6/D9: the one place that talks to the executor's manual-certificate store about the whole set.
// The applier of a `site.tls.apply` run and the converge tick both go through `runExclusive`, so a tick never
// republishes while an apply is between its publish and its settle. The executor's compare-and-swap generation is the
// authority for conflicts; `tls_publish_state.desired_generation` only says "something in the database changed".

const EXPIRY_AUDIT_EVERY_MS = 60 * 60_000;
const PUBLISH_PUT_ATTEMPTS = 2;
// Executor conditions that a fresh read of its inventory resolves (A5: retry once).
const RETRYABLE_REASONS: ReadonlySet<string> = new Set(["TLS_MANIFEST_CONFLICT", "TLS_VERSION_MISSING"]);

/** One published version and the hosts assigned to it. */
export interface TlsSetEntry {
  readonly versionId: string;
  readonly assignedHosts: string[];
}

/** The manual set the database wants served, with the fingerprints the executor must hold. */
export interface TlsSet {
  readonly entries: TlsSetEntry[];
  readonly fingerprints: ReadonlyMap<string, string>;
}

export type TlsExpectation =
  | { readonly hostname: string; readonly fingerprintSha256: string }
  | { readonly hostname: string; readonly notFingerprintSha256: string };

export type TlsPublishResult = ManualTlsResult<"publish">;

export interface TlsConvergeResult {
  readonly status: "busy" | "idle" | "converged" | "unconverged";
  readonly outcome?: TlsPublishResult["outcome"];
}

/** The `reason` / `versionIds` an executor error carries (IPC client and in-process store errors alike). */
export function executorReason(err: unknown): { reason: string | undefined; versionIds: string[] } {
  const e = err as { reason?: unknown; versionIds?: unknown } | null | undefined;
  return {
    reason: typeof e?.reason === "string" ? e.reason : undefined,
    versionIds: Array.isArray(e?.versionIds) ? e.versionIds.filter((v): v is string => typeof v === "string") : [],
  };
}

@Injectable()
export class TlsPublishService {
  #tail: Promise<unknown> = Promise.resolve();
  #timer: NodeJS.Timeout | null = null;
  #stopped = false;
  #lastExpiryAuditAt = 0;
  #serial: Promise<unknown> = Promise.resolve();
  /** The boot converge is repeated on every tick until it has succeeded once (the executor may be down at boot). */
  #bootPending = false;

  public constructor(
    @Inject(DATABASE_CLIENT_TOKEN) private readonly dbClient: DatabaseClient,
    @Inject(DOCKER_EXECUTOR_TOKEN) private readonly executor: DockerExecutorPort,
    @Inject(CONTROL_PLANE_CONFIG_TOKEN) private readonly config: ControlPlaneRuntimeConfig,
    @Optional() @Inject(ControlPlaneLeaderService) private readonly leader?: ControlPlaneLeaderService,
    @Optional() @Inject(NodeRouterService) private readonly nodeRouter?: NodeRouterService,
  ) {}

  /** In-process mutex: `work` starts when every earlier call has finished (its own failure does not block the next). */
  public runExclusive<T>(work: () => Promise<T>): Promise<T> {
    const run = this.#tail.then(work);
    this.#tail = run.catch(() => undefined);
    return run;
  }

  /** The `desired_generation` read before a set is built: after a served publish, `confirmed` catches up to it. */
  public async readDesiredGeneration(): Promise<number> {
    const [row] = await this.dbClient.db.select({ desired: tlsPublishState.desiredGeneration }).from(tlsPublishState);
    return row?.desired ?? 0;
  }

  /**
   * The active TLS set after `overlay` (domainId -> version, or null when the domain returns to ACME) is applied to
   * the domain rows, combined with active centralized ACME broker certificates not claimed by a manual domain.
   */
  public async buildSet(
    overlay: ReadonlyMap<string, string | null> = new Map(),
    ex: DatabaseExecutor = this.dbClient.db,
  ): Promise<TlsSet> {
    const overlayIds = [...overlay.keys()];
    const rows = await ex
      .select({
        id: domains.id,
        hostname: domains.hostname,
        certMode: domains.certMode,
        versionId: domains.manualCertificateVersionId,
      })
      .from(domains)
      .where(
        overlayIds.length > 0
          ? sql`${domains.certMode} = 'manual' OR ${inArray(domains.id, overlayIds)}`
          : eq(domains.certMode, "manual"),
      );
    return this.#assembleSet(rows, overlay, null, ex);
  }

  /**
   * Host-scoped TLS set so remote worker hosts NEVER receive private keys belonging to other hosts or tenants.
   *
   * - `hostId === null`: returns the full platform set (used by Edge fleet fan-out and legacy single-node callers).
   * - `remote-outbound` host: strictly includes ONLY manual certificates assigned to domains of sites hosted on that
   *   exact `hostId`, plus centralized ACME broker certificates matching hostnames hosted on that `hostId`.
   * - Local (`local-uds`) host: when no `remote-outbound` hosts exist, preserves single-node `buildSet()` behavior;
   *   in multi-node topologies, scopes strictly to domains hosted on non-remote (`local-uds`) hosts so local Traefik
   *   never fails SNI verification on a remote worker's domain or leaks keys across hosts.
   */
  public async buildSetForHost(
    hostId: string | null,
    overlay: ReadonlyMap<string, string | null> = new Map(),
    ex: DatabaseExecutor = this.dbClient.db,
  ): Promise<TlsSet> {
    if (hostId === null) {
      return this.buildSet(overlay, ex);
    }

    const [targetHost] = await ex
      .select({ id: hosts.id, transportMode: hosts.transportMode })
      .from(hosts)
      .where(eq(hosts.id, hostId))
      .limit(1);
    if (!targetHost) {
      return { entries: [], fingerprints: new Map() };
    }

    if (targetHost.transportMode === "remote-outbound") {
      const hostDomains = await ex
        .select({
          id: domains.id,
          hostname: domains.hostname,
          certMode: domains.certMode,
          versionId: domains.manualCertificateVersionId,
        })
        .from(domains)
        .innerJoin(sites, eq(sites.id, domains.siteId))
        .innerJoin(hostAllocations, eq(hostAllocations.id, sites.hostAllocationId))
        .where(eq(hostAllocations.hostId, hostId));
      const allowedHostnames = new Set(hostDomains.map((r) => r.hostname.toLowerCase()));
      return this.#assembleSet(hostDomains, overlay, allowedHostnames, ex);
    }

    const [remoteExists] = await ex
      .select({ id: hosts.id })
      .from(hosts)
      .where(and(eq(hosts.transportMode, "remote-outbound"), eq(hosts.enrollmentStatus, "enrolled")))
      .limit(1);
    if (!remoteExists) {
      return this.buildSet(overlay, ex);
    }

    const localDomains = await ex
      .select({
        id: domains.id,
        hostname: domains.hostname,
        certMode: domains.certMode,
        versionId: domains.manualCertificateVersionId,
      })
      .from(domains)
      .innerJoin(sites, eq(sites.id, domains.siteId))
      .innerJoin(hostAllocations, eq(hostAllocations.id, sites.hostAllocationId))
      .innerJoin(hosts, eq(hosts.id, hostAllocations.hostId))
      .where(not(eq(hosts.transportMode, "remote-outbound")));
    const allowedHostnames = new Set(localDomains.map((r) => r.hostname.toLowerCase()));
    return this.#assembleSet(localDomains, overlay, allowedHostnames, ex);
  }

  async #assembleSet(
    rows: readonly {
      id: string;
      hostname: string;
      certMode: string;
      versionId: string | null;
    }[],
    overlay: ReadonlyMap<string, string | null>,
    allowedAcmeHostnames: ReadonlySet<string> | null,
    ex: DatabaseExecutor,
  ): Promise<TlsSet> {
    const hostsByVersion = new Map<string, string[]>();
    const claimedHosts = new Set<string>();
    const excludedHosts = new Set<string>();
    for (const row of rows) {
      const host = row.hostname.toLowerCase();
      if (overlay.has(row.id) && overlay.get(row.id) === null) {
        excludedHosts.add(host);
        continue;
      }
      const versionId = overlay.has(row.id) ? overlay.get(row.id)! : row.certMode === "manual" ? row.versionId : null;
      if (versionId === null || versionId === undefined) continue;
      claimedHosts.add(host);
      hostsByVersion.set(versionId, [...(hostsByVersion.get(versionId) ?? []), host]);
    }

    const fingerprints = new Map<string, string>();
    if (allowedAcmeHostnames === null || allowedAcmeHostnames.size > 0) {
      const acmeRows = await ex
        .select({
          versionId: tlsCertificateVersions.id,
          fingerprint: tlsCertificateVersions.fingerprintSha256,
          sanDns: tlsCertificateVersions.sanDns,
        })
        .from(tlsCertificates)
        .innerJoin(
          tlsCertificateVersions,
          eq(tlsCertificates.activeVersionId, tlsCertificateVersions.id),
        )
        .where(
          and(
            eq(tlsCertificates.source, "acme"),
            eq(tlsCertificateVersions.status, "active"),
          ),
        )
        .orderBy(
          desc(tlsCertificateVersions.activatedAt),
          desc(tlsCertificateVersions.createdAt),
          desc(tlsCertificates.id),
        );
      for (const row of acmeRows) {
        const availableHosts = [
          ...new Set(row.sanDns.map((h) => h.toLowerCase())),
        ].filter(
          (host) =>
            (allowedAcmeHostnames === null || allowedAcmeHostnames.has(host)) &&
            !claimedHosts.has(host) &&
            !excludedHosts.has(host),
        );
        if (availableHosts.length === 0) continue;
        for (const host of availableHosts) {
          claimedHosts.add(host);
        }
        hostsByVersion.set(row.versionId, [
          ...(hostsByVersion.get(row.versionId) ?? []),
          ...availableHosts,
        ]);
        fingerprints.set(row.versionId, row.fingerprint);
      }
    }

    const versionIds = [...hostsByVersion.keys()].sort();
    const missingFingerprints = versionIds.filter((id) => !fingerprints.has(id));
    if (missingFingerprints.length > 0) {
      const found = await ex
        .select({ id: tlsCertificateVersions.id, fingerprint: tlsCertificateVersions.fingerprintSha256 })
        .from(tlsCertificateVersions)
        .where(inArray(tlsCertificateVersions.id, missingFingerprints));
      for (const v of found) fingerprints.set(v.id, v.fingerprint);
    }
    return {
      entries: versionIds
        .filter((id) => fingerprints.has(id))
        .map((versionId) => ({ versionId, assignedHosts: [...new Set(hostsByVersion.get(versionId)!)].sort() })),
      fingerprints,
    };
  }

  /** Sends the key material of the versions the executor does not hold (JIT decrypt; the plaintext never leaves this frame). */
  public putMissing(set: TlsSet, inventory?: ManualInventory): Promise<string[]> {
    return this.#putMissingOnExecutor(this.executor, set, inventory);
  }

  /** Sends missing certificate versions to the executor hosting `hostId` (local executor when `hostId` is null or local). */
  public async putMissingOnHost(
    hostId: string | null,
    set: TlsSet,
    inventory?: ManualInventory,
  ): Promise<void> {
    const executor = await this.#resolveExecutorForHost(hostId);
    await this.#putMissingOnExecutor(executor, set, inventory);
  }

  async #putMissingOnExecutor(
    executor: DockerExecutorPort,
    set: TlsSet,
    inventory?: ManualInventory,
  ): Promise<string[]> {
    const inv = inventory ?? (await executor.manualTls({ action: "inventory" }));
    const held = new Set(inv.versions.map((v) => v.versionId));
    for (const id of inv.missing) held.delete(id);
    const missing = set.entries.map((e) => e.versionId).filter((id) => !held.has(id));
    await this.#putVersionsOnExecutor(executor, missing, set);
    return missing;
  }

  async putVersions(versionIds: readonly string[], set: TlsSet): Promise<void> {
    await this.#putVersionsOnExecutor(this.executor, versionIds, set);
  }

  async #putVersionsOnExecutor(
    executor: DockerExecutorPort,
    versionIds: readonly string[],
    set: TlsSet,
  ): Promise<void> {
    for (const versionId of versionIds) {
      const fingerprintSha256 = set.fingerprints.get(versionId);
      if (fingerprintSha256 === undefined) continue;
      const material = await readTlsVersionKey(this.dbClient.db, { versionId, masterKey: this.config.secretsMasterKey });
      await executor.manualTls({
        action: "putVersion",
        versionId,
        fullchainPem: material.fullchainPem,
        keyPem: material.privateKeyPem,
        fingerprintSha256,
      });
    }
  }

  /**
   * Compare-and-swap publish of `set`: reads the executor's inventory for the base generation, puts the missing
   * versions, publishes with `expect`. A manifest conflict or missing versions are re-read and retried once; any other
   * executor error is the caller's. The result may be a refusal (`outcome` other than `served`): nothing was changed.
   */
  public publishSet(
    set: TlsSet,
    opts: { readonly expect: readonly TlsExpectation[]; readonly evictAcme?: boolean },
  ): Promise<TlsPublishResult> {
    return this.#publishSetOnExecutor(this.executor, set, opts);
  }

  /** Compare-and-swap publish of `set` on the executor hosting `hostId` (local executor when `hostId` is null or local). */
  public async publishSetOnHost(
    hostId: string | null,
    set: TlsSet,
    opts?: { readonly expect: readonly TlsExpectation[]; readonly evictAcme?: boolean },
  ): Promise<TlsPublishResult> {
    const executor = await this.#resolveExecutorForHost(hostId);
    return this.#publishSetOnExecutor(executor, set, opts ?? { expect: this.expectAll(set) });
  }

  public async publishCurrentSet(): Promise<TlsPublishResult> {
    const set = await this.buildSet();
    return this.publishSet(set, { expect: this.expectAll(set) });
  }

  async #resolveExecutorForHost(hostId: string | null): Promise<DockerExecutorPort> {
    if (!hostId || !this.nodeRouter) {
      return this.executor;
    }
    const resolved = await this.nodeRouter.resolveHostExecutor(hostId);
    return resolved.executor;
  }

  async #publishSetOnExecutor(
    executor: DockerExecutorPort,
    set: TlsSet,
    opts: { readonly expect: readonly TlsExpectation[]; readonly evictAcme?: boolean },
  ): Promise<TlsPublishResult> {
    let lastError: unknown;
    for (let attempt = 0; attempt < PUBLISH_PUT_ATTEMPTS; attempt += 1) {
      const inventory = await executor.manualTls({ action: "inventory" });
      await this.#putMissingOnExecutor(executor, set, inventory);
      try {
        return await executor.manualTls({
          action: "publish",
          baseGeneration: inventory.generation,
          entries: set.entries.map((e) => ({ versionId: e.versionId, assignedHosts: e.assignedHosts })),
          expect: opts.expect.map((e) => ({ ...e })),
          evictAcme: opts.evictAcme === true,
        });
      } catch (err) {
        const { reason } = executorReason(err);
        if (reason === undefined || !RETRYABLE_REASONS.has(reason)) throw err;
        lastError = err;
      }
    }
    throw lastError;
  }

  /** Reads per-Edge TLS generation convergence across all enrolled Edge Nodes. */
  public async getEdgeFleetStatus(clusterId?: string): Promise<EdgeTlsFleetStatusDto> {
    const db = this.dbClient.db;
    const desiredGeneration = await this.readDesiredGeneration();
    const edgeNodes = (await listEdgeNodes(db, clusterId)).filter(
      (edge) => edge.networkExposure !== "nat-outbound",
    );
    const states = await listEdgeTlsPublishStates(db, clusterId);
    const stateByHostId = new Map(states.map((s) => [s.hostId, s]));

    const edges: EdgeTlsNodeStatusDto[] = edgeNodes.map((edge) => {
      const state = stateByHostId.get(edge.id);
      const effectiveDesired = Math.max(desiredGeneration, state?.desiredGeneration ?? 0);
      const confirmedGeneration = state?.confirmedGeneration ?? 0;
      const lastError = state?.lastError ?? null;
      const converged =
        state !== undefined &&
        lastError === null &&
        confirmedGeneration >= effectiveDesired;
      return {
        hostId: edge.id,
        hostname: edge.hostname,
        faultDomainId: edge.faultDomainId ?? null,
        desiredGeneration: effectiveDesired,
        confirmedGeneration,
        converged,
        lastError,
        updatedAt: (state?.updatedAt ?? edge.updatedAt).toISOString(),
      };
    });

    const convergedEdges = edges.filter((e) => e.converged).length;
    return EdgeTlsFleetStatusDtoSchema.parse({
      desiredGeneration,
      totalEdges: edges.length,
      convergedEdges,
      allConverged: convergedEdges === edges.length,
      edges,
    });
  }

  /**
   * Fan-out atomic TLS publish across all enrolled Edge Nodes (local and remote outbound tunnels).
   * A failure on one Edge Node is isolated and recorded in `edge_tls_publish_state.last_error`
   * without blocking healthy Edge Nodes.
   */
  public publishToEdgeFleet(clusterId?: string): Promise<EdgeTlsFleetStatusDto> {
    return this.runExclusive(() => this.#publishToEdgeFleet(clusterId));
  }

  /**
   * Publishes an already-assembled `TlsSet` across eligible Edge Nodes without re-acquiring `runExclusive`.
   * Callers (such as `SiteTlsApplier`) must already hold `runExclusive`.
   */
  public async publishSetToEdgeFleet(
    set: TlsSet,
    opts: {
      readonly clusterId?: string;
      readonly hostIds?: readonly string[];
      readonly desiredGeneration?: number;
      readonly expect: readonly TlsExpectation[];
      readonly evictAcme?: boolean;
      readonly updateEdgeState?: boolean;
    },
  ): Promise<{
    readonly fleetStatus: EdgeTlsFleetStatusDto;
    readonly servedHostIds: string[];
    readonly allConverged: boolean;
    readonly maxGeneration: number;
    readonly evicted: { resolver: string; main: string }[];
    readonly collateralHosts: string[];
    readonly failureOutcome?: TlsPublishResult["outcome"];
    readonly failureError?: unknown;
    readonly failedEdges: { readonly hostId: string; readonly lastError: string }[];
  }> {
    const db = this.dbClient.db;
    const hostIdFilter = opts.hostIds ? new Set(opts.hostIds) : null;
    const edgeNodes = (await listEdgeNodes(db, opts.clusterId)).filter(
      (edge) =>
        edge.networkExposure !== "nat-outbound" &&
        (hostIdFilter === null || hostIdFilter.has(edge.id)),
    );
    const existingStates = await listEdgeTlsPublishStates(db, opts.clusterId);
    const desiredGeneration = opts.desiredGeneration ?? (await this.readDesiredGeneration());
    const fanOut = await this.#publishToEdgeNodes({
      edgeNodes,
      set,
      desiredGeneration,
      existingStates,
      expect: opts.expect,
      evictAcme: opts.evictAcme,
      updateEdgeState: opts.updateEdgeState,
    });
    const fleetStatus = await this.getEdgeFleetStatus(opts.clusterId);
    return {
      fleetStatus,
      ...fanOut,
    };
  }

  async #publishToEdgeFleet(clusterId?: string): Promise<EdgeTlsFleetStatusDto> {
    const db = this.dbClient.db;
    const { desiredGeneration, set, edgeNodes, existingStates } = await db.transaction(async (tx) => {
      const state = await lockTlsPublishState(tx);
      const snapshotSet = await this.buildSet(new Map(), tx);
      const nodes = (await listEdgeNodes(tx, clusterId)).filter(
        (edge) => edge.networkExposure !== "nat-outbound",
      );
      const states = await listEdgeTlsPublishStates(tx, clusterId);
      return {
        desiredGeneration: state.desiredGeneration,
        set: snapshotSet,
        edgeNodes: nodes,
        existingStates: states,
      };
    });

    await this.#publishToEdgeNodes({
      edgeNodes,
      set,
      desiredGeneration,
      existingStates,
      expect: this.expectAll(set),
    });

    const fleetStatus = await this.getEdgeFleetStatus(clusterId);
    if (
      clusterId === undefined &&
      fleetStatus.allConverged &&
      (await this.#activeApplyCount(db)) === 0
    ) {
      await this.#settleConverged(desiredGeneration).catch(() => undefined);
    }
    return fleetStatus;
  }

  async #publishToEdgeNodes(params: {
    readonly edgeNodes: readonly Awaited<ReturnType<typeof listEdgeNodes>>[number][];
    readonly set: TlsSet;
    readonly desiredGeneration: number;
    readonly existingStates: readonly Awaited<ReturnType<typeof listEdgeTlsPublishStates>>[number][];
    readonly expect: readonly TlsExpectation[];
    readonly evictAcme?: boolean;
    readonly onlyIfDirty?: boolean;
    readonly dirty?: boolean;
    readonly updateEdgeState?: boolean;
  }): Promise<{
    readonly servedHostIds: string[];
    readonly allConverged: boolean;
    readonly maxGeneration: number;
    readonly evicted: { resolver: string; main: string }[];
    readonly collateralHosts: string[];
    readonly failureOutcome?: TlsPublishResult["outcome"];
    readonly failureError?: unknown;
    readonly failedEdges: { readonly hostId: string; readonly lastError: string }[];
  }> {
    const db = this.dbClient.db;
    const stateByHostId = new Map(params.existingStates.map((s) => [s.hostId, s]));
    const servedHostIds: string[] = [];
    const failedEdges: { readonly hostId: string; readonly lastError: string }[] = [];
    const evicted: { resolver: string; main: string }[] = [];
    const collateralHosts: string[] = [];
    let allConverged = params.edgeNodes.length > 0;
    let maxGeneration = 0;
    let failureOutcome: TlsPublishResult["outcome"] | undefined;
    let failureError: unknown;
    const updateEdgeState = params.updateEdgeState !== false;

    await Promise.allSettled(
      params.edgeNodes.map(async (edge) => {
        const prevConfirmed = stateByHostId.get(edge.id)?.confirmedGeneration ?? 0;
        try {
          if (!this.nodeRouter && edge.transportMode === "remote-outbound") {
            throw new Error("Remote edge node router is unavailable.");
          }
          const targetExecutor = this.nodeRouter
            ? await this.nodeRouter.getExecutorForHost(edge.id)
            : this.executor;
          // Strict false check so minimal test stubs omitting isRuntimeAvailable still proceed.
          if (targetExecutor.isRuntimeAvailable === false) {
            throw new Error("Edge node is temporarily unavailable.");
          }
          if (typeof targetExecutor.ensureIngressProxy === "function") {
            try {
              await targetExecutor.ensureIngressProxy();
            } catch (ensureErr) {
              const code =
                ensureErr !== null && typeof ensureErr === "object" && "code" in ensureErr
                  ? (ensureErr as { readonly code?: unknown }).code
                  : undefined;
              // Allow older remote docker-executor daemons without POST /v1/ingress/ensure to proceed to manualTls.
              if (code !== "NOT_FOUND" && code !== "NOT_SUPPORTED") {
                throw ensureErr;
              }
            }
          }
          let generation: number;
          if (params.onlyIfDirty) {
            const converged = await this.#convergeExecutor(
              targetExecutor,
              params.set,
              params.dirty === true,
            );
            if (!converged.converged) {
              allConverged = false;
              failureOutcome ??= converged.outcome;
              throw new Error(`TLS publish rejected with outcome '${converged.outcome}'`);
            }
            generation = converged.generation;
          } else {
            const result = await this.#publishSetOnExecutor(targetExecutor, params.set, {
              expect: params.expect,
              evictAcme: params.evictAcme,
            });
            if (result.outcome !== "served") {
              allConverged = false;
              failureOutcome ??= result.outcome;
              throw new Error(`TLS publish rejected with outcome '${result.outcome}'`);
            }
            generation = result.generation;
            evicted.push(...result.evicted.map((e) => ({ resolver: e.resolver, main: e.main })));
            collateralHosts.push(...result.collateralHosts);
          }
          servedHostIds.push(edge.id);
          if (generation > maxGeneration) maxGeneration = generation;
          await targetExecutor
            .manualTls({ action: "gc", baseGeneration: generation })
            .catch(() => undefined);
          if (updateEdgeState) {
            await upsertEdgeTlsPublishState(db, {
              hostId: edge.id,
              desiredGeneration: params.desiredGeneration,
              confirmedGeneration: params.desiredGeneration,
              lastError: null,
            });
          }
        } catch (err) {
          allConverged = false;
          failureError ??= err;
          const rawMessage =
            err instanceof Error ? err.message : "Failed to publish TLS certificates to edge node.";
          const safeMessage =
            sanitizePublicErrorMessage(rawMessage).slice(0, 500) || "TLS publish failed";
          failedEdges.push({ hostId: edge.id, lastError: safeMessage });
          if (updateEdgeState) {
            await upsertEdgeTlsPublishState(db, {
              hostId: edge.id,
              desiredGeneration: params.desiredGeneration,
              confirmedGeneration: Math.min(prevConfirmed, params.desiredGeneration),
              lastError: safeMessage,
            }).catch(() => undefined);
          }
        }
      }),
    );

    return {
      servedHostIds,
      allConverged,
      maxGeneration,
      evicted,
      collateralHosts,
      ...(failureOutcome !== undefined ? { failureOutcome } : {}),
      ...(failureError !== undefined ? { failureError } : {}),
      failedEdges,
    };
  }

  /** Fingerprint expectations for every host of `set` (capped at the wire limit). */
  public expectAll(set: TlsSet): TlsExpectation[] {
    return set.entries
      .flatMap((e) => e.assignedHosts.map((hostname) => ({ hostname, fingerprintSha256: set.fingerprints.get(e.versionId)! })))
      .slice(0, MANUAL_TLS_MAX_EXPECTATIONS);
  }

  /**
   * Brings the executor in line with the database when something changed (`desired > confirmed`, a domain or site that
   * held a certificate went away) or an apply left a version `applying` with no operation (a crash), and once at boot.
   * Never runs while a `site.tls.apply` is queued or running. After a served publish: `confirmed` catches up, versions
   * no domain uses become `inactive`, orphan `applying` versions become `failed`/`interrupted`, then a best-effort gc.
   */
  public converge(opts: { readonly boot?: boolean } = {}): Promise<TlsConvergeResult> {
    return this.runExclusive(() => this.#converge(opts.boot === true));
  }

  async #converge(boot: boolean): Promise<TlsConvergeResult> {
    const db = this.dbClient.db;
    if ((await this.#activeApplyCount(db)) > 0) return { status: "busy" };
    const [state] = await db.select().from(tlsPublishState);
    const desired = state?.desiredGeneration ?? 0;
    const orphans = await db
      .select({ id: tlsCertificateVersions.id })
      .from(tlsCertificateVersions)
      .where(eq(tlsCertificateVersions.status, "applying"))
      .limit(1);
    const dirty = desired > (state?.confirmedGeneration ?? 0) || orphans.length > 0;

    const [anyRemoteHost] = await db
      .select({ id: hosts.id })
      .from(hosts)
      .where(and(eq(hosts.transportMode, "remote-outbound"), eq(hosts.enrollmentStatus, "enrolled")))
      .limit(1);

    if (anyRemoteHost === undefined) {
      if (!dirty && !boot) return { status: "idle" };
      const localSet = await this.buildSet();
      const localResult = await this.#convergeExecutor(this.executor, localSet, dirty);
      if (!localResult.converged) {
        return { status: "unconverged", outcome: localResult.outcome };
      }
      await this.#settleConverged(desired);
      await this.executor.manualTls({ action: "gc", baseGeneration: localResult.generation }).catch(() => undefined);
      return { status: "converged" };
    }

    // Multi-node mode: converge eligible Edge nodes with the full TLS set so remote-worker certs
    // are never evicted from local Edge and worker-only nodes never receive TLS keys or start Traefik.
    // Also catch up newly promoted or enrolled Edge nodes missing a state row or lagging behind desired.
    const edgeNodes = (await listEdgeNodes(db)).filter(
      (edge) => edge.networkExposure !== "nat-outbound",
    );
    const existingStates = await listEdgeTlsPublishStates(db);
    const stateByHostId = new Map(existingStates.map((s) => [s.hostId, s]));
    const hasLaggingEdge = edgeNodes.some((edge) => {
      const edgeState = stateByHostId.get(edge.id);
      const effectiveDesired = Math.max(desired, edgeState?.desiredGeneration ?? 0);
      return (
        edgeState === undefined ||
        edgeState.lastError !== null ||
        edgeState.confirmedGeneration < effectiveDesired
      );
    });
    if (!dirty && !boot && !hasLaggingEdge) return { status: "idle" };
    if (edgeNodes.length === 0) {
      return { status: "unconverged" };
    }

    const fullSet = await this.buildSet();
    const fanOut = await this.#publishToEdgeNodes({
      edgeNodes,
      set: fullSet,
      desiredGeneration: desired,
      existingStates,
      expect: this.expectAll(fullSet),
      onlyIfDirty: true,
      dirty,
    });
    if (!fanOut.allConverged) {
      return fanOut.failureOutcome !== undefined
        ? { status: "unconverged", outcome: fanOut.failureOutcome }
        : { status: "unconverged" };
    }

    await this.#settleConverged(desired);
    return { status: "converged" };
  }

  async #convergeExecutor(
    executor: DockerExecutorPort,
    set: TlsSet,
    dirty: boolean,
  ): Promise<
    | { readonly converged: true; readonly generation: number }
    | { readonly converged: false; readonly outcome: TlsPublishResult["outcome"] }
  > {
    const inventory = await executor.manualTls({ action: "inventory" });
    const sameEntries =
      JSON.stringify(inventory.entries.map((e) => [e.versionId, [...e.assignedHosts].sort()]).sort()) ===
      JSON.stringify(set.entries.map((e) => [e.versionId, e.assignedHosts]).sort());
    let generation = inventory.generation;
    if (dirty || !sameEntries || inventory.missing.length > 0) {
      const result = await this.#publishSetOnExecutor(executor, set, { expect: this.expectAll(set) });
      if (result.outcome !== "served") {
        return { converged: false, outcome: result.outcome };
      }
      generation = result.generation;
    }
    return { converged: true, generation };
  }

  async #activeApplyCount(db: HostingPanelDatabase): Promise<number> {
    const [row] = await db
      .select({ count: sql<number>`count(*)::int` })
      .from(operations)
      .where(
        and(
          eq(operations.kind, "site.tls.apply"),
          sql`${operations.status} NOT IN (${sql.join(OPERATION_TERMINAL_STATUSES.map((s) => sql`${s}`), sql`, `)})`,
        ),
      );
    return row?.count ?? 0;
  }

  async #settleConverged(desired: number): Promise<void> {
    await this.dbClient.db.transaction(async (tx) => {
      const t = tx as unknown as HostingPanelDatabase;
      // Enqueueing an apply takes this lock too: the re-check below cannot miss one that just committed.
      await lockTlsPublishState(tx);
      await tx
        .update(tlsPublishState)
        .set({ confirmedGeneration: sql`greatest(${tlsPublishState.confirmedGeneration}, ${desired})`, updatedAt: new Date() })
        .where(eq(tlsPublishState.id, "default"));
      await this.inactivateUnused(t);
      if ((await this.#activeApplyCount(t)) > 0) return;
      await tx
        .update(tlsCertificateVersions)
        .set({ status: "failed", lastErrorCode: "interrupted" })
        .where(eq(tlsCertificateVersions.status, "applying"));
    });
  }

  /** Published manual versions no domain uses any more: `inactive`, and no longer the certificate's active version. */
  public async inactivateUnused(tx: HostingPanelDatabase): Promise<string[]> {
    const unused = await tx
      .select({ id: tlsCertificateVersions.id })
      .from(tlsCertificateVersions)
      .innerJoin(tlsCertificates, eq(tlsCertificateVersions.certificateId, tlsCertificates.id))
      .where(
        and(
          eq(tlsCertificates.source, "manual"),
          eq(tlsCertificateVersions.status, "active"),
          sql`${tlsCertificateVersions.id} NOT IN (SELECT ${domains.manualCertificateVersionId} FROM ${domains} WHERE ${isNotNull(domains.manualCertificateVersionId)})`,
        ),
      );
    const ids = unused.map((v) => v.id);
    if (ids.length === 0) return ids;
    await tx.update(tlsCertificateVersions).set({ status: "inactive" }).where(inArray(tlsCertificateVersions.id, ids));
    await tx
      .update(tlsCertificates)
      .set({ activeVersionId: null, updatedAt: new Date() })
      .where(inArray(tlsCertificates.activeVersionId, ids));
    return ids;
  }

  /** One tick: converge, and once an hour the expiry audit. Each part fails alone. */
  public async tick(now: Date = new Date()): Promise<void> {
    await this.converge().catch(() => undefined);
    if (now.getTime() - this.#lastExpiryAuditAt >= EXPIRY_AUDIT_EVERY_MS) {
      this.#lastExpiryAuditAt = now.getTime();
      await recordExpiryAudits(this.dbClient.db, now).catch(() => undefined);
    }
  }

  /** Runs once at start (boot converge: the executor may have been restored) and then every `intervalMs`. */
  public startBackgroundLoop(intervalMs: number | null): void {
    if (this.#stopped || this.#timer || !intervalMs || intervalMs <= 0) return;
    const ttlMs = loopLeaseTtlMs(intervalMs);
    const run = (boot: boolean): void => {
      if (this.#stopped) return;
      if (boot) this.#bootPending = true;
      this.#serial = this.#serial.then(() =>
        this.#stopped
          ? undefined
          : runWithLeaderIfEnabled(this.leader, "loop:tls-publish", ttlMs, async () => {
              if (this.#stopped) return;
              if (this.#bootPending) {
                this.#bootPending = await this.converge({ boot: true }).then(
                  (r) => r.status === "busy" || r.status === "unconverged",
                  () => true,
                );
              }
              await this.tick();
            }).catch(() => undefined),
      );
    };
    run(true);
    this.#timer = setInterval(() => run(false), intervalMs);
    this.#timer.unref();
  }

  public async stop(): Promise<void> {
    this.#stopped = true;
    if (this.#timer !== null) {
      clearInterval(this.#timer);
      this.#timer = null;
    }
    await this.#serial.catch(() => undefined);
  }
}

type ManualInventory = ManualTlsResult<"inventory">;
