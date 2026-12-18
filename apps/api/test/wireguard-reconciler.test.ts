import { generateKeyPairSync } from "node:crypto";
import {
  IPC_NONCE_REFUSED_REASON,
  NodeTunnelRpcRequestFrameSchema,
  WireguardEndpointSchema,
  WireguardReconcileIpcRequestSchema,
  DecommissionWorkerIpcRequestSchema,
  type ErrorDetail,
  type NodeTunnelRpcRequestFrame,
  type WireguardReconcileIpcRequest,
} from "@hosting-panel/contracts";
import {
  DEMO_IDS,
  consumeNodeEnrollmentTransactional,
  createCluster,
  createDatabaseClient,
  createFaultDomain,
  createNodeEnrollment,
  eq,
  hosts,
  seedPhase1Dataset,
  type ClusterWireguardPeerRecord,
  type DatabaseClient,
} from "@hosting-panel/database";
import { InMemoryDockerSimulatorAdapter } from "@hosting-panel/docker-executor";
import {
  HostAgentIpcClientError,
  InMemoryHostSimulatorAdapter,
} from "@hosting-panel/host-agent";
import type { HostAgentPort } from "@hosting-panel/host-agent-contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ApiExceptionFilter } from "../src/common/api-exception.filter.js";
import {
  EdgeDnsFailoverService,
  evaluateEdgeFailoverPlan,
  renderAuthoritativeZoneFile,
  resolvePublicEdgeIpv4,
  type EdgeFailoverCandidateNode,
} from "../src/dns/edge-dns-failover.service.js";
import { createEphemeralControlPlaneIdentity } from "../src/nodes/control-plane-identity.js";
import { NodeRouterService } from "../src/nodes/node-router.service.js";
import { NodeTunnelHubService, TunnelRpcError } from "../src/nodes/node-tunnel-hub.service.js";
import {
  DEFAULT_WIREGUARD_PERSISTENT_KEEPALIVE_SECONDS,
  WireguardReconcilerService,
  buildNodeWireguardReconcileRequest,
  deriveControlPlaneWireguardIp,
  resolveControlPlaneWireguardEndpoint,
  resolvePeerWireguardEndpoint,
  type WireguardClusterConfig,
} from "../src/nodes/wireguard-reconciler.service.js";
import { z } from "zod";

function wgPubKey(fillByte: number): string {
  return Buffer.alloc(32, fillByte).toString("base64");
}

function generateEd25519PubPem(): string {
  const { publicKey } = generateKeyPairSync("ed25519");
  return publicKey.export({ type: "spki", format: "pem" }).toString();
}

const WG_KEY_CP = wgPubKey(1);
const WG_KEY_PUBLIC = wgPubKey(2);
const WG_KEY_NAT_OUT = wgPubKey(3);
const WG_KEY_NAT_FWD = wgPubKey(4);
const WG_KEY_OFFLINE = wgPubKey(5);
const WG_KEY_FAILING = wgPubKey(6);
const WG_KEY_NAT_OUT_2 = wgPubKey(7);

function makePeer(
  overrides: Partial<ClusterWireguardPeerRecord> & { readonly id: string },
): ClusterWireguardPeerRecord {
  return {
    id: overrides.id,
    hostname: overrides.hostname ?? `${overrides.id}.example.test`,
    transportMode: overrides.transportMode ?? "remote-outbound",
    nodeRoles: overrides.nodeRoles ?? ["worker"],
    networkExposure: overrides.networkExposure ?? "public-direct",
    ipv4Address: overrides.ipv4Address ?? "198.51.100.10",
    privateIpv4: overrides.privateIpv4 ?? null,
    publicIpv4: overrides.publicIpv4 ?? null,
    wireguardPublicKey:
      overrides.wireguardPublicKey !== undefined ? overrides.wireguardPublicKey : WG_KEY_PUBLIC,
    wireguardIp: overrides.wireguardIp !== undefined ? overrides.wireguardIp : "10.200.0.2",
    wireguardEndpoint: overrides.wireguardEndpoint ?? null,
  };
}

function attachSimulatorHostAgentTunnel(
  hub: NodeTunnelHubService,
  hostId: string,
  sim: InMemoryHostSimulatorAdapter,
): { readonly disconnect: () => void; readonly closed: () => boolean } {
  let isClosed = false;
  const unregister = hub.registerStream(
    hostId,
    "host-agent",
    (chunk) => {
      if (!chunk.startsWith("event: rpc\n")) {
        return;
      }
      const dataLine = chunk
        .split("\n")
        .find((line) => line.startsWith("data:"))
        ?.slice("data:".length)
        .trim();
      if (!dataLine) {
        return;
      }
      const frame: NodeTunnelRpcRequestFrame = NodeTunnelRpcRequestFrameSchema.parse(
        JSON.parse(dataLine),
      );
      const rawBody = Buffer.from(frame.bodyBase64, "base64").toString("utf8");

      void (async () => {
        let statusCode = 200;
        let payload: unknown;
        try {
          if (frame.method === "POST" && frame.pathWithQuery === "/v1/wireguard/reconcile") {
            const req = WireguardReconcileIpcRequestSchema.parse(JSON.parse(rawBody));
            payload = { data: await sim.reconcileWireguardMesh(req) };
          } else if (frame.method === "POST" && frame.pathWithQuery === "/v1/worker/decommission") {
            const req = DecommissionWorkerIpcRequestSchema.parse(JSON.parse(rawBody));
            payload = { data: await sim.decommissionWorkerNode(req) };
          } else {
            statusCode = 404;
            payload = {
              error: {
                code: "NOT_FOUND",
                message: "Not found",
                requestId: "req_sim",
                retryable: false,
                details: [],
              },
            };
          }
        } catch (err) {
          const code =
            err !== null && typeof err === "object" && "code" in err
              ? String((err as { readonly code?: unknown }).code)
              : "INTERNAL_ERROR";
          statusCode = code === "HOST_POLICY_DENIED" ? 403 : 500;
          payload = {
            error: {
              code,
              message: err instanceof Error ? err.message : "Simulator error",
              requestId: "req_sim",
              retryable: false,
              details: [],
            },
          };
        }

        hub.handleReply(hostId, frame.requestId, {
          type: "rpc_response",
          requestId: frame.requestId,
          statusCode,
          headers: { "content-type": "application/json" },
          bodyBase64: Buffer.from(JSON.stringify(payload), "utf8").toString("base64"),
        });
      })();
    },
    () => {
      isClosed = true;
    },
  );

  return {
    disconnect: unregister,
    closed: () => isClosed,
  };
}

describe("Wave 3A Unit — WireGuard Mesh Compiler & NAT-Safe Endpoint Resolution", () => {
  it("derives the reserved .1 Control Plane IP from valid WireGuard CIDRs", () => {
    expect(deriveControlPlaneWireguardIp("10.200.0.0/16")).toBe("10.200.0.1");
    expect(deriveControlPlaneWireguardIp("10.215.4.0/24")).toBe("10.215.4.1");
    expect(deriveControlPlaneWireguardIp("10.200.0.128/25")).toBe("10.200.0.129");
    expect(deriveControlPlaneWireguardIp("10.200.0.4/30")).toBe("10.200.0.5");
    expect(deriveControlPlaneWireguardIp("10.200.0.1/24")).toBeNull();
    expect(deriveControlPlaneWireguardIp("not-a-cidr")).toBeNull();
  });

  it("never emits an Endpoint for nat-outbound peers or private/CGNAT addresses", () => {
    // nat-outbound MUST omit Endpoint even if wireguardEndpoint or publicIpv4 are present
    expect(
      resolvePeerWireguardEndpoint(
        {
          networkExposure: "nat-outbound",
          wireguardEndpoint: "203.0.113.50:51820",
          publicIpv4: "203.0.113.50",
          ipv4Address: "203.0.113.50",
        },
        51900,
      ),
    ).toBeUndefined();

    // Explicit wireguardEndpoint pointing to RFC1918 / CGNAT / loopback / link-local is dropped
    for (const privateEp of [
      "10.0.0.5:51820",
      "172.16.0.5:51820",
      "192.168.1.20:51820",
      "100.64.1.10:51820",
      "127.0.0.1:51820",
      "169.254.169.254:51820",
      "localhost:51820",
    ]) {
      expect(
        resolvePeerWireguardEndpoint(
          {
            networkExposure: "public-direct",
            wireguardEndpoint: privateEp,
            publicIpv4: "203.0.113.50",
            ipv4Address: "203.0.113.50",
          },
          51820,
        ),
        privateEp,
      ).toBeUndefined();
    }

    // Explicit public IPv4 or hostname wireguardEndpoint is preserved verbatim
    expect(
      resolvePeerWireguardEndpoint(
        {
          networkExposure: "nat-port-forwarded",
          wireguardEndpoint: "203.0.113.80:52000",
          publicIpv4: "203.0.113.80",
          ipv4Address: "192.168.1.80",
        },
        51820,
      ),
    ).toBe("203.0.113.80:52000");

    expect(
      resolvePeerWireguardEndpoint(
        {
          networkExposure: "nat-port-forwarded",
          wireguardEndpoint: "wg-edge.example.com:51920",
          publicIpv4: null,
          ipv4Address: "192.168.1.80",
        },
        51820,
      ),
    ).toBe("wg-edge.example.com:51920");

    // nat-port-forwarded falls back to publicIpv4:clusterPort, NEVER private ipv4Address
    expect(
      resolvePeerWireguardEndpoint(
        {
          networkExposure: "nat-port-forwarded",
          wireguardEndpoint: null,
          publicIpv4: "203.0.113.25",
          ipv4Address: "192.168.1.25",
        },
        51910,
      ),
    ).toBe("203.0.113.25:51910");

    expect(
      resolvePeerWireguardEndpoint(
        {
          networkExposure: "nat-port-forwarded",
          wireguardEndpoint: null,
          publicIpv4: null,
          ipv4Address: "203.0.113.25",
        },
        51910,
      ),
    ).toBeUndefined();

    // public-direct falls back to ipv4Address:clusterPort when publicly routable
    expect(
      resolvePeerWireguardEndpoint(
        {
          networkExposure: "public-direct",
          wireguardEndpoint: null,
          publicIpv4: null,
          ipv4Address: "198.51.100.12",
        },
        51950,
      ),
    ).toBe("198.51.100.12:51950");
  });

  it("compiles NAT-safe peer specs with custom port/MTU, omits Endpoint on nat-outbound, sets PersistentKeepalive=25 on NAT spokes, and adds Control Plane peer without duplication", async () => {
    const cluster: WireguardClusterConfig = {
      wireguardCidr: "10.215.0.0/24",
      wireguardListenPort: 51920,
      wireguardMtu: 1380,
    };

    const cpPeer = makePeer({
      id: "hst_cp",
      hostname: "cp.example.test",
      transportMode: "local-uds",
      nodeRoles: ["control-plane", "edge"],
      networkExposure: "public-direct",
      ipv4Address: "198.51.100.10",
      wireguardPublicKey: null,
      wireguardIp: null,
    });
    const publicWorker = makePeer({
      id: "hst_pub",
      hostname: "pub.example.test",
      transportMode: "remote-outbound",
      networkExposure: "public-direct",
      ipv4Address: "198.51.100.20",
      wireguardPublicKey: WG_KEY_PUBLIC,
      wireguardIp: "10.215.0.2",
    });
    const natOutboundWorker = makePeer({
      id: "hst_nat_out",
      hostname: "nat-out.example.test",
      transportMode: "remote-outbound",
      networkExposure: "nat-outbound",
      ipv4Address: "192.168.50.10",
      privateIpv4: "192.168.50.10",
      publicIpv4: null,
      wireguardPublicKey: WG_KEY_NAT_OUT,
      wireguardIp: "10.215.0.3",
    });
    const natForwardedWorker = makePeer({
      id: "hst_nat_fwd",
      hostname: "nat-fwd.example.test",
      transportMode: "remote-outbound",
      networkExposure: "nat-port-forwarded",
      ipv4Address: "10.0.10.20",
      privateIpv4: "10.0.10.20",
      publicIpv4: "203.0.113.30",
      wireguardPublicKey: WG_KEY_NAT_FWD,
      wireguardIp: "10.215.0.4",
    });

    const allPeers = [cpPeer, publicWorker, natOutboundWorker, natForwardedWorker];

    // 1. NAT-outbound spoke target
    const natOutReq = buildNodeWireguardReconcileRequest({
      cluster,
      target: natOutboundWorker,
      peers: allPeers,
      controlPlaneWireguardPublicKey: WG_KEY_CP,
      controlPlaneWireguardEndpoint: "198.51.100.10:51920",
    });

    expect(natOutReq.interfaceName).toBe("hp-wg0");
    expect(natOutReq.addressCidr).toBe("10.215.0.3/24");
    expect(natOutReq.listenPort).toBe(51920);
    expect(natOutReq.mtu).toBe(1380);
    expect(natOutReq.peers).toEqual([
      {
        publicKey: WG_KEY_PUBLIC,
        allowedIps: ["10.215.0.2/32"],
        endpoint: "198.51.100.20:51920",
        persistentKeepalive: DEFAULT_WIREGUARD_PERSISTENT_KEEPALIVE_SECONDS,
      },
      {
        publicKey: WG_KEY_NAT_FWD,
        allowedIps: ["10.215.0.4/32"],
        endpoint: "203.0.113.30:51920",
        persistentKeepalive: DEFAULT_WIREGUARD_PERSISTENT_KEEPALIVE_SECONDS,
      },
      {
        publicKey: WG_KEY_CP,
        allowedIps: ["10.215.0.0/24"],
        endpoint: "198.51.100.10:51920",
        persistentKeepalive: DEFAULT_WIREGUARD_PERSISTENT_KEEPALIVE_SECONDS,
      },
    ]);

    // 2. Local public-direct Control Plane target (using derived .1 IP)
    const cpReq = buildNodeWireguardReconcileRequest({
      cluster,
      target: cpPeer,
      targetAddressIp: "10.215.0.1",
      peers: allPeers,
      controlPlaneWireguardPublicKey: WG_KEY_CP,
      controlPlaneWireguardEndpoint: "198.51.100.10:51920",
    });
    expect(cpReq.addressCidr).toBe("10.215.0.1/24");
    expect(cpReq.peers).toEqual([
      {
        publicKey: WG_KEY_PUBLIC,
        allowedIps: ["10.215.0.2/32"],
        endpoint: "198.51.100.20:51920",
      },
      {
        publicKey: WG_KEY_NAT_OUT,
        allowedIps: ["10.215.0.3/32"],
      },
      {
        publicKey: WG_KEY_NAT_FWD,
        allowedIps: ["10.215.0.4/32"],
        endpoint: "203.0.113.30:51920",
      },
    ]);
    // Verify nat-outbound peer has NO endpoint and NO persistentKeepalive on public-direct CP
    const natPeerOnCp = cpReq.peers.find((p) => p.publicKey === WG_KEY_NAT_OUT)!;
    expect(natPeerOnCp.endpoint).toBeUndefined();
    expect(natPeerOnCp.persistentKeepalive).toBeUndefined();

    // 3. Public-direct remote target talking to nat-outbound peer omits keepalive for roaming peer,
    //    sets keepalive=25 for peers with explicit endpoints and Control Plane
    const pubReq = buildNodeWireguardReconcileRequest({
      cluster,
      target: publicWorker,
      peers: allPeers,
      controlPlaneWireguardPublicKey: WG_KEY_CP,
      controlPlaneWireguardEndpoint: "10.0.0.1:51920", // private CP endpoint should be omitted!
    });
    expect(pubReq.peers.find((p) => p.publicKey === WG_KEY_NAT_OUT)).toEqual({
      publicKey: WG_KEY_NAT_OUT,
      allowedIps: ["10.215.0.3/32"],
    });
    expect(pubReq.peers.find((p) => p.publicKey === WG_KEY_NAT_FWD)).toEqual({
      publicKey: WG_KEY_NAT_FWD,
      allowedIps: ["10.215.0.4/32"],
      endpoint: "203.0.113.30:51920",
      persistentKeepalive: 25,
    });
    expect(pubReq.peers.find((p) => p.publicKey === WG_KEY_CP)).toEqual({
      publicKey: WG_KEY_CP,
      allowedIps: ["10.215.0.0/24"],
      persistentKeepalive: 25,
    });

    // 4. Control Plane peer is NOT duplicated when already represented with matching wireguardPublicKey
    const cpWithWg = makePeer({
      ...cpPeer,
      wireguardPublicKey: WG_KEY_CP,
      wireguardIp: "10.215.0.1",
    });
    const dedupReq = buildNodeWireguardReconcileRequest({
      cluster,
      target: natOutboundWorker,
      peers: [cpWithWg, publicWorker, natOutboundWorker],
      controlPlaneWireguardPublicKey: WG_KEY_CP,
      controlPlaneWireguardEndpoint: "198.51.100.10:51920",
    });
    expect(dedupReq.peers.filter((p) => p.publicKey === WG_KEY_CP)).toHaveLength(1);

    // 5. Generated requests pass real host-agent WireGuard INI/CIDR/endpoint validation
    const sim = new InMemoryHostSimulatorAdapter();
    const simRes = await sim.reconcileWireguardMesh(natOutReq);
    expect(simRes.status).toBe("applied");
    expect(simRes.peerCount).toBe(3);
  });

  it("prevents spoke-to-spoke nat-outbound blackhole while keeping roaming /32 peers on the public CP hub", () => {
    const cluster: WireguardClusterConfig = {
      wireguardCidr: "10.215.0.0/24",
      wireguardListenPort: 51920,
      wireguardMtu: 1420,
    };

    const cpHub = makePeer({
      id: "hst_cp_hub",
      hostname: "cp-hub.example.test",
      transportMode: "local-uds",
      nodeRoles: ["control-plane", "edge"],
      networkExposure: "public-direct",
      ipv4Address: "198.51.100.10",
      wireguardPublicKey: WG_KEY_CP,
      wireguardIp: "10.215.0.1",
    });
    const spokeA = makePeer({
      id: "hst_spoke_a",
      hostname: "spoke-a.example.test",
      transportMode: "remote-outbound",
      networkExposure: "nat-outbound",
      ipv4Address: "192.168.10.2",
      privateIpv4: "192.168.10.2",
      publicIpv4: null,
      wireguardPublicKey: WG_KEY_NAT_OUT,
      wireguardIp: "10.215.0.2",
    });
    const spokeB = makePeer({
      id: "hst_spoke_b",
      hostname: "spoke-b.example.test",
      transportMode: "remote-outbound",
      networkExposure: "nat-outbound",
      ipv4Address: "10.10.20.3",
      privateIpv4: "10.10.20.3",
      publicIpv4: null,
      wireguardPublicKey: WG_KEY_NAT_OUT_2,
      wireguardIp: "10.215.0.3",
    });

    const peers = [cpHub, spokeA, spokeB];

    // Neither nat-outbound spoke receives an endpointless /32 peer for the other nat-outbound spoke;
    // both only route through the public CP hub's cluster CIDR.
    const spokeAReq = buildNodeWireguardReconcileRequest({
      cluster,
      target: spokeA,
      peers,
      controlPlaneWireguardPublicKey: WG_KEY_CP,
      controlPlaneWireguardEndpoint: "198.51.100.10:51920",
    });
    expect(spokeAReq.peers.find((p) => p.publicKey === WG_KEY_NAT_OUT_2)).toBeUndefined();
    expect(spokeAReq.peers).toEqual([
      {
        publicKey: WG_KEY_CP,
        allowedIps: ["10.215.0.0/24"],
        endpoint: "198.51.100.10:51920",
        persistentKeepalive: 25,
      },
    ]);

    const spokeBReq = buildNodeWireguardReconcileRequest({
      cluster,
      target: spokeB,
      peers,
      controlPlaneWireguardPublicKey: WG_KEY_CP,
      controlPlaneWireguardEndpoint: "198.51.100.10:51920",
    });
    expect(spokeBReq.peers.find((p) => p.publicKey === WG_KEY_NAT_OUT)).toBeUndefined();
    expect(spokeBReq.peers).toEqual([
      {
        publicKey: WG_KEY_CP,
        allowedIps: ["10.215.0.0/24"],
        endpoint: "198.51.100.10:51920",
        persistentKeepalive: 25,
      },
    ]);

    // Meanwhile, the public CP hub receives BOTH endpointless /32 roaming peers!
    const cpReq = buildNodeWireguardReconcileRequest({
      cluster,
      target: cpHub,
      peers,
      controlPlaneWireguardPublicKey: WG_KEY_CP,
      controlPlaneWireguardEndpoint: "198.51.100.10:51920",
    });
    expect(cpReq.peers).toEqual([
      {
        publicKey: WG_KEY_NAT_OUT,
        allowedIps: ["10.215.0.2/32"],
      },
      {
        publicKey: WG_KEY_NAT_OUT_2,
        allowedIps: ["10.215.0.3/32"],
      },
    ]);
  });
});

describe("Wave 3A Unit — NodeTunnelHubService.disconnectHost & TunnelHostAgentAdapter RPC Proxies", () => {
  it("tears down all active streams for a host, rejects in-flight RPCs, clears nonce cache, and leaves other hosts intact", async () => {
    const identity = createEphemeralControlPlaneIdentity({ wireguardPublicKey: WG_KEY_CP });
    const hub = new NodeTunnelHubService(identity);

    let hostADockerClosed = false;
    let hostAAgentClosed = false;
    let hostBAgentClosed = false;

    hub.registerStream(
      "hst_a",
      "docker-executor",
      () => undefined,
      () => {
        hostADockerClosed = true;
      },
    );
    hub.registerStream(
      "hst_a",
      "host-agent",
      () => undefined,
      () => {
        hostAAgentClosed = true;
      },
    );
    hub.registerStream(
      "hst_b",
      "host-agent",
      () => undefined,
      () => {
        hostBAgentClosed = true;
      },
    );

    const cacheBeforeA = hub.getNonceCache("hst_a");
    const cacheBeforeB = hub.getNonceCache("hst_b");

    // Queue one read RPC and one mutating RPC on hst_a before disconnecting
    const pendingRead = hub.invokeRpc({
      hostId: "hst_a",
      component: "host-agent",
      method: "GET",
      pathWithQuery: "/v1/health",
    });
    const pendingMutating = hub.invokeRpc({
      hostId: "hst_a",
      component: "host-agent",
      method: "POST",
      pathWithQuery: "/v1/wireguard/reconcile",
      body: { test: true },
    });

    const disconnectedCount = hub.disconnectHost("hst_a", "Host decommissioned by admin");
    expect(disconnectedCount).toBe(2);
    expect(hostADockerClosed).toBe(true);
    expect(hostAAgentClosed).toBe(true);
    expect(hostBAgentClosed).toBe(false);
    expect(hub.isConnected("hst_a")).toBe(false);
    expect(hub.isConnected("hst_b", "host-agent")).toBe(true);

    // Nonce cache for hst_a was deleted (subsequent getNonceCache returns a new instance); hst_b untouched
    expect(hub.getNonceCache("hst_a")).not.toBe(cacheBeforeA);
    expect(hub.getNonceCache("hst_b")).toBe(cacheBeforeB);

    await expect(pendingRead).rejects.toSatisfy((err: unknown) => {
      return (
        err instanceof TunnelRpcError &&
        err.code === "NODE_TUNNEL_OFFLINE" &&
        err.message.includes("Host decommissioned by admin")
      );
    });
    await expect(pendingMutating).rejects.toSatisfy((err: unknown) => {
      return (
        err instanceof TunnelRpcError &&
        err.code === "OPERATION_AMBIGUOUS" &&
        err.message.includes("Host decommissioned by admin")
      );
    });

    // Disconnecting a host with no streams returns 0 and still clears its nonce cache
    const cacheAfterA = hub.getNonceCache("hst_a");
    expect(hub.disconnectHost("hst_a")).toBe(0);
    expect(hub.getNonceCache("hst_a")).not.toBe(cacheAfterA);

    hub.closeAll();
  });

  it("proxies reconcileWireguardMesh and decommissionWorkerNode over TunnelHostAgentAdapter", async () => {
    const dbClient = createDatabaseClient({ mode: "pglite" });
    await dbClient.migrate();
    await seedPhase1Dataset(dbClient.db);

    const identity = createEphemeralControlPlaneIdentity({ wireguardPublicKey: WG_KEY_CP });
    const hub = new NodeTunnelHubService(identity);
    const localExecutor = new InMemoryDockerSimulatorAdapter();
    const localHostAgent = new InMemoryHostSimulatorAdapter();
    const router = new NodeRouterService(dbClient, localExecutor, localHostAgent, hub);

    const enr = await createNodeEnrollment(dbClient.db, {
      clusterId: "cluster_default",
      faultDomainId: "fd_default",
      label: "worker-rpc-proxy",
      intendedRoles: ["worker"],
      createdByUserId: DEMO_IDS.users.infra,
    });
    const enrolled = await consumeNodeEnrollmentTransactional(dbClient.db, {
      token: enr.enrollmentToken,
      hostname: "worker-rpc.example.test",
      ipv4Address: "198.51.100.77",
      wireguardPublicKey: WG_KEY_PUBLIC,
      ipcEd25519PublicKey: generateEd25519PubPem(),
      totalCpuMilli: 4000,
      totalMemoryBytes: "8589934592",
      totalStorageBytes: "53687091200",
    });

    const remoteSim = new InMemoryHostSimulatorAdapter();
    const tunnel = attachSimulatorHostAgentTunnel(hub, enrolled.host.id, remoteSim);

    try {
      const remoteHostAgent = await router.getHostAgentForHost(enrolled.host.id);
      expect(remoteHostAgent.isRuntimeAvailable).toBe(true);
      expect(typeof remoteHostAgent.reconcileWireguardMesh).toBe("function");
      expect(typeof remoteHostAgent.decommissionWorkerNode).toBe("function");

      const wgReq: WireguardReconcileIpcRequest = {
        interfaceName: "hp-wg0",
        addressCidr: `${enrolled.host.wireguardIp!}/16`,
        listenPort: 51820,
        mtu: 1420,
        peers: [
          {
            publicKey: WG_KEY_CP,
            allowedIps: ["10.200.0.0/16"],
            endpoint: "198.51.100.10:51820",
            persistentKeepalive: 25,
          },
        ],
      };

      const wgResult = await remoteHostAgent.reconcileWireguardMesh!(wgReq);
      expect(wgResult.status).toBe("applied");
      expect(wgResult.applied).toBe(true);
      expect(wgResult.peerCount).toBe(1);
      expect(remoteSim.getLastWireguardReconcileRequest()).toEqual(wgReq);

      const decommResult = await remoteHostAgent.decommissionWorkerNode!({
        hostId: enrolled.host.id,
        reason: "Scheduled retirement",
      });
      expect(decommResult.hostId).toBe(enrolled.host.id);
      expect(decommResult.accepted).toBe(true);
      expect(remoteSim.getLastDecommissionRequest()).toEqual({
        hostId: enrolled.host.id,
        reason: "Scheduled retirement",
      });

      // Verify NodeRouterService.evictHost clears cached remote executor and host-agent adapters
      const execBefore = await router.getExecutorForHost(enrolled.host.id);
      const execCached = await router.getExecutorForHost(enrolled.host.id);
      const agentBefore = await router.getHostAgentForHost(enrolled.host.id);
      const agentCached = await router.getHostAgentForHost(enrolled.host.id);
      expect(execCached).toBe(execBefore);
      expect(agentCached).toBe(agentBefore);

      router.evictHost(enrolled.host.id);

      const execAfter = await router.getExecutorForHost(enrolled.host.id);
      const agentAfter = await router.getHostAgentForHost(enrolled.host.id);
      expect(execAfter).not.toBe(execBefore);
      expect(agentAfter).not.toBe(agentBefore);
    } finally {
      tunnel.disconnect();
      hub.closeAll();
      await dbClient.close();
    }
  });
});

describe("Wave 3A Integration — WireguardReconcilerService Partial Offline & Error Tolerance", () => {
  let dbClient: DatabaseClient;
  let hub: NodeTunnelHubService;

  beforeEach(async () => {
    dbClient = createDatabaseClient({ mode: "pglite" });
    await dbClient.migrate();
    await seedPhase1Dataset(dbClient.db);
  });

  afterEach(async () => {
    hub?.closeAll();
    await dbClient.close();
  });

  it("returns an empty summary when the target cluster does not exist", async () => {
    const identity = createEphemeralControlPlaneIdentity({ wireguardPublicKey: WG_KEY_CP });
    hub = new NodeTunnelHubService(identity);
    const router = new NodeRouterService(
      dbClient,
      new InMemoryDockerSimulatorAdapter(),
      new InMemoryHostSimulatorAdapter(),
      hub,
    );
    const reconciler = new WireguardReconcilerService(dbClient, router, hub);

    const summary = await reconciler.reconcileCluster("cluster_nonexistent");
    expect(summary).toEqual({
      clusterId: "cluster_nonexistent",
      attempted: 0,
      applied: 0,
      skipped: 0,
      failed: 0,
      results: [],
    });
  });

  it("reconciles local CP + online remote peers while isolating offline tunnels and throwing hosts", async () => {
    const identity = createEphemeralControlPlaneIdentity({ wireguardPublicKey: WG_KEY_CP });
    hub = new NodeTunnelHubService(identity);

    const cluster = await createCluster(dbClient.db, {
      name: "EU Hybrid Mesh",
      slug: "eu-hybrid-mesh",
      wireguardCidr: "10.215.0.0/24",
      wireguardListenPort: 51920,
      wireguardMtu: 1380,
    });
    const fd = await createFaultDomain(dbClient.db, {
      clusterId: cluster.id,
      name: "FD Primary",
      slug: "fd-primary",
    });

    // Move local Control Plane host into this cluster with a public-direct IP and null wireguardIp
    await dbClient.db
      .update(hosts)
      .set({
        clusterId: cluster.id,
        faultDomainId: fd.id,
        ipv4Address: "198.51.100.10",
        networkExposure: "public-direct",
        wireguardIp: null,
        wireguardPublicKey: null,
      })
      .where(eq(hosts.id, DEMO_IDS.hosts.acme));

    async function enrollWorker(params: {
      readonly label: string;
      readonly hostname: string;
      readonly ipv4Address: string;
      readonly networkExposure: "public-direct" | "nat-outbound" | "nat-port-forwarded";
      readonly privateIpv4?: string | null;
      readonly publicIpv4?: string | null;
      readonly wgPub: string;
    }) {
      const enr = await createNodeEnrollment(dbClient.db, {
        clusterId: cluster.id,
        faultDomainId: fd.id,
        label: params.label,
        intendedRoles: ["worker"],
        createdByUserId: DEMO_IDS.users.infra,
      });
      return consumeNodeEnrollmentTransactional(dbClient.db, {
        token: enr.enrollmentToken,
        hostname: params.hostname,
        ipv4Address: params.ipv4Address,
        networkExposure: params.networkExposure,
        ...(params.privateIpv4 !== undefined ? { privateIpv4: params.privateIpv4 } : {}),
        ...(params.publicIpv4 !== undefined ? { publicIpv4: params.publicIpv4 } : {}),
        wireguardPublicKey: params.wgPub,
        ipcEd25519PublicKey: generateEd25519PubPem(),
        totalCpuMilli: 4000,
        totalMemoryBytes: "8589934592",
        totalStorageBytes: "53687091200",
      });
    }

    const natWorker = await enrollWorker({
      label: "nat-home-lab",
      hostname: "nat-worker.example.test",
      ipv4Address: "192.168.10.50",
      networkExposure: "nat-outbound",
      privateIpv4: "192.168.10.50",
      wgPub: WG_KEY_NAT_OUT,
    });
    const fwdWorker = await enrollWorker({
      label: "nat-port-fwd",
      hostname: "fwd-worker.example.test",
      ipv4Address: "10.0.20.15",
      networkExposure: "nat-port-forwarded",
      privateIpv4: "10.0.20.15",
      publicIpv4: "203.0.113.45",
      wgPub: WG_KEY_NAT_FWD,
    });
    const offlineWorker = await enrollWorker({
      label: "offline-worker",
      hostname: "offline-worker.example.test",
      ipv4Address: "198.51.100.88",
      networkExposure: "public-direct",
      wgPub: WG_KEY_OFFLINE,
    });
    const failingWorker = await enrollWorker({
      label: "failing-worker",
      hostname: "failing-worker.example.test",
      ipv4Address: "198.51.100.99",
      networkExposure: "public-direct",
      wgPub: WG_KEY_FAILING,
    });

    const localSim = new InMemoryHostSimulatorAdapter();
    const natSim = new InMemoryHostSimulatorAdapter();
    const fwdSim = new InMemoryHostSimulatorAdapter();

    // Connect tunnels for natWorker & fwdWorker only; leave offlineWorker disconnected!
    const natTunnel = attachSimulatorHostAgentTunnel(hub, natWorker.host.id, natSim);
    const fwdTunnel = attachSimulatorHostAgentTunnel(hub, fwdWorker.host.id, fwdSim);

    const realRouter = new NodeRouterService(
      dbClient,
      new InMemoryDockerSimulatorAdapter(),
      localSim,
      hub,
    );

    // Wrap getHostAgentForHost so failingWorker throws an unexpected error to prove isolation
    class FailingWireguardHostAgent extends InMemoryHostSimulatorAdapter {
      public override async reconcileWireguardMesh(): Promise<never> {
        throw new Error("wg syncconf permission denied on /etc/hosting-panel/wg.key");
      }
    }
    const failingHostAgent: HostAgentPort = new FailingWireguardHostAgent();
    const routerProxy = {
      async getHostAgentForHost(hostId: string): Promise<HostAgentPort> {
        if (hostId === failingWorker.host.id) {
          return failingHostAgent;
        }
        return realRouter.getHostAgentForHost(hostId);
      },
    } as unknown as NodeRouterService;

    try {
      const reconciler = new WireguardReconcilerService(dbClient, routerProxy, hub);
      const summary = await reconciler.reconcileCluster(cluster.id);

      expect(summary.clusterId).toBe(cluster.id);
      expect(summary.attempted).toBe(5);
      expect(summary.applied).toBe(3); // local CP + natWorker + fwdWorker
      expect(summary.skipped).toBe(1); // offlineWorker
      expect(summary.failed).toBe(1); // failingWorker

      const byHost = new Map(summary.results.map((r) => [r.hostId, r]));
      expect(byHost.get(DEMO_IDS.hosts.acme)?.status).toBe("applied");
      expect(byHost.get(natWorker.host.id)?.status).toBe("applied");
      expect(byHost.get(fwdWorker.host.id)?.status).toBe("applied");
      expect(byHost.get(offlineWorker.host.id)?.status).toBe("skipped_offline");
      expect(byHost.get(failingWorker.host.id)?.status).toBe("failed");
      // Sensitive path inside failingWorker error is sanitized
      expect(byHost.get(failingWorker.host.id)?.message).toContain("[REDACTED_PATH]");
      expect(byHost.get(failingWorker.host.id)?.message).not.toContain("/etc/hosting-panel/wg.key");

      // Local Control Plane received derived .1 IP, custom port/MTU, and NO endpoint on nat-outbound peer
      const localReq = localSim.getLastWireguardReconcileRequest();
      expect(localReq?.addressCidr).toBe("10.215.0.1/24");
      expect(localReq?.listenPort).toBe(51920);
      expect(localReq?.mtu).toBe(1380);
      const natPeerOnCp = localReq?.peers.find((p) => p.publicKey === WG_KEY_NAT_OUT);
      expect(natPeerOnCp).toEqual({
        publicKey: WG_KEY_NAT_OUT,
        allowedIps: [`${natWorker.host.wireguardIp!}/32`],
      });
      const fwdPeerOnCp = localReq?.peers.find((p) => p.publicKey === WG_KEY_NAT_FWD);
      expect(fwdPeerOnCp).toEqual({
        publicKey: WG_KEY_NAT_FWD,
        allowedIps: [`${fwdWorker.host.wireguardIp!}/32`],
        endpoint: "203.0.113.45:51920",
      });

      // NAT-outbound worker received Control Plane peer with cluster CIDR, public CP endpoint & keepalive=25
      const cpPeerOnNat = natSim
        .getLastWireguardReconcileRequest()
        ?.peers.find((p) => p.publicKey === WG_KEY_CP);
      expect(cpPeerOnNat).toEqual({
        publicKey: WG_KEY_CP,
        allowedIps: ["10.215.0.0/24"],
        endpoint: "198.51.100.10:51920",
        persistentKeepalive: 25,
      });
      // And fwdWorker received natWorker with NO endpoint and keepalive=25 (because fwdWorker is NATed)
      const natPeerOnFwd = fwdSim
        .getLastWireguardReconcileRequest()
        ?.peers.find((p) => p.publicKey === WG_KEY_NAT_OUT);
      expect(natPeerOnFwd).toEqual({
        publicKey: WG_KEY_NAT_OUT,
        allowedIps: [`${natWorker.host.wireguardIp!}/32`],
        persistentKeepalive: 25,
      });
    } finally {
      natTunnel.disconnect();
      fwdTunnel.disconnect();
    }
  });

  it("reconciles the local Control Plane hub across clusters when reconciling a custom cluster while local-uds stays in cluster_default", async () => {
    const identity = createEphemeralControlPlaneIdentity({ wireguardPublicKey: WG_KEY_CP });
    hub = new NodeTunnelHubService(identity);

    // Keep local-uds Control Plane host in cluster_default with public IPv4 and no wireguardIp
    await dbClient.db
      .update(hosts)
      .set({
        clusterId: "cluster_default",
        ipv4Address: "198.51.100.10",
        networkExposure: "public-direct",
        wireguardIp: null,
        wireguardPublicKey: null,
      })
      .where(eq(hosts.id, DEMO_IDS.hosts.acme));

    // Enroll one worker in cluster_default
    const defEnr = await createNodeEnrollment(dbClient.db, {
      clusterId: "cluster_default",
      faultDomainId: "fd_default",
      label: "default-worker",
      intendedRoles: ["worker"],
      createdByUserId: DEMO_IDS.users.infra,
    });
    const defWorker = await consumeNodeEnrollmentTransactional(dbClient.db, {
      token: defEnr.enrollmentToken,
      hostname: "def-worker.example.test",
      ipv4Address: "198.51.100.30",
      networkExposure: "public-direct",
      wireguardPublicKey: WG_KEY_PUBLIC,
      ipcEd25519PublicKey: generateEd25519PubPem(),
      totalCpuMilli: 4000,
      totalMemoryBytes: "8589934592",
      totalStorageBytes: "53687091200",
    });

    // Create a custom cluster (Prod Italia) with its own CIDR & port, and enroll a NAT spoke there
    const prodItalia = await createCluster(dbClient.db, {
      name: "Prod Italia",
      slug: "prod-italia",
      wireguardCidr: "10.225.0.0/24",
      wireguardListenPort: 51930,
      wireguardMtu: 1380,
    });
    const itFd = await createFaultDomain(dbClient.db, {
      clusterId: prodItalia.id,
      name: "Milan DC",
      slug: "milan-dc",
    });
    const itEnr = await createNodeEnrollment(dbClient.db, {
      clusterId: prodItalia.id,
      faultDomainId: itFd.id,
      label: "it-nat-worker",
      intendedRoles: ["worker"],
      createdByUserId: DEMO_IDS.users.infra,
    });
    const itWorker = await consumeNodeEnrollmentTransactional(dbClient.db, {
      token: itEnr.enrollmentToken,
      hostname: "it-nat.example.test",
      ipv4Address: "192.168.88.10",
      networkExposure: "nat-outbound",
      privateIpv4: "192.168.88.10",
      wireguardPublicKey: WG_KEY_NAT_OUT,
      ipcEd25519PublicKey: generateEd25519PubPem(),
      totalCpuMilli: 4000,
      totalMemoryBytes: "8589934592",
      totalStorageBytes: "53687091200",
    });

    const localSim = new InMemoryHostSimulatorAdapter();
    const itSim = new InMemoryHostSimulatorAdapter();
    const itTunnel = attachSimulatorHostAgentTunnel(hub, itWorker.host.id, itSim);

    const router = new NodeRouterService(
      dbClient,
      new InMemoryDockerSimulatorAdapter(),
      localSim,
      hub,
    );

    try {
      const reconciler = new WireguardReconcilerService(dbClient, router, hub);
      const summary = await reconciler.reconcileCluster(prodItalia.id);

      // Both the custom-cluster worker AND the local-uds Control Plane host in cluster_default are reconciled!
      expect(summary.attempted).toBe(2);
      expect(summary.applied).toBe(2);
      expect(summary.failed).toBe(0);
      expect(summary.results.map((r) => r.hostId).sort()).toEqual(
        [DEMO_IDS.hosts.acme, itWorker.host.id].sort(),
      );

      // Local CP keeps its own cluster_default address/port/MTU AND has peers from BOTH clusters!
      const localReq = localSim.getLastWireguardReconcileRequest();
      expect(localReq?.addressCidr).toBe("10.200.0.1/16");
      expect(localReq?.listenPort).toBe(51820);
      expect(localReq?.peers.find((p) => p.publicKey === WG_KEY_PUBLIC)).toEqual({
        publicKey: WG_KEY_PUBLIC,
        allowedIps: [`${defWorker.host.wireguardIp!}/32`],
        endpoint: "198.51.100.30:51820",
      });
      expect(localReq?.peers.find((p) => p.publicKey === WG_KEY_NAT_OUT)).toEqual({
        publicKey: WG_KEY_NAT_OUT,
        allowedIps: [`${itWorker.host.wireguardIp!}/32`],
      });

      // Custom cluster NAT worker receives Control Plane hub peer for Prod Italia CIDR
      const itReq = itSim.getLastWireguardReconcileRequest();
      expect(itReq?.addressCidr).toBe(`${itWorker.host.wireguardIp!}/24`);
      expect(itReq?.peers).toEqual([
        {
          publicKey: WG_KEY_CP,
          allowedIps: ["10.225.0.0/24"],
          endpoint: "198.51.100.10:51930",
          persistentKeepalive: 25,
        },
      ]);
    } finally {
      itTunnel.disconnect();
    }
  });

  it("resolveControlPlaneWireguardEndpoint honors HP_CP_WIREGUARD_ENDPOINT, rejects private/non-routable endpoints, and accepts bracketed public IPv6", async () => {
    const prevEnv = process.env["HP_CP_WIREGUARD_ENDPOINT"];
    try {
      await dbClient.db
        .update(hosts)
        .set({
          ipv4Address: "198.51.100.10",
          networkExposure: "public-direct",
          publicIpv4: null,
          wireguardEndpoint: null,
        })
        .where(eq(hosts.id, DEMO_IDS.hosts.acme));

      // Without Control Plane WireGuard public key, always returns null
      process.env["HP_CP_WIREGUARD_ENDPOINT"] = "203.0.113.9:51820";
      expect(
        await resolveControlPlaneWireguardEndpoint(dbClient.db, 51820, {
          wireguardPublicKey: null,
        }),
      ).toBeNull();

      // Honors explicit public IPv4 HP_CP_WIREGUARD_ENDPOINT
      expect(
        await resolveControlPlaneWireguardEndpoint(dbClient.db, 51820, {
          wireguardPublicKey: WG_KEY_CP,
        }),
      ).toBe("203.0.113.9:51820");

      // Accepts bracketed public IPv6 [2001:db8::1]:51820
      process.env["HP_CP_WIREGUARD_ENDPOINT"] = "[2001:db8::1]:51820";
      expect(
        await resolveControlPlaneWireguardEndpoint(dbClient.db, 51820, {
          wireguardPublicKey: WG_KEY_CP,
        }),
      ).toBe("[2001:db8::1]:51820");

      // Rejects private IPv4, CGNAT, loopback, expanded IPv6 loopback, ULA IPv6, and IPv4-mapped private IPv6
      for (const badEndpoint of [
        "10.0.0.1:51820",
        "100.64.1.1:51820",
        "192.168.1.1:51820",
        "127.0.0.1:51820",
        "[::1]:51820",
        "[0:0:0:0:0:0:0:1]:51820",
        "[fd00:ec2::254]:51820",
        "[fe80::1]:51820",
        "[::ffff:10.0.0.1]:51820",
      ]) {
        process.env["HP_CP_WIREGUARD_ENDPOINT"] = badEndpoint;
        expect(
          await resolveControlPlaneWireguardEndpoint(dbClient.db, 51820, {
            wireguardPublicKey: WG_KEY_CP,
          }),
          badEndpoint,
        ).toBeNull();
      }

      // Falls back to local-uds host when env var is unset
      delete process.env["HP_CP_WIREGUARD_ENDPOINT"];
      expect(
        await resolveControlPlaneWireguardEndpoint(dbClient.db, 51920, {
          wireguardPublicKey: WG_KEY_CP,
        }),
      ).toBe("198.51.100.10:51920");

      // Respects local-uds networkExposure === "nat-outbound" by returning null
      await dbClient.db
        .update(hosts)
        .set({ networkExposure: "nat-outbound" })
        .where(eq(hosts.id, DEMO_IDS.hosts.acme));
      expect(
        await resolveControlPlaneWireguardEndpoint(dbClient.db, 51920, {
          wireguardPublicKey: WG_KEY_CP,
        }),
      ).toBeNull();
    } finally {
      if (prevEnv === undefined) {
        delete process.env["HP_CP_WIREGUARD_ENDPOINT"];
      } else {
        process.env["HP_CP_WIREGUARD_ENDPOINT"] = prevEnv;
      }
    }
  });
});

describe("Wave 3A Unit — ApiExceptionFilter Forwarding Repository Details", () => {
  interface FilterAnswer {
    readonly status: number;
    readonly error: {
      readonly code: string;
      readonly message: string;
      readonly retryable: boolean;
      readonly details: readonly ErrorDetail[];
    };
  }

  function runFilter(error: unknown): FilterAnswer {
    let status = 0;
    let body: { error: FilterAnswer["error"] } = {
      error: { code: "", message: "", retryable: false, details: [] },
    };
    const reply = {
      sent: false,
      raw: { headersSent: false },
      header: () => reply,
      status: (s: number) => {
        status = s;
        return reply;
      },
      send: (b: typeof body) => {
        body = b;
      },
    };
    new ApiExceptionFilter().catch(error, {
      switchToHttp: () => ({
        getRequest: () => ({
          url: "/v1/clusters",
          raw: { url: "/v1/clusters" },
          headers: { "x-request-id": "req-details-test" },
        }),
        getResponse: () => reply,
      }),
    } as never);
    return { status, error: body.error };
  }

  it("forwards sanitized valid ErrorDetail entries from non-ControlPlaneError coded errors and drops malformed entries", () => {
    const repoError = Object.assign(new Error("Validation failed for cluster."), {
      code: "VALIDATION_ERROR",
      details: [
        {
          field: "wireguardListenPort",
          reason: "invalid_wireguard_port",
          message: "Port must be between 1024 and 65535 (checked /etc/hosting-panel/wg.conf).",
        },
        {
          field: "secretVal",
          reason: "value_too_long",
          message: "Secret exceeded environment limit",
          limit: "environment",
        },
        {
          field: "badLimit",
          reason: "invalid",
          message: "Invalid limit value should be stripped cleanly",
          limit: "not-a-real-limit",
        },
        null,
        { field: "missingMsg" },
        { message: "   " },
      ],
    });

    const answer = runFilter(repoError);
    expect(answer.status).toBe(400);
    expect(answer.error.code).toBe("VALIDATION_ERROR");
    expect(answer.error.details).toEqual([
      {
        field: "wireguardListenPort",
        reason: "invalid_wireguard_port",
        message: "Port must be between 1024 and 65535 (checked [REDACTED_PATH]).",
      },
      {
        field: "secretVal",
        reason: "value_too_long",
        message: "Secret exceeded environment limit",
        limit: "environment",
      },
      {
        field: "badLimit",
        reason: "invalid",
        message: "Invalid limit value should be stripped cleanly",
      },
    ]);
  });

  it("does NOT forward details when UNAUTHENTICATED or IPC nonce refusal overrides the error", () => {
    const authErr = new HostAgentIpcClientError(
      "UNAUTHENTICATED",
      401,
      "Bad signature",
      false,
      false,
      [{ field: "signature", message: "internal detail", reason: "sig_mismatch" }],
    );
    const authAnswer = runFilter(authErr);
    expect(authAnswer.status).toBe(503);
    expect(authAnswer.error.code).toBe("HOST_AGENT_UNAVAILABLE");
    expect(authAnswer.error.details).toEqual([]);

    const nonceErr = new HostAgentIpcClientError(
      "IDEMPOTENCY_CONFLICT",
      409,
      "Replayed IPC nonce rejected",
      false,
      false,
      [{ message: "Replayed IPC nonce rejected", reason: IPC_NONCE_REFUSED_REASON }],
    );
    const nonceAnswer = runFilter(nonceErr);
    expect(nonceAnswer.status).toBe(503);
    expect(nonceAnswer.error.code).toBe("HOST_AGENT_UNAVAILABLE");
    expect(nonceAnswer.error.details).toEqual([]);
  });

  it("maps Zod custom params.reason (wireguard_endpoint_invalid) into details[0].reason", () => {
    const schema = z.object({ wireguardEndpoint: WireguardEndpointSchema });
    const parsed = schema.safeParse({ wireguardEndpoint: "10.0.0.5:51820" });
    expect(parsed.success).toBe(false);
    if (parsed.success) {
      return;
    }

    const answer = runFilter(parsed.error);
    expect(answer.status).toBe(400);
    expect(answer.error.code).toBe("VALIDATION_ERROR");
    expect(answer.error.details).toHaveLength(1);
    expect(answer.error.details[0]).toMatchObject({
      field: "wireguardEndpoint",
      reason: "wireguard_endpoint_invalid",
    });
  });
});

describe("Wave 3A Unit & Integration — Edge DNS Failover NAT & Public IPv4 Safety", () => {
  function edgeCandidate(
    overrides: Partial<EdgeFailoverCandidateNode> & { readonly id: string },
  ): EdgeFailoverCandidateNode {
    return {
      id: overrides.id,
      hostname: overrides.hostname ?? `${overrides.id}.example.test`,
      ipv4Address: overrides.ipv4Address ?? "198.51.100.10",
      networkExposure: overrides.networkExposure,
      privateIpv4: overrides.privateIpv4,
      publicIpv4: overrides.publicIpv4,
      status: overrides.status ?? "ready",
      enrollmentStatus: overrides.enrollmentStatus ?? "enrolled",
      transportMode: overrides.transportMode ?? "remote-outbound",
      faultDomainId: overrides.faultDomainId !== undefined ? overrides.faultDomainId : "fd_a",
      tunnelConnected: overrides.tunnelConnected ?? true,
    };
  }

  it("resolvePublicEdgeIpv4 and evaluateEdgeFailoverPlan reject RFC1918, CGNAT, loopback, link-local, and nat-outbound while using publicIpv4 on nat-port-forwarded Edge nodes", () => {
    const rejectedNodes: EdgeFailoverCandidateNode[] = [
      edgeCandidate({ id: "e_rfc10", ipv4Address: "10.0.0.10", networkExposure: "public-direct" }),
      edgeCandidate({
        id: "e_rfc172",
        ipv4Address: "172.16.5.10",
        networkExposure: "public-direct",
      }),
      edgeCandidate({
        id: "e_rfc192",
        ipv4Address: "192.168.1.10",
        networkExposure: "public-direct",
      }),
      edgeCandidate({
        id: "e_cgnat",
        ipv4Address: "100.64.2.10",
        networkExposure: "public-direct",
      }),
      edgeCandidate({
        id: "e_loopback",
        ipv4Address: "127.0.0.1",
        networkExposure: "public-direct",
      }),
      edgeCandidate({
        id: "e_linklocal",
        ipv4Address: "169.254.1.10",
        networkExposure: "public-direct",
      }),
      edgeCandidate({
        id: "e_nat_out",
        ipv4Address: "203.0.113.99",
        publicIpv4: "203.0.113.99",
        networkExposure: "nat-outbound",
      }),
      edgeCandidate({
        id: "e_nat_fwd_missing_pub",
        ipv4Address: "203.0.113.88",
        publicIpv4: null,
        networkExposure: "nat-port-forwarded",
      }),
      edgeCandidate({
        id: "e_nat_fwd_private_pub",
        ipv4Address: "192.168.1.50",
        publicIpv4: "100.64.10.10",
        networkExposure: "nat-port-forwarded",
      }),
    ];

    for (const node of rejectedNodes) {
      expect(resolvePublicEdgeIpv4(node), node.id).toBeNull();
    }

    const publicDirect = edgeCandidate({
      id: "e_pub",
      hostname: "edge-pub.example.test",
      ipv4Address: "198.51.100.10",
      networkExposure: "public-direct",
      faultDomainId: "fd_hetzner",
    });
    const natPortForwarded = edgeCandidate({
      id: "e_nat_fwd",
      hostname: "edge-fwd.example.test",
      ipv4Address: "192.168.1.40",
      privateIpv4: "192.168.1.40",
      publicIpv4: "203.0.113.40",
      networkExposure: "nat-port-forwarded",
      faultDomainId: "fd_homelab",
    });

    expect(resolvePublicEdgeIpv4(publicDirect)).toBe("198.51.100.10");
    expect(resolvePublicEdgeIpv4(natPortForwarded)).toBe("203.0.113.40");

    const multi = evaluateEdgeFailoverPlan({
      mode: "managed-multi-a",
      ttlSeconds: 30,
      edgeNodes: [...rejectedNodes, publicDirect, natPortForwarded],
    });
    expect(multi.activeIps).toEqual(["198.51.100.10", "203.0.113.40"]);
    expect(multi.healthyEdgeCount).toBe(2);
    expect(multi.distinctFaultDomains).toBe(2);
    expect(multi.healthStatus).toBe("healthy");

    // static-single-a picks nat-port-forwarded's publicIpv4 (not its RFC1918 ipv4Address)
    const single = evaluateEdgeFailoverPlan({
      mode: "static-single-a",
      ttlSeconds: 30,
      edgeNodes: [natPortForwarded],
    });
    expect(single.activeIps).toEqual(["203.0.113.40"]);
    expect(single.healthyEdgeCount).toBe(1);
    expect(single.healthStatus).toBe("healthy");

    // Only private/nat-outbound nodes => down with empty activeIps
    const down = evaluateEdgeFailoverPlan({
      mode: "managed-multi-a",
      ttlSeconds: 30,
      edgeNodes: rejectedNodes,
    });
    expect(down.activeIps).toEqual([]);
    expect(down.healthyEdgeCount).toBe(0);
    expect(down.healthStatus).toBe("down");
  });

  it("EdgeDnsFailoverService passes networkExposure/publicIpv4 from listEdgeNodes and never publishes private IPs in DNS or NS glue", async () => {
    const dbClient = createDatabaseClient({ mode: "pglite" });
    await dbClient.migrate();
    await seedPhase1Dataset(dbClient.db);

    try {
      const cluster = await createCluster(dbClient.db, {
        name: "NAT Edge Cluster",
        slug: "nat-edge-cluster",
        wireguardCidr: "10.220.0.0/24",
      });
      const fdA = await createFaultDomain(dbClient.db, {
        clusterId: cluster.id,
        name: "Cloud A",
        slug: "cloud-a",
      });
      const fdB = await createFaultDomain(dbClient.db, {
        clusterId: cluster.id,
        name: "Home Forwarded",
        slug: "home-fwd",
      });

      // Local CP edge (public-direct)
      await dbClient.db
        .update(hosts)
        .set({
          clusterId: cluster.id,
          faultDomainId: fdA.id,
          nodeRoles: ["control-plane", "edge"],
          ipv4Address: "198.51.100.11",
          networkExposure: "public-direct",
          publicIpv4: null,
          status: "ready",
        })
        .where(eq(hosts.id, DEMO_IDS.hosts.acme));

      // Remote Edge 2: nat-port-forwarded with RFC1918 LAN IP + publicIpv4
      const enrFwd = await createNodeEnrollment(dbClient.db, {
        clusterId: cluster.id,
        faultDomainId: fdB.id,
        label: "edge-nat-fwd",
        intendedRoles: ["edge"],
        createdByUserId: DEMO_IDS.users.infra,
      });
      const fwdEdge = await consumeNodeEnrollmentTransactional(dbClient.db, {
        token: enrFwd.enrollmentToken,
        hostname: "edge-fwd.example.test",
        ipv4Address: "192.168.100.20",
        networkExposure: "nat-port-forwarded",
        privateIpv4: "192.168.100.20",
        publicIpv4: "203.0.113.21",
        wireguardPublicKey: WG_KEY_NAT_FWD,
        ipcEd25519PublicKey: generateEd25519PubPem(),
        totalCpuMilli: 4000,
        totalMemoryBytes: "8589934592",
        totalStorageBytes: "53687091200",
      });

      // Simulate a misconfigured/forced nat-outbound edge row in DB (cannot be enrolled via API as edge,
      // but DB-level defense-in-depth must still guarantee it never leaks into activeIps)
      const enrNatOut = await createNodeEnrollment(dbClient.db, {
        clusterId: cluster.id,
        faultDomainId: fdB.id,
        label: "edge-nat-out",
        intendedRoles: ["worker"],
        createdByUserId: DEMO_IDS.users.infra,
      });
      const natOutNode = await consumeNodeEnrollmentTransactional(dbClient.db, {
        token: enrNatOut.enrollmentToken,
        hostname: "edge-nat-out.example.test",
        ipv4Address: "100.64.5.10",
        networkExposure: "nat-outbound",
        privateIpv4: "100.64.5.10",
        wireguardPublicKey: WG_KEY_NAT_OUT,
        ipcEd25519PublicKey: generateEd25519PubPem(),
        totalCpuMilli: 4000,
        totalMemoryBytes: "8589934592",
        totalStorageBytes: "53687091200",
      });
      await dbClient.db
        .update(hosts)
        .set({ nodeRoles: ["edge", "worker"] })
        .where(eq(hosts.id, natOutNode.host.id));

      const fakeRouter = {
        isTunnelConnected: () => true,
      } as unknown as NodeRouterService;

      const synced: Array<{ hostname: string; ips: string[] }> = [];
      const service = new EdgeDnsFailoverService(dbClient, fakeRouter, {
        async syncARecords(hostname, ips) {
          synced.push({ hostname, ips: [...ips] });
          return { providerRecordIds: Object.fromEntries(ips.map((ip, i) => [ip, `r_${String(i)}`])) };
        },
      });

      const dto = await service.upsertRecord({
        clusterId: cluster.id,
        organizationId: DEMO_IDS.organizations.acme,
        hostname: "app.nat-edge.example.test",
        mode: "managed-multi-a",
        ttlSeconds: 30,
      });

      expect(dto.activeIps).toEqual(["198.51.100.11", "203.0.113.21"]);
      expect(dto.healthyEdgeCount).toBe(2);
      expect(dto.distinctFaultDomains).toBe(2);
      expect(dto.healthStatus).toBe("healthy");
      expect(synced.at(-1)).toEqual({
        hostname: "app.nat-edge.example.test",
        ips: ["198.51.100.11", "203.0.113.21"],
      });

      const zone = await service.renderClusterZone(cluster.id);
      expect(zone.zoneText).toContain("198.51.100.11");
      expect(zone.zoneText).toContain("203.0.113.21");
      expect(zone.zoneText).not.toContain("192.168.100.20");
      expect(zone.zoneText).not.toContain("100.64.5.10");

      // Double check fwdEdge id wasn't unused
      expect(fwdEdge.host.id).toBeTruthy();
    } finally {
      await dbClient.close();
    }
  });

  it("renderAuthoritativeZoneFile strips legacy RFC1918, CGNAT, and loopback activeIps while keeping public IPs", () => {
    const zone = renderAuthoritativeZoneFile({
      zoneOrigin: "example.test",
      nsHostnames: ["ns1.example.test", "ns2.example.test"],
      records: [
        {
          hostname: "mixed.example.test",
          ttlSeconds: 30,
          activeIps: [
            "10.0.0.10",
            "172.16.0.10",
            "192.168.1.10",
            "100.64.0.10",
            "127.0.0.1",
            "169.254.1.10",
            "198.51.100.10",
            "203.0.113.20",
          ],
        },
        {
          hostname: "only-private.example.test",
          ttlSeconds: 30,
          activeIps: ["10.0.0.1", "100.64.5.5", "192.168.0.1"],
        },
      ],
      serial: 2026121801,
    });

    expect(zone).toContain("mixed.example.test. 30 IN A 198.51.100.10");
    expect(zone).toContain("mixed.example.test. 30 IN A 203.0.113.20");
    expect(zone).not.toContain("10.0.0.10");
    expect(zone).not.toContain("172.16.0.10");
    expect(zone).not.toContain("192.168.1.10");
    expect(zone).not.toContain("100.64.0.10");
    expect(zone).not.toContain("127.0.0.1");
    expect(zone).not.toContain("169.254.1.10");
    expect(zone).toContain("; only-private.example.test. has no healthy Edge IPv4 addresses");
    expect(zone).not.toContain("10.0.0.1");
    expect(zone).not.toContain("100.64.5.5");
  });
});
