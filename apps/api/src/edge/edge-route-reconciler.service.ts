import { createHash } from "node:crypto";
import { Inject, Injectable, Optional, type OnModuleDestroy } from "@nestjs/common";
import {
  EdgeRouteUpsertIpcRequestSchema,
  isPrivateWireguardIpv4,
  normalizeSiteDomain,
  type EdgeRouteUpstreamWire,
  type EdgeRouteUpsertIpcRequest,
} from "@hosting-panel/contracts";
import {
  appStacks,
  asc,
  clusters,
  eq,
  findClusterById,
  hostAllocations,
  hosts,
  listClusterEdgeWorkloads,
  sites,
  type ClusterEdgeHostRecord,
  type ClusterEdgeWorkloads,
  type DatabaseClient,
} from "@hosting-panel/database";
import { sanitizePublicErrorMessage } from "../common/control-plane.error.js";
import { NodeRouterService } from "../nodes/node-router.service.js";
import {
  ControlPlaneLeaderService,
  loopLeaseTtlMs,
  runWithLeaderIfEnabled,
} from "../runtime/control-plane-leader.service.js";
import { DATABASE_CLIENT_TOKEN } from "../tokens.js";

export const EDGE_ROUTE_RECONCILER_OPTIONS_TOKEN = Symbol.for(
  "hosting-panel.api.edgeRouteReconcilerOptions",
);

export const DEFAULT_EDGE_ROUTE_RECONCILE_INTERVAL_MS = 30_000;
const DEFAULT_API_PORT = 4000;
const MAX_SAFE_ERROR_LENGTH = 512;
const ACME_CONTROL_PLANE_URL_PATTERN = /^(https?):\/\/([^/:?#]+):([1-9]\d{0,4})$/;
const PORT_ENV_PATTERN = /^[1-9]\d{0,4}$/;
const UNSAFE_ROUTE_KEY_CHARS_PATTERN = /[^a-z0-9_-]/g;

export interface EdgeRouteReconcilerLogger {
  warn(msg: string): void;
  error(msg: string): void;
}

export interface EdgeRouteReconcilerOptions {
  readonly acmeControlPlaneUrl?: string | null;
  readonly internalBindHost?: string | null;
  readonly wireguardBindHost?: string | null;
  readonly apiPort?: number;
  readonly acmePort?: number;
  readonly reconcileIntervalMs?: number;
  readonly logger?: EdgeRouteReconcilerLogger;
}

export interface ResolveAcmeControlPlaneUrlOptions {
  readonly acmeControlPlaneUrl?: string | null;
  readonly internalBindHost?: string | null;
  readonly wireguardBindHost?: string | null;
  readonly apiPort: number;
  readonly acmePort: number;
}

export interface DesiredEdgeRoute {
  readonly routeKey: string;
  readonly hostnames: readonly string[];
  readonly upstreams: readonly EdgeRouteUpstreamWire[];
  readonly forceHttps: boolean;
}

export type EdgeHostReconcileStatus =
  | "noop"
  | "applied"
  | "skipped_offline"
  | "skipped_unsupported"
  | "failed";

export interface EdgeHostReconcileOutcome {
  readonly hostId: string;
  readonly status: EdgeHostReconcileStatus;
  readonly applied: number;
  readonly removed: number;
  readonly message: string | null;
}

export interface ClusterEdgeReconcileSummary {
  readonly clusterId: string;
  readonly edgeCount: number;
  readonly desiredRouteCount: number;
  readonly applied: number;
  readonly removed: number;
  readonly skipped: number;
  readonly failed: number;
  readonly results: readonly EdgeHostReconcileOutcome[];
}

function isValidPort(port: number | undefined): port is number {
  return typeof port === "number" && Number.isInteger(port) && port >= 1 && port <= 65535;
}

function parseEnvPort(raw: string | undefined, fallback: number): number {
  const trimmed = raw?.trim();
  if (!trimmed || !PORT_ENV_PATTERN.test(trimmed)) {
    return fallback;
  }
  const parsed = Number.parseInt(trimmed, 10);
  return isValidPort(parsed) ? parsed : fallback;
}

function normalizePrivateAcmeControlPlaneUrl(rawUrl: string | null | undefined): string | null {
  const trimmed = rawUrl?.trim();
  if (!trimmed) {
    return null;
  }
  const match = ACME_CONTROL_PLANE_URL_PATTERN.exec(trimmed);
  if (!match) {
    return null;
  }
  const scheme = match[1]!;
  const host = match[2]!;
  const port = Number.parseInt(match[3]!, 10);
  if (!isPrivateWireguardIpv4(host) || !isValidPort(port)) {
    return null;
  }
  return `${scheme}://${host}:${String(port)}`;
}

function buildPrivateHttpUrl(rawHost: string | null | undefined, port: number): string | null {
  const trimmed = rawHost?.trim();
  if (!trimmed || !isPrivateWireguardIpv4(trimmed) || !isValidPort(port)) {
    return null;
  }
  return `http://${trimmed}:${String(port)}`;
}

function shortSha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex").slice(0, 8);
}

/**
 * Builds a deterministic Traefik edge route key for a site matching `EDGE_ROUTE_KEY_PATTERN`.
 * Appends an 8-char SHA-256 suffix whenever sanitization alters `siteId` or exceeds 55 chars
 * so distinct site IDs cannot collide after normalization or truncation.
 */
export function buildSiteEdgeRouteKey(siteId: string): string {
  const sanitized = siteId.toLowerCase().replace(UNSAFE_ROUTE_KEY_CHARS_PATTERN, "_");
  if (sanitized.length > 0 && sanitized === siteId && sanitized.length <= 55) {
    return `site_${sanitized}`;
  }
  const hash = shortSha256Hex(siteId);
  const trimmed = sanitized.replace(/^_+|_+$/g, "").slice(0, 50);
  return trimmed.length > 0 ? `site_${trimmed}_${hash}` : `site_${hash}`;
}

/**
 * Builds a deterministic Traefik edge route key for an app stack component port matching
 * `EDGE_ROUTE_KEY_PATTERN` (`<= 64` chars).
 */
export function buildAppStackEdgeRouteKey(
  stackId: string,
  componentKey: string,
  internalPort: number,
): string {
  const hash = shortSha256Hex(`${stackId}\0${componentKey}\0${String(internalPort)}`);
  const cleanStack = stackId
    .toLowerCase()
    .replace(UNSAFE_ROUTE_KEY_CHARS_PATTERN, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 51);
  return cleanStack.length > 0 ? `app_${cleanStack}_${hash}` : `app_${hash}`;
}

/**
 * Resolves the Control Plane ACME HTTP-01 upstream URL reachable from a given Edge node.
 * Only accepts canonical RFC 1918 or RFC 6598 CGNAT IPv4 `http(s)://<ip>:<port>` endpoints.
 */
export function resolveAcmeControlPlaneUpstreamUrlForEdge(
  edgeHost: { readonly transportMode: string },
  _clusterCidr: string,
  opts: ResolveAcmeControlPlaneUrlOptions,
): string | null {
  if (edgeHost.transportMode === "local-uds") {
    return (
      buildPrivateHttpUrl(opts.internalBindHost, opts.apiPort) ??
      normalizePrivateAcmeControlPlaneUrl(opts.acmeControlPlaneUrl) ??
      buildPrivateHttpUrl(opts.wireguardBindHost, opts.acmePort) ??
      null
    );
  }
  if (edgeHost.transportMode === "remote-outbound") {
    // Only advertise an ACME upstream when explicitly configured so remote Edges never proxy to an unbound listener.
    return (
      normalizePrivateAcmeControlPlaneUrl(opts.acmeControlPlaneUrl) ??
      buildPrivateHttpUrl(opts.wireguardBindHost, opts.acmePort) ??
      null
    );
  }
  return null;
}

function isEligibleEdgeHost(host: ClusterEdgeHostRecord): boolean {
  return (
    host.enrollmentStatus === "enrolled" &&
    host.nodeRoles.includes("edge") &&
    host.networkExposure !== "nat-outbound"
  );
}

function compareUpstreams(a: EdgeRouteUpstreamWire, b: EdgeRouteUpstreamWire): number {
  return (
    a.hostId.localeCompare(b.hostId) ||
    a.wireguardIp.localeCompare(b.wireguardIp) ||
    a.port - b.port
  );
}

function mergeNormalizedHostnames(target: Set<string>, rawHostnames: readonly string[]): void {
  for (const raw of rawHostnames) {
    const normalized = normalizeSiteDomain(raw);
    if (normalized !== null) {
      target.add(normalized);
    }
  }
}

function buildDesiredClusterEdgeRoutes(
  workloads: ClusterEdgeWorkloads,
  isTunnelConnected: (hostId: string) => boolean,
): DesiredEdgeRoute[] {
  const eligibleUpstreamsByHostId = new Map<string, string>();
  for (const host of workloads.hosts) {
    if (
      host.enrollmentStatus === "enrolled" &&
      // Keep draining workers eligible until each site enters maintenance during its own site.move.
      (host.status === "ready" || host.status === "draining") &&
      host.wireguardIp !== null &&
      isPrivateWireguardIpv4(host.wireguardIp) &&
      (host.transportMode === "local-uds" || isTunnelConnected(host.id))
    ) {
      eligibleUpstreamsByHostId.set(host.id, host.wireguardIp);
    }
  }

  interface MutableDesiredRoute {
    readonly routeKey: string;
    readonly hostnames: Set<string>;
    readonly upstreams: Map<string, EdgeRouteUpstreamWire>;
    forceHttps: boolean;
  }

  const routes = new Map<string, MutableDesiredRoute>();

  for (const site of workloads.sites) {
    // Never publish deploying/stopped/maintenance sites so setup endpoints are never exposed on Edges.
    if (
      (site.status !== "ready" && site.status !== "degraded") ||
      site.serviceDesiredStatus === "stopped"
    ) {
      continue;
    }
    const activeDomains = site.domains.filter((domain) => domain.status === "active");
    const hostnames = activeDomains.map((domain) => domain.hostname);
    if (hostnames.length === 0) {
      continue;
    }
    if (site.upstreamPorts.length === 0) {
      continue;
    }
    const matchingPorts =
      site.haTier === "active-active" || eligibleUpstreamsByHostId.has(site.hostId)
        ? site.upstreamPorts.filter((portRow) => eligibleUpstreamsByHostId.has(portRow.hostId))
        : [];
    if (matchingPorts.length === 0) {
      continue;
    }

    const routeKey = buildSiteEdgeRouteKey(site.siteId);
    let entry = routes.get(routeKey);
    if (!entry) {
      entry = {
        routeKey,
        hostnames: new Set<string>(),
        upstreams: new Map<string, EdgeRouteUpstreamWire>(),
        forceHttps: true,
      };
      routes.set(routeKey, entry);
    }

    mergeNormalizedHostnames(entry.hostnames, hostnames);
    for (const portRow of matchingPorts) {
      const portHostIp = eligibleUpstreamsByHostId.get(portRow.hostId)!;
      const endpointKey = `${portHostIp}:${String(portRow.publishedPort)}`;
      if (!entry.upstreams.has(endpointKey)) {
        entry.upstreams.set(endpointKey, {
          hostId: portRow.hostId,
          wireguardIp: portHostIp,
          port: portRow.publishedPort,
        });
      }
    }

    // Only redirect HTTP->HTTPS once every routed hostname is covered by a certificate;
    // a single certified primary must not force a 301 onto an uncertified alias.
    const allCertified =
      activeDomains.length > 0 &&
      activeDomains.every(
        (domain) => domain.certMode === "manual" || domain.certStatus === "active",
      );
    entry.forceHttps = entry.forceHttps && allCertified;
  }

  for (const stack of workloads.appStacks) {
    if (stack.status !== "running" && stack.status !== "degraded") {
      continue;
    }
    const activeDomains = stack.appStackDomains.filter(
      (domain) => domain.removalRequestedAt === null,
    );
    if (activeDomains.length === 0 || stack.upstreamPorts.length === 0) {
      continue;
    }

    const groupedDomains = new Map<string, typeof activeDomains>();
    for (const domain of activeDomains) {
      const groupKey = `${domain.componentKey}\0${String(domain.internalPort)}`;
      const list = groupedDomains.get(groupKey);
      if (list) {
        list.push(domain);
      } else {
        groupedDomains.set(groupKey, [domain]);
      }
    }

    for (const groupDomains of groupedDomains.values()) {
      const sample = groupDomains[0]!;
      const matchingPorts = stack.upstreamPorts.filter(
        (portRow) =>
          portRow.componentKey === sample.componentKey &&
          portRow.internalPort === sample.internalPort &&
          eligibleUpstreamsByHostId.has(portRow.hostId),
      );
      if (matchingPorts.length === 0) {
        continue;
      }

      const routeKey = buildAppStackEdgeRouteKey(
        stack.stackId,
        sample.componentKey,
        sample.internalPort,
      );
      let entry = routes.get(routeKey);
      if (!entry) {
        entry = {
          routeKey,
          hostnames: new Set<string>(),
          upstreams: new Map<string, EdgeRouteUpstreamWire>(),
          forceHttps: true,
        };
        routes.set(routeKey, entry);
      }

      mergeNormalizedHostnames(
        entry.hostnames,
        groupDomains.map((domain) => domain.hostname),
      );
      for (const portRow of matchingPorts) {
        const portHostIp = eligibleUpstreamsByHostId.get(portRow.hostId)!;
        const endpointKey = `${portHostIp}:${String(portRow.publishedPort)}`;
        if (!entry.upstreams.has(endpointKey)) {
          entry.upstreams.set(endpointKey, {
            hostId: portRow.hostId,
            wireguardIp: portHostIp,
            port: portRow.publishedPort,
          });
        }
      }
      const groupAllCertified =
        groupDomains.length > 0 && groupDomains.every((domain) => domain.certStatus === "active");
      entry.forceHttps = entry.forceHttps && groupAllCertified;
    }
  }

  const compiled: DesiredEdgeRoute[] = [];
  for (const entry of routes.values()) {
    if (entry.hostnames.size === 0 || entry.upstreams.size === 0) {
      continue;
    }
    compiled.push({
      routeKey: entry.routeKey,
      hostnames: [...entry.hostnames].sort(),
      upstreams: [...entry.upstreams.values()].sort(compareUpstreams),
      forceHttps: entry.forceHttps,
    });
  }
  compiled.sort((a, b) => a.routeKey.localeCompare(b.routeKey));
  return compiled;
}

function filterRoutesForEdgeHost(
  edge: ClusterEdgeHostRecord,
  allDesiredRoutes: readonly DesiredEdgeRoute[],
): readonly DesiredEdgeRoute[] {
  if (edge.transportMode !== "local-uds") {
    return allDesiredRoutes;
  }
  // Local Control Plane Traefik already manages single-host local workloads via site_*.yml / app_*.yml;
  // emitting edge_*.yml for a local-only single upstream would duplicate router rules and cause conflicts.
  return allDesiredRoutes.filter(
    (route) => !(route.upstreams.length === 1 && route.upstreams[0]!.hostId === edge.id),
  );
}

function buildEmptyClusterSummary(clusterId: string): ClusterEdgeReconcileSummary {
  return {
    clusterId,
    edgeCount: 0,
    desiredRouteCount: 0,
    applied: 0,
    removed: 0,
    skipped: 0,
    failed: 0,
    results: [],
  };
}

function readErrorCode(err: unknown): unknown {
  return err !== null && typeof err === "object" && "code" in err
    ? (err as { readonly code?: unknown }).code
    : undefined;
}

function sanitizeEdgeErrorMessage(err: unknown): string {
  const raw = err instanceof Error ? err.message : "Edge route reconciliation failed.";
  return sanitizePublicErrorMessage(raw).slice(0, MAX_SAFE_ERROR_LENGTH) || "Edge route reconciliation failed.";
}

/**
 * Compiles desired WireGuard-backed Traefik edge routes per cluster and pushes them
 * across enrolled Edge nodes without touching single-node local installs.
 */
@Injectable()
export class EdgeRouteReconcilerService implements OnModuleDestroy {
  readonly #resolveOptions: ResolveAcmeControlPlaneUrlOptions;
  readonly #reconcileIntervalMs: number;
  readonly #logger: EdgeRouteReconcilerLogger | undefined;
  readonly #clusterLocks = new Map<string, Promise<unknown>>();
  #timer: NodeJS.Timeout | null = null;
  #stopped = false;
  #activeTick: Promise<unknown> | null = null;

  public constructor(
    @Inject(DATABASE_CLIENT_TOKEN) private readonly dbClient: DatabaseClient,
    @Inject(NodeRouterService) private readonly nodeRouter: NodeRouterService,
    @Optional() @Inject(ControlPlaneLeaderService) private readonly leader?: ControlPlaneLeaderService,
    @Optional() @Inject(EDGE_ROUTE_RECONCILER_OPTIONS_TOKEN) options?: EdgeRouteReconcilerOptions,
  ) {
    const envApiPort = parseEnvPort(
      process.env["PORT"]?.trim() || process.env["API_PORT"]?.trim(),
      DEFAULT_API_PORT,
    );
    const apiPort = isValidPort(options?.apiPort) ? options.apiPort : envApiPort;
    const acmePort = isValidPort(options?.acmePort)
      ? options.acmePort
      : parseEnvPort(process.env["HP_ACME_HTTP01_PORT"], apiPort);

    this.#resolveOptions = {
      acmeControlPlaneUrl:
        options?.acmeControlPlaneUrl !== undefined
          ? options.acmeControlPlaneUrl
          : process.env["HP_ACME_CONTROL_PLANE_URL"]?.trim() || null,
      internalBindHost:
        options?.internalBindHost !== undefined
          ? options.internalBindHost
          : process.env["HP_API_INTERNAL_BIND_ADDRESS"]?.trim() || null,
      wireguardBindHost:
        options?.wireguardBindHost !== undefined
          ? options.wireguardBindHost
          : process.env["HP_API_WIREGUARD_BIND_ADDRESS"]?.trim() || null,
      apiPort,
      acmePort,
    };
    this.#reconcileIntervalMs =
      options?.reconcileIntervalMs !== undefined
        ? options.reconcileIntervalMs
        : DEFAULT_EDGE_ROUTE_RECONCILE_INTERVAL_MS;
    this.#logger = options?.logger;
  }

  public startBackgroundLoop(intervalMs?: number): void {
    const effectiveIntervalMs = intervalMs ?? this.#reconcileIntervalMs;
    if (this.#timer !== null || !Number.isFinite(effectiveIntervalMs) || effectiveIntervalMs <= 0) {
      return;
    }
    this.#stopped = false;
    const ttlMs = loopLeaseTtlMs(effectiveIntervalMs);
    this.#timer = setInterval(() => {
      if (this.#stopped || this.#activeTick !== null) {
        return;
      }
      const run = runWithLeaderIfEnabled(
        this.leader,
        "loop:edge-route-reconciler",
        ttlMs,
        () => (this.#stopped ? undefined : this.reconcileAllClusters()),
      )
        .catch((err: unknown) => {
          this.#logger?.warn(
            `edge-route-reconciler loop failed: ${sanitizeEdgeErrorMessage(err)}`,
          );
        })
        .finally(() => {
          if (this.#activeTick === run) {
            this.#activeTick = null;
          }
        });
      this.#activeTick = run;
    }, effectiveIntervalMs);
    this.#timer.unref();
  }

  public stopBackgroundLoop(): void {
    this.#stopped = true;
    if (this.#timer !== null) {
      clearInterval(this.#timer);
      this.#timer = null;
    }
  }

  public async stop(): Promise<void> {
    this.stopBackgroundLoop();
    // Wait for any active background tick first so it cannot enqueue new cluster locks after drain starts.
    if (this.#activeTick !== null) {
      await this.#activeTick.catch(() => undefined);
    }
    while (this.#clusterLocks.size > 0) {
      await Promise.allSettled([...this.#clusterLocks.values()]);
    }
  }

  public onModuleDestroy(): Promise<void> {
    return this.stop();
  }

  public reconcileCluster(clusterId: string): Promise<ClusterEdgeReconcileSummary> {
    return this.#runSerializedForCluster(clusterId, async () => {
      const cluster = await findClusterById(this.dbClient.db, clusterId);
      if (!cluster) {
        return buildEmptyClusterSummary(clusterId);
      }

      const workloads = await listClusterEdgeWorkloads(this.dbClient.db, clusterId);
      const edgeHosts = workloads.hosts.filter(isEligibleEdgeHost);
      if (edgeHosts.length === 0) {
        return buildEmptyClusterSummary(clusterId);
      }

      const allDesiredRoutes = buildDesiredClusterEdgeRoutes(workloads, (hostId) =>
        this.nodeRouter.isTunnelConnected(hostId, "docker-executor"),
      );

      const settled = await Promise.allSettled(
        edgeHosts.map((edge) =>
          this.#reconcileEdgeHost(edge, cluster.wireguardCidr, allDesiredRoutes),
        ),
      );

      const results: EdgeHostReconcileOutcome[] = settled.map((entry, idx) => {
        const edge = edgeHosts[idx]!;
        if (entry.status === "fulfilled") {
          return entry.value;
        }
        const safeMessage = sanitizeEdgeErrorMessage(entry.reason);
        this.#logger?.error(
          `edge-route-reconciler failed for host '${edge.id}': ${safeMessage}`,
        );
        return {
          hostId: edge.id,
          status: "failed",
          applied: 0,
          removed: 0,
          message: safeMessage,
        };
      });

      let applied = 0;
      let removed = 0;
      let skipped = 0;
      let failed = 0;
      for (const outcome of results) {
        applied += outcome.applied;
        removed += outcome.removed;
        if (outcome.status === "skipped_offline" || outcome.status === "skipped_unsupported") {
          skipped += 1;
        } else if (outcome.status === "failed") {
          failed += 1;
        }
      }

      return {
        clusterId,
        edgeCount: edgeHosts.length,
        desiredRouteCount: allDesiredRoutes.length,
        applied,
        removed,
        skipped,
        failed,
        results,
      };
    });
  }

  public async reconcileAllClusters(): Promise<readonly ClusterEdgeReconcileSummary[]> {
    if (this.#stopped) {
      return [];
    }
    const clusterRows = await this.dbClient.db
      .select({ id: clusters.id })
      .from(clusters)
      .orderBy(asc(clusters.id));
    const summaries: ClusterEdgeReconcileSummary[] = [];
    for (const row of clusterRows) {
      if (this.#stopped) {
        break;
      }
      summaries.push(await this.reconcileCluster(row.id));
    }
    return summaries;
  }

  public async reconcileSite(siteId: string): Promise<ClusterEdgeReconcileSummary | null> {
    const [row] = await this.dbClient.db
      .select({ clusterId: hosts.clusterId })
      .from(sites)
      .innerJoin(hostAllocations, eq(sites.hostAllocationId, hostAllocations.id))
      .innerJoin(hosts, eq(hostAllocations.hostId, hosts.id))
      .where(eq(sites.id, siteId))
      .limit(1);

    if (row?.clusterId) {
      return this.reconcileCluster(row.clusterId);
    }
    const summaries = await this.reconcileAllClusters();
    return summaries[0] ?? null;
  }

  public async reconcileAppStack(stackId: string): Promise<ClusterEdgeReconcileSummary | null> {
    const [row] = await this.dbClient.db
      .select({ clusterId: hosts.clusterId })
      .from(appStacks)
      .innerJoin(hostAllocations, eq(appStacks.hostAllocationId, hostAllocations.id))
      .innerJoin(hosts, eq(hostAllocations.hostId, hosts.id))
      .where(eq(appStacks.id, stackId))
      .limit(1);

    if (row?.clusterId) {
      return this.reconcileCluster(row.clusterId);
    }
    const summaries = await this.reconcileAllClusters();
    return summaries[0] ?? null;
  }

  public async reconcileHost(hostId: string): Promise<ClusterEdgeReconcileSummary | null> {
    const [row] = await this.dbClient.db
      .select({ clusterId: hosts.clusterId })
      .from(hosts)
      .where(eq(hosts.id, hostId))
      .limit(1);

    if (!row?.clusterId) {
      return null;
    }
    return this.reconcileCluster(row.clusterId);
  }

  /**
   * Removes every persisted `edge_*.yml` route on a host that lost the `edge` role
   * or switched to `nat-outbound`. Leaves local `site_*.yml` / `app_*.yml` untouched.
   */
  public async pruneHostEdgeRoutes(hostId: string): Promise<EdgeHostReconcileOutcome> {
    try {
      const executor = await this.nodeRouter.getExecutorForHost(hostId);
      if (!executor.isRuntimeAvailable) {
        return {
          hostId,
          status: "skipped_offline",
          applied: 0,
          removed: 0,
          message: "Edge node docker-executor is offline.",
        };
      }
      if (
        typeof executor.listEdgeRoutes !== "function" ||
        typeof executor.removeEdgeRoute !== "function"
      ) {
        return {
          hostId,
          status: "skipped_unsupported",
          applied: 0,
          removed: 0,
          message: "Edge node docker-executor does not support edge routes.",
        };
      }

      const { routeKeys } = await executor.listEdgeRoutes();
      let removed = 0;
      for (const staleKey of routeKeys) {
        const result = await executor.removeEdgeRoute(staleKey);
        if (result.removed) {
          removed += 1;
        }
      }
      return {
        hostId,
        status: removed > 0 ? "applied" : "noop",
        applied: 0,
        removed,
        message: null,
      };
    } catch (err) {
      return this.#mapEdgeHostError(hostId, err);
    }
  }

  async #reconcileEdgeHost(
    edge: ClusterEdgeHostRecord,
    clusterCidr: string,
    allDesiredRoutes: readonly DesiredEdgeRoute[],
  ): Promise<EdgeHostReconcileOutcome> {
    try {
      const executor = await this.nodeRouter.getExecutorForHost(edge.id);
      if (!executor.isRuntimeAvailable) {
        return {
          hostId: edge.id,
          status: "skipped_offline",
          applied: 0,
          removed: 0,
          message: "Edge node docker-executor is offline.",
        };
      }
      if (
        typeof executor.applyEdgeRoute !== "function" ||
        typeof executor.removeEdgeRoute !== "function" ||
        typeof executor.listEdgeRoutes !== "function"
      ) {
        return {
          hostId: edge.id,
          status: "skipped_unsupported",
          applied: 0,
          removed: 0,
          message: "Edge node docker-executor does not support edge routes.",
        };
      }

      const desiredForEdge = filterRoutesForEdgeHost(edge, allDesiredRoutes);

      if (desiredForEdge.length === 0) {
        const { routeKeys } = await executor.listEdgeRoutes();
        if (routeKeys.length === 0) {
          // Pure no-op on single-node installs and idle edges: avoids calling ensureIngressProxy or writing files.
          return {
            hostId: edge.id,
            status: "noop",
            applied: 0,
            removed: 0,
            message: null,
          };
        }
        let removed = 0;
        for (const staleKey of routeKeys) {
          const result = await executor.removeEdgeRoute(staleKey);
          if (result.removed) {
            removed += 1;
          }
        }
        return {
          hostId: edge.id,
          status: removed > 0 ? "applied" : "noop",
          applied: 0,
          removed,
          message: null,
        };
      }

      const acmeControlPlaneUpstreamUrl = resolveAcmeControlPlaneUpstreamUrlForEdge(
        edge,
        clusterCidr,
        this.#resolveOptions,
      );
      const desiredKeys = new Set<string>();
      let applied = 0;

      for (const route of desiredForEdge) {
        desiredKeys.add(route.routeKey);
        const request: EdgeRouteUpsertIpcRequest = EdgeRouteUpsertIpcRequestSchema.parse({
          routeKey: route.routeKey,
          hostnames: [...route.hostnames],
          upstreams: route.upstreams.map((upstream) => ({ ...upstream })),
          forceHttps: route.forceHttps,
          ...(acmeControlPlaneUpstreamUrl !== null ? { acmeControlPlaneUpstreamUrl } : {}),
        });
        const result = await executor.applyEdgeRoute(request);
        if (result.changed) {
          applied += 1;
        }
      }

      // Prune stale routes only after all desired upserts succeed so partial errors never drop healthy routes.
      const { routeKeys } = await executor.listEdgeRoutes();
      let removed = 0;
      for (const existingKey of routeKeys) {
        if (!desiredKeys.has(existingKey)) {
          const result = await executor.removeEdgeRoute(existingKey);
          if (result.removed) {
            removed += 1;
          }
        }
      }

      return {
        hostId: edge.id,
        status: applied > 0 || removed > 0 ? "applied" : "noop",
        applied,
        removed,
        message: null,
      };
    } catch (err) {
      return this.#mapEdgeHostError(edge.id, err);
    }
  }

  #mapEdgeHostError(hostId: string, err: unknown): EdgeHostReconcileOutcome {
    const code = readErrorCode(err);
    const safeMessage = sanitizeEdgeErrorMessage(err);
    if (code === "NODE_TUNNEL_OFFLINE") {
      this.#logger?.warn(
        `edge-route-reconciler skipped offline host '${hostId}': ${safeMessage}`,
      );
      return {
        hostId,
        status: "skipped_offline",
        applied: 0,
        removed: 0,
        message: safeMessage,
      };
    }
    if (code === "NOT_SUPPORTED") {
      this.#logger?.warn(
        `edge-route-reconciler skipped unsupported host '${hostId}': ${safeMessage}`,
      );
      return {
        hostId,
        status: "skipped_unsupported",
        applied: 0,
        removed: 0,
        message: safeMessage,
      };
    }
    this.#logger?.error(
      `edge-route-reconciler failed for host '${hostId}': ${safeMessage}`,
    );
    return {
      hostId,
      status: "failed",
      applied: 0,
      removed: 0,
      message: safeMessage,
    };
  }

  async #runSerializedForCluster<T>(clusterId: string, work: () => Promise<T>): Promise<T> {
    const previous = this.#clusterLocks.get(clusterId) ?? Promise.resolve();
    const run = previous.then(work, work);
    const tail = run.then(
      () => undefined,
      () => undefined,
    );
    this.#clusterLocks.set(clusterId, tail);
    try {
      return await run;
    } finally {
      if (this.#clusterLocks.get(clusterId) === tail) {
        this.#clusterLocks.delete(clusterId);
      }
    }
  }
}
