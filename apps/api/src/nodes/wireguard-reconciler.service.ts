import { isIPv4 } from "node:net";
import { Inject, Injectable } from "@nestjs/common";
import {
  WireguardPublicKeySchema,
  WireguardReconcileIpcRequestSchema,
  isPrivateWireguardIpv4,
  isPublicRoutableIpv4,
  isPublicRoutableIpv6,
  isPublicRoutableWireguardEndpoint,
  isValidWireguardIpv4Cidr,
  parseWireguardEndpoint,
  type WireguardPeerSpecWire,
  type WireguardReconcileIpcRequest,
} from "@hosting-panel/contracts";
import {
  DEFAULT_CLUSTER_WIREGUARD_LISTEN_PORT,
  and,
  asc,
  clusters,
  eq,
  findClusterById,
  hosts,
  isNotNull,
  isNull,
  listClusterWireguardPeers,
  type ClusterWireguardPeerRecord,
  type DatabaseClient,
  type DatabaseExecutor,
} from "@hosting-panel/database";
import { ControlPlaneError, sanitizePublicErrorMessage } from "../common/control-plane.error.js";
import { DATABASE_CLIENT_TOKEN } from "../tokens.js";
import { NodeRouterService } from "./node-router.service.js";
import { NodeTunnelHubService } from "./node-tunnel-hub.service.js";

export const DEFAULT_WIREGUARD_INTERFACE_NAME = "hp-wg0" as const;
export const DEFAULT_WIREGUARD_PERSISTENT_KEEPALIVE_SECONDS = 25;

export interface WireguardClusterConfig {
  readonly wireguardCidr: string;
  readonly wireguardListenPort: number;
  readonly wireguardMtu: number;
}

export interface BuildNodeWireguardReconcileRequestInput {
  readonly cluster: WireguardClusterConfig;
  readonly target: ClusterWireguardPeerRecord;
  readonly peers: readonly ClusterWireguardPeerRecord[];
  readonly targetAddressIp?: string | null;
  readonly controlPlaneWireguardPublicKey?: string | null;
  readonly controlPlaneWireguardEndpoint?: string | null;
  readonly peerListenPorts?: ReadonlyMap<string, number>;
  readonly edgeUpstreamAllowedIps?: readonly string[];
}

export interface EdgeWireguardHostCandidate {
  readonly enrollmentStatus: string;
  readonly nodeRoles: readonly string[];
  readonly networkExposure: string;
  readonly transportMode: string;
  readonly wireguardIp: string | null;
}

/**
 * Returns sorted unique private RFC1918/CGNAT WireGuard IPv4 addresses for enrolled,
 * publicly reachable edge hosts in a cluster so workers can allowlist them in `edge_wg_v4`.
 */
export function collectClusterEdgeWireguardIps(
  clusterHosts: readonly EdgeWireguardHostCandidate[],
  clusterCidr: string,
): string[] {
  const allowed = new Set<string>();
  const derivedCpIp = deriveControlPlaneWireguardIp(clusterCidr);

  for (const host of clusterHosts) {
    if (host.enrollmentStatus !== "enrolled") {
      continue;
    }
    if (!host.nodeRoles.includes("edge")) {
      continue;
    }
    // nat-outbound edges cannot act as public ingress edge nodes forwarding upstream traffic.
    if (host.networkExposure === "nat-outbound") {
      continue;
    }

    const trimmedWgIp = host.wireguardIp?.trim() ?? "";
    if (trimmedWgIp.length > 0 && isPrivateWireguardIpv4(trimmedWgIp)) {
      allowed.add(trimmedWgIp);
      continue;
    }
    if (
      host.transportMode === "local-uds" &&
      host.wireguardIp === null &&
      derivedCpIp !== null &&
      isPrivateWireguardIpv4(derivedCpIp)
    ) {
      allowed.add(derivedCpIp);
    }
  }

  return [...allowed].sort();
}

export interface WireguardReconcileHostOutcome {
  readonly hostId: string;
  readonly status: "applied" | "skipped_no_wg" | "skipped_offline" | "failed";
  readonly message: string | null;
}

export interface ClusterWireguardReconcileSummary {
  readonly clusterId: string;
  readonly attempted: number;
  readonly applied: number;
  readonly skipped: number;
  readonly failed: number;
  readonly results: readonly WireguardReconcileHostOutcome[];
}

function sanitizePublicWireguardEndpoint(
  endpoint: string | null | undefined,
): string | undefined {
  const trimmed = endpoint?.trim();
  if (!trimmed) {
    return undefined;
  }
  const parsed = parseWireguardEndpoint(trimmed);
  if (!parsed || !isPublicRoutableWireguardEndpoint(trimmed)) {
    return undefined;
  }
  if (parsed.host.includes(":") && !isPublicRoutableIpv6(parsed.host)) {
    return undefined;
  }
  return trimmed;
}

/**
 * Derives the reserved Control Plane WireGuard IPv4 (`network + 1`, i.e. `.1`) from a cluster CIDR.
 */
export function deriveControlPlaneWireguardIp(wireguardCidr: string): string | null {
  if (!isValidWireguardIpv4Cidr(wireguardCidr)) {
    return null;
  }
  const [networkStr, prefixStr] = wireguardCidr.split("/");
  if (!networkStr || !prefixStr) {
    return null;
  }
  const octets = networkStr.split(".").map(Number);
  if (octets.length !== 4 || octets.some((o) => !Number.isInteger(o) || o < 0 || o > 255)) {
    return null;
  }
  const prefix = Number(prefixStr);
  const ipInt = ((octets[0]! << 24) | (octets[1]! << 16) | (octets[2]! << 8) | octets[3]!) >>> 0;
  const mask = (0xffffffff << (32 - prefix)) >>> 0;
  const network = (ipInt & mask) >>> 0;
  const cpIp = (network + 1) >>> 0;
  return [
    (cpIp >>> 24) & 0xff,
    (cpIp >>> 16) & 0xff,
    (cpIp >>> 8) & 0xff,
    cpIp & 0xff,
  ].join(".");
}

/**
 * Resolves a NAT-safe WireGuard peer `Endpoint` string for a cluster host.
 * Never returns an endpoint for `nat-outbound` peers or private/CGNAT/reserved hosts so WireGuard
 * can safely roam on inbound handshakes without pinning unreachable LAN addresses.
 */
export function resolvePeerWireguardEndpoint(
  peer: Pick<
    ClusterWireguardPeerRecord,
    "networkExposure" | "wireguardEndpoint" | "publicIpv4" | "ipv4Address"
  >,
  defaultListenPort: number = DEFAULT_CLUSTER_WIREGUARD_LISTEN_PORT,
): string | undefined {
  if (peer.networkExposure === "nat-outbound") {
    return undefined;
  }

  const explicitEndpoint = peer.wireguardEndpoint?.trim();
  if (explicitEndpoint) {
    return sanitizePublicWireguardEndpoint(explicitEndpoint);
  }

  const publicIpv4 = peer.publicIpv4?.trim();
  if (publicIpv4 && isPublicRoutableIpv4(publicIpv4)) {
    return `${publicIpv4}:${String(defaultListenPort)}`;
  }

  const ipv4 = peer.ipv4Address.trim();
  if (peer.networkExposure === "public-direct" && isPublicRoutableIpv4(ipv4)) {
    return `${ipv4}:${String(defaultListenPort)}`;
  }

  return undefined;
}

interface LocalControlPlaneHostRow extends ClusterWireguardPeerRecord {
  readonly clusterId: string | null;
}

async function findPrimaryLocalControlPlaneHost(
  db: DatabaseExecutor,
): Promise<LocalControlPlaneHostRow | null> {
  const rows = await db
    .select({
      id: hosts.id,
      hostname: hosts.hostname,
      clusterId: hosts.clusterId,
      transportMode: hosts.transportMode,
      nodeRoles: hosts.nodeRoles,
      networkExposure: hosts.networkExposure,
      ipv4Address: hosts.ipv4Address,
      privateIpv4: hosts.privateIpv4,
      publicIpv4: hosts.publicIpv4,
      wireguardPublicKey: hosts.wireguardPublicKey,
      wireguardIp: hosts.wireguardIp,
      wireguardEndpoint: hosts.wireguardEndpoint,
    })
    .from(hosts)
    .where(and(eq(hosts.transportMode, "local-uds"), eq(hosts.enrollmentStatus, "enrolled")))
    .orderBy(asc(hosts.createdAt), asc(hosts.id));

  if (rows.length === 0) {
    return null;
  }
  const chosen = rows.find((row) => row.nodeRoles.includes("control-plane")) ?? rows[0]!;
  return {
    ...chosen,
    nodeRoles: [...chosen.nodeRoles],
  };
}

/**
 * Resolves the publicly routable WireGuard endpoint for the Control Plane hub.
 * Shared by both `WireguardReconcilerService` and `NodesService.completeEnrollment` so enrolled
 * workers and mesh reconciliations always agree on NAT-safe hub endpoint selection.
 */
export async function resolveControlPlaneWireguardEndpoint(
  db: DatabaseExecutor,
  listenPort: number,
  identity: { readonly wireguardPublicKey: string | null },
): Promise<string | null> {
  if (!identity.wireguardPublicKey || identity.wireguardPublicKey.trim().length === 0) {
    return null;
  }

  const rawEnv = process.env["HP_CP_WIREGUARD_ENDPOINT"]?.trim();
  if (rawEnv) {
    return sanitizePublicWireguardEndpoint(rawEnv) ?? null;
  }

  const localHost = await findPrimaryLocalControlPlaneHost(db);
  if (!localHost) {
    return null;
  }

  return resolvePeerWireguardEndpoint(localHost, listenPort) ?? null;
}

/**
 * Pure WireGuard mesh desired-state compiler for a single host in a cluster.
 */
export function buildNodeWireguardReconcileRequest(
  input: BuildNodeWireguardReconcileRequestInput,
): WireguardReconcileIpcRequest {
  const { cluster, target, peers } = input;
  if (!isValidWireguardIpv4Cidr(cluster.wireguardCidr)) {
    throw new ControlPlaneError(
      "VALIDATION_ERROR",
      `Invalid cluster WireGuard CIDR '${cluster.wireguardCidr}'.`,
    );
  }

  const addressIp = target.wireguardIp?.trim() || input.targetAddressIp?.trim() || null;
  if (!addressIp || !isIPv4(addressIp)) {
    throw new ControlPlaneError(
      "VALIDATION_ERROR",
      `Host '${target.id}' does not have a valid WireGuard IPv4 address.`,
    );
  }

  const prefix = cluster.wireguardCidr.split("/")[1]!;
  const addressCidr = `${addressIp}/${prefix}`;

  const seenPublicKeys = new Set<string>();
  const targetPublicKey = target.wireguardPublicKey?.trim();
  if (targetPublicKey) {
    seenPublicKeys.add(targetPublicKey);
  }

  const cpPublicKeyCandidate = input.controlPlaneWireguardPublicKey?.trim() || null;
  const validCpPublicKey =
    cpPublicKeyCandidate && WireguardPublicKeySchema.safeParse(cpPublicKeyCandidate).success
      ? cpPublicKeyCandidate
      : null;

  if (target.transportMode === "local-uds" && validCpPublicKey) {
    seenPublicKeys.add(validCpPublicKey);
  }

  const peerSpecs: WireguardPeerSpecWire[] = [];

  for (const peer of peers) {
    if (peer.id === target.id) {
      continue;
    }
    const peerPublicKey = peer.wireguardPublicKey?.trim();
    const peerWireguardIp = peer.wireguardIp?.trim();
    if (!peerPublicKey || !peerWireguardIp || !isIPv4(peerWireguardIp)) {
      continue;
    }
    if (!WireguardPublicKeySchema.safeParse(peerPublicKey).success) {
      continue;
    }
    if (seenPublicKeys.has(peerPublicKey)) {
      continue;
    }

    const peerListenPort = input.peerListenPorts?.get(peer.id) ?? cluster.wireguardListenPort;
    const endpoint = resolvePeerWireguardEndpoint(peer, peerListenPort);

    // A nat-outbound spoke cannot initiate direct handshakes to another peer with no reachable
    // public endpoint; emitting an endpointless /32 peer would override the hub's cluster CIDR
    // route via longest-prefix match and blackhole spoke-to-spoke traffic.
    if (target.networkExposure === "nat-outbound" && endpoint === undefined) {
      continue;
    }

    seenPublicKeys.add(peerPublicKey);

    const isControlPlanePeerForRemote =
      target.transportMode === "remote-outbound" &&
      validCpPublicKey !== null &&
      peerPublicKey === validCpPublicKey;

    const allowedIps = isControlPlanePeerForRemote
      ? [cluster.wireguardCidr]
      : [`${peerWireguardIp}/32`];

    const needsKeepalive =
      isControlPlanePeerForRemote ||
      target.networkExposure === "nat-outbound" ||
      target.networkExposure === "nat-port-forwarded" ||
      (target.transportMode === "remote-outbound" && endpoint !== undefined);

    peerSpecs.push({
      publicKey: peerPublicKey,
      allowedIps,
      ...(endpoint !== undefined ? { endpoint } : {}),
      ...(needsKeepalive
        ? { persistentKeepalive: DEFAULT_WIREGUARD_PERSISTENT_KEEPALIVE_SECONDS }
        : {}),
    });
  }

  if (
    target.transportMode === "remote-outbound" &&
    validCpPublicKey &&
    !seenPublicKeys.has(validCpPublicKey)
  ) {
    seenPublicKeys.add(validCpPublicKey);
    const cpEndpoint = sanitizePublicWireguardEndpoint(input.controlPlaneWireguardEndpoint);
    peerSpecs.push({
      publicKey: validCpPublicKey,
      allowedIps: [cluster.wireguardCidr],
      ...(cpEndpoint !== undefined ? { endpoint: cpEndpoint } : {}),
      persistentKeepalive: DEFAULT_WIREGUARD_PERSISTENT_KEEPALIVE_SECONDS,
    });
  }

  return WireguardReconcileIpcRequestSchema.parse({
    interfaceName: DEFAULT_WIREGUARD_INTERFACE_NAME,
    addressCidr,
    listenPort: cluster.wireguardListenPort,
    mtu: cluster.wireguardMtu,
    peers: peerSpecs,
    ...(input.edgeUpstreamAllowedIps !== undefined
      ? { edgeUpstreamAllowedIps: [...input.edgeUpstreamAllowedIps] }
      : {}),
  });
}

interface ReconcileHostTarget {
  readonly host: ClusterWireguardPeerRecord;
  readonly targetAddressIp: string;
  readonly targetCluster: WireguardClusterConfig;
  readonly targetPeers: readonly ClusterWireguardPeerRecord[];
  readonly peerListenPorts?: ReadonlyMap<string, number>;
}

@Injectable()
export class WireguardReconcilerService {
  public constructor(
    @Inject(DATABASE_CLIENT_TOKEN) private readonly dbClient: DatabaseClient,
    @Inject(NodeRouterService) private readonly nodeRouter: NodeRouterService,
    @Inject(NodeTunnelHubService) private readonly tunnelHub: NodeTunnelHubService,
  ) {}

  /**
   * Reconciles WireGuard mesh peers across all enrolled WireGuard-capable hosts in a cluster,
   * and keeps the local Control Plane hub synchronized across all clusters when WireGuard is enabled.
   * Individual host offline/failure states are isolated so one unreachable node never aborts
   * reconciliation of healthy peers or fails the calling API request.
   */
  public async reconcileCluster(clusterId: string): Promise<ClusterWireguardReconcileSummary> {
    const cluster = await findClusterById(this.dbClient.db, clusterId);
    if (!cluster) {
      return {
        clusterId,
        attempted: 0,
        applied: 0,
        skipped: 0,
        failed: 0,
        results: [],
      };
    }

    const rawPeers = await listClusterWireguardPeers(this.dbClient.db, clusterId);
    const derivedControlPlaneIp = deriveControlPlaneWireguardIp(cluster.wireguardCidr);
    let peers = rawPeers;

    // Persist the reserved .1 WireGuard IP on the local Control Plane host once the cluster
    // gains a remote peer so CP-hosted workloads bind WireGuard upstreams cleanly; single-node
    // installs remain with wireguardIp: null.
    const hasEnrolledRemotePeers = rawPeers.some((peer) => peer.transportMode === "remote-outbound");
    if (
      hasEnrolledRemotePeers &&
      derivedControlPlaneIp !== null &&
      isPrivateWireguardIpv4(derivedControlPlaneIp)
    ) {
      const localUnassigned =
        rawPeers.find(
          (peer) =>
            peer.transportMode === "local-uds" &&
            peer.wireguardIp === null &&
            peer.nodeRoles.includes("control-plane"),
        ) ??
        rawPeers.find((peer) => peer.transportMode === "local-uds" && peer.wireguardIp === null);
      const cpIpTaken = rawPeers.some(
        (peer) => peer.wireguardIp?.trim() === derivedControlPlaneIp,
      );
      if (localUnassigned && !cpIpTaken) {
        const updatedRows = await this.dbClient.db
          .update(hosts)
          .set({ wireguardIp: derivedControlPlaneIp, updatedAt: new Date() })
          .where(and(eq(hosts.id, localUnassigned.id), isNull(hosts.wireguardIp)))
          .returning({ id: hosts.id });
        if (updatedRows.length > 0) {
          peers = rawPeers.map((peer) =>
            peer.id === localUnassigned.id
              ? { ...peer, wireguardIp: derivedControlPlaneIp }
              : peer,
          );
        }
      }
    }

    const edgeUpstreamAllowedIps = collectClusterEdgeWireguardIps(
      peers.map((peer) => ({
        enrollmentStatus: "enrolled",
        nodeRoles: peer.nodeRoles,
        networkExposure: peer.networkExposure,
        transportMode: peer.transportMode,
        wireguardIp: peer.wireguardIp,
      })),
      cluster.wireguardCidr,
    );
    const identity = this.tunnelHub.getControlPlaneIdentity();
    const controlPlaneWireguardPublicKey = identity.wireguardPublicKey;
    const controlPlaneWireguardEndpoint = await resolveControlPlaneWireguardEndpoint(
      this.dbClient.db,
      cluster.wireguardListenPort,
      identity,
    );

    const targets: ReconcileHostTarget[] = [];
    let hasLocalCpInTargets = false;
    let allHubPeersCache: {
      readonly peers: readonly ClusterWireguardPeerRecord[];
      readonly peerListenPorts: ReadonlyMap<string, number>;
    } | null = null;

    const getAllHubPeers = async () => {
      if (!allHubPeersCache) {
        allHubPeersCache = await this.#listAllEnrolledWireguardPeersForHub();
      }
      return allHubPeersCache;
    };

    for (const host of peers) {
      const explicitWgIp = host.wireguardIp?.trim();
      if (host.transportMode === "local-uds") {
        const cpAddressIp =
          explicitWgIp ||
          (controlPlaneWireguardPublicKey !== null ? derivedControlPlaneIp : null);
        if (!cpAddressIp) {
          continue;
        }
        hasLocalCpInTargets = true;
        const hubSnapshot = await getAllHubPeers();
        targets.push({
          host,
          targetAddressIp: cpAddressIp,
          targetCluster: cluster,
          targetPeers: hubSnapshot.peers,
          peerListenPorts: hubSnapshot.peerListenPorts,
        });
        continue;
      }

      if (explicitWgIp) {
        targets.push({
          host,
          targetAddressIp: explicitWgIp,
          targetCluster: cluster,
          targetPeers: peers,
        });
      }
    }

    // When reconciling a custom cluster whose peers do not include the `local-uds` Control Plane
    // host (e.g. `local-uds` lives in `cluster_default`), also reconcile the Control Plane hub
    // with all enrolled WireGuard peers across clusters so custom-cluster workers can handshake.
    if (!hasLocalCpInTargets && controlPlaneWireguardPublicKey !== null) {
      const localCpRow = await findPrimaryLocalControlPlaneHost(this.dbClient.db);
      if (localCpRow) {
        const cpCluster =
          (localCpRow.clusterId ? await findClusterById(this.dbClient.db, localCpRow.clusterId) : null) ??
          cluster;
        const cpAddressIp =
          localCpRow.wireguardIp?.trim() || deriveControlPlaneWireguardIp(cpCluster.wireguardCidr);
        if (cpAddressIp) {
          const hubSnapshot = await getAllHubPeers();
          targets.push({
            host: localCpRow,
            targetAddressIp: cpAddressIp,
            targetCluster: cpCluster,
            targetPeers: hubSnapshot.peers,
            peerListenPorts: hubSnapshot.peerListenPorts,
          });
        }
      }
    }

    const results = await Promise.all(
      targets.map(
        async ({
          host,
          targetAddressIp,
          targetCluster,
          targetPeers,
          peerListenPorts,
        }): Promise<WireguardReconcileHostOutcome> => {
          try {
            const hostAgent = await this.nodeRouter.getHostAgentForHost(host.id);
            if (!hostAgent.isRuntimeAvailable) {
              return {
                hostId: host.id,
                status:
                  host.transportMode === "remote-outbound" ? "skipped_offline" : "skipped_no_wg",
                message:
                  host.transportMode === "remote-outbound"
                    ? "Remote host-agent tunnel is offline."
                    : "Local host-agent runtime is unavailable.",
              };
            }
            if (typeof hostAgent.reconcileWireguardMesh !== "function") {
              return {
                hostId: host.id,
                status: "skipped_no_wg",
                message: "Host-agent adapter does not support WireGuard mesh reconciliation.",
              };
            }

            const request = buildNodeWireguardReconcileRequest({
              cluster: targetCluster,
              target: host,
              peers: targetPeers,
              targetAddressIp,
              controlPlaneWireguardPublicKey,
              controlPlaneWireguardEndpoint,
              peerListenPorts,
              ...(host.transportMode === "remote-outbound" ? { edgeUpstreamAllowedIps } : {}),
            });

            const outcome = await hostAgent.reconcileWireguardMesh(request);
            return {
              hostId: host.id,
              status: outcome.status,
              message: outcome.message ?? null,
            };
          } catch (err) {
            const code =
              err !== null && typeof err === "object" && "code" in err
                ? (err as { readonly code?: unknown }).code
                : undefined;
            const rawMessage =
              err instanceof Error ? err.message : "WireGuard mesh reconciliation failed.";
            const safeMessage =
              sanitizePublicErrorMessage(rawMessage).slice(0, 512) ||
              "WireGuard mesh reconciliation failed.";

            if (code === "NODE_TUNNEL_OFFLINE") {
              return {
                hostId: host.id,
                status: "skipped_offline",
                message: safeMessage,
              };
            }
            if (code === "NOT_SUPPORTED") {
              return {
                hostId: host.id,
                status: "skipped_no_wg",
                message: safeMessage,
              };
            }
            return {
              hostId: host.id,
              status: "failed",
              message: safeMessage,
            };
          }
        },
      ),
    );

    let applied = 0;
    let skipped = 0;
    let failed = 0;
    for (const outcome of results) {
      if (outcome.status === "applied") {
        applied += 1;
      } else if (outcome.status === "skipped_no_wg" || outcome.status === "skipped_offline") {
        skipped += 1;
      } else {
        failed += 1;
      }
    }

    return {
      clusterId,
      attempted: results.length,
      applied,
      skipped,
      failed,
      results,
    };
  }

  async #listAllEnrolledWireguardPeersForHub(): Promise<{
    readonly peers: ClusterWireguardPeerRecord[];
    readonly peerListenPorts: Map<string, number>;
  }> {
    const [clusterRows, peerRows] = await Promise.all([
      this.dbClient.db
        .select({
          id: clusters.id,
          wireguardListenPort: clusters.wireguardListenPort,
        })
        .from(clusters),
      this.dbClient.db
        .select({
          id: hosts.id,
          hostname: hosts.hostname,
          clusterId: hosts.clusterId,
          transportMode: hosts.transportMode,
          nodeRoles: hosts.nodeRoles,
          networkExposure: hosts.networkExposure,
          ipv4Address: hosts.ipv4Address,
          privateIpv4: hosts.privateIpv4,
          publicIpv4: hosts.publicIpv4,
          wireguardPublicKey: hosts.wireguardPublicKey,
          wireguardIp: hosts.wireguardIp,
          wireguardEndpoint: hosts.wireguardEndpoint,
        })
        .from(hosts)
        .where(
          and(
            eq(hosts.enrollmentStatus, "enrolled"),
            isNotNull(hosts.wireguardPublicKey),
            isNotNull(hosts.wireguardIp),
          ),
        )
        .orderBy(asc(hosts.clusterId), asc(hosts.wireguardIp), asc(hosts.id)),
    ]);

    const portByClusterId = new Map<string, number>();
    for (const row of clusterRows) {
      portByClusterId.set(row.id, row.wireguardListenPort);
    }

    const dedupedPeers: ClusterWireguardPeerRecord[] = [];
    const seenPublicKeys = new Set<string>();
    const peerListenPorts = new Map<string, number>();

    for (const row of peerRows) {
      const pubKey = row.wireguardPublicKey?.trim();
      if (!pubKey || seenPublicKeys.has(pubKey)) {
        continue;
      }
      seenPublicKeys.add(pubKey);
      dedupedPeers.push({
        id: row.id,
        hostname: row.hostname,
        transportMode: row.transportMode,
        nodeRoles: [...row.nodeRoles],
        networkExposure: row.networkExposure,
        ipv4Address: row.ipv4Address,
        privateIpv4: row.privateIpv4,
        publicIpv4: row.publicIpv4,
        wireguardPublicKey: row.wireguardPublicKey,
        wireguardIp: row.wireguardIp,
        wireguardEndpoint: row.wireguardEndpoint,
      });
      if (row.clusterId) {
        const listenPort = portByClusterId.get(row.clusterId);
        if (listenPort !== undefined) {
          peerListenPorts.set(row.id, listenPort);
        }
      }
    }

    return {
      peers: dedupedPeers,
      peerListenPorts,
    };
  }
}
