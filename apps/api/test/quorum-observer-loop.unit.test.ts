import type { WireguardPeersProbeResult } from "@hosting-panel/contracts";
import {
  clusters,
  createDatabaseClient,
  eq,
  faultDomains,
  hosts,
  nodeObserverReports,
  platformInstallations,
  type DatabaseClient,
} from "@hosting-panel/database";
import type { HostAgentPort } from "@hosting-panel/host-agent-contracts";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { QuorumFailoverService } from "../src/ha/quorum-failover.service.js";
import {
  DEFAULT_QUORUM_OBSERVER_INTERVAL_MS,
  DEFAULT_WG_HANDSHAKE_FRESH_SECONDS,
  QuorumObserverLoopService,
} from "../src/ha/quorum-observer-loop.service.js";
import {
  TunnelHostAgentAdapter,
  type NodeRouterService,
} from "../src/nodes/node-router.service.js";
import type { NodeTunnelHubService } from "../src/nodes/node-tunnel-hub.service.js";
import type { ControlPlaneLeaderService } from "../src/runtime/control-plane-leader.service.js";
import type { ControlPlaneRuntimeConfig } from "../src/tokens.js";

const WG_PUB_WITNESS = Buffer.alloc(32, 1).toString("base64");
const WG_PUB_PEER_A = Buffer.alloc(32, 2).toString("base64");
const WG_PUB_PEER_B = Buffer.alloc(32, 3).toString("base64");

const RUNTIME_CONFIG: ControlPlaneRuntimeConfig = {
  oidcIssuer: "https://issuer.example.test",
  oidcAudience: "hosting-panel-test",
  enableDevOidc: false,
  runtimeBackend: "linux-systemd",
  secretsMasterKey: Buffer.alloc(32, 9),
  jwtSigningKeyPem: null,
  autoProcessOutbox: false,
};

const T0 = new Date("2026-12-19T12:00:00.000Z");
const T0_SEC = Math.floor(T0.getTime() / 1000);

describe("QuorumObserverLoopService & TunnelHostAgentAdapter WireGuard probe", () => {
  let dbClient: DatabaseClient;
  let quorumFailover: QuorumFailoverService;
  const db = () => dbClient.db;

  beforeAll(async () => {
    dbClient = createDatabaseClient({ mode: "pglite" });
    await dbClient.migrate();
    quorumFailover = new QuorumFailoverService(dbClient, RUNTIME_CONFIG);

    await db().insert(platformInstallations).values({ id: "pin_qol", name: "QOL Test" });
    await db().insert(clusters).values([
      { id: "cls_qol", name: "QOL Cluster", slug: "qol-cluster" },
      { id: "cls_qol_single_fd", name: "Single FD Cluster", slug: "qol-single-fd" },
      { id: "cls_qol_remote_only", name: "Remote Only Cluster", slug: "qol-remote-only" },
    ]);
    await db().insert(faultDomains).values([
      { id: "fd_qol_1", clusterId: "cls_qol", name: "az-1", slug: "az-1" },
      { id: "fd_qol_2", clusterId: "cls_qol", name: "az-2", slug: "az-2" },
      { id: "fd_qol_3", clusterId: "cls_qol", name: "az-3", slug: "az-3" },
      { id: "fd_sfd_1", clusterId: "cls_qol_single_fd", name: "az-only", slug: "az-only" },
      { id: "fd_ro_1", clusterId: "cls_qol_remote_only", name: "az-r1", slug: "az-r1" },
      { id: "fd_ro_2", clusterId: "cls_qol_remote_only", name: "az-r2", slug: "az-r2" },
      { id: "fd_ro_3", clusterId: "cls_qol_remote_only", name: "az-r3", slug: "az-r3" },
    ]);
  });

  beforeEach(async () => {
    await db().delete(nodeObserverReports);
    await db().delete(hosts);
  });

  afterAll(async () => {
    await dbClient.close();
  });

  async function seedThreeNodeCluster(): Promise<void> {
    await db().insert(hosts).values([
      {
        id: "hst_witness",
        platformInstallationId: "pin_qol",
        clusterId: "cls_qol",
        faultDomainId: "fd_qol_1",
        name: "witness",
        hostname: "witness.test",
        ipv4Address: "203.0.113.10",
        status: "ready",
        enrollmentStatus: "enrolled",
        transportMode: "local-uds",
        nodeRoles: ["control-plane"],
        wireguardPublicKey: WG_PUB_WITNESS,
        totalCpuMilli: 4000,
        totalMemoryBytes: "4294967296",
        totalStorageBytes: "53687091200",
      },
      {
        id: "hst_peer_a",
        platformInstallationId: "pin_qol",
        clusterId: "cls_qol",
        faultDomainId: "fd_qol_2",
        name: "peer-a",
        hostname: "peer-a.test",
        ipv4Address: "203.0.113.11",
        status: "ready",
        enrollmentStatus: "enrolled",
        transportMode: "remote-outbound",
        nodeRoles: ["worker"],
        wireguardPublicKey: WG_PUB_PEER_A,
        totalCpuMilli: 4000,
        totalMemoryBytes: "4294967296",
        totalStorageBytes: "53687091200",
      },
      {
        id: "hst_peer_b",
        platformInstallationId: "pin_qol",
        clusterId: "cls_qol",
        faultDomainId: "fd_qol_3",
        name: "peer-b",
        hostname: "peer-b.test",
        ipv4Address: "203.0.113.12",
        status: "ready",
        enrollmentStatus: "enrolled",
        transportMode: "remote-outbound",
        nodeRoles: ["worker", "edge"],
        wireguardPublicKey: WG_PUB_PEER_B,
        totalCpuMilli: 4000,
        totalMemoryBytes: "4294967296",
        totalStorageBytes: "53687091200",
      },
    ]);
  }

  function makeRouter(options: {
    tunnelConnected: (hostId: string, component?: string) => boolean;
    probes: Record<string, () => Promise<WireguardPeersProbeResult>>;
  }): NodeRouterService {
    return {
      isTunnelConnected: vi.fn(options.tunnelConnected),
      getHostAgentForHost: vi.fn(async (hostId: string): Promise<HostAgentPort> => {
        const probeFn = options.probes[hostId];
        return {
          isRuntimeAvailable: true,
          ...(probeFn ? { probeWireguardPeers: vi.fn(probeFn) } : {}),
        } as unknown as HostAgentPort;
      }),
    } as unknown as NodeRouterService;
  }

  function makeProbe(
    now: Date,
    peers: ReadonlyArray<{ publicKey: string; latestHandshakeEpoch: number }>,
  ): WireguardPeersProbeResult {
    return {
      available: true,
      interfaceName: "hp-wg0",
      sampledAt: now.toISOString(),
      peers: peers.map((peer) => ({
        publicKey: peer.publicKey,
        endpoint: null,
        allowedIps: ["10.200.0.1/32"],
        latestHandshakeEpoch: peer.latestHandshakeEpoch,
        rxBytes: 100,
        txBytes: 100,
      })),
    };
  }

  it("records healthy Witness tunnel and remote peer WireGuard reports with zero failovers and skips local-uds witness as probe/failover target", async () => {
    expect(DEFAULT_WG_HANDSHAKE_FRESH_SECONDS).toBe(90);
    await seedThreeNodeCluster();
    const evalSpy = vi.spyOn(quorumFailover, "evaluateAndExecuteNodeFailover");
    try {
      const router = makeRouter({
        tunnelConnected: () => true,
        probes: {
          hst_peer_a: async () =>
            makeProbe(T0, [
              { publicKey: WG_PUB_WITNESS, latestHandshakeEpoch: T0_SEC - 30 },
              { publicKey: WG_PUB_PEER_B, latestHandshakeEpoch: T0_SEC - 60 },
            ]),
          hst_peer_b: async () =>
            makeProbe(T0, [
              { publicKey: WG_PUB_WITNESS, latestHandshakeEpoch: T0_SEC - 30 },
              { publicKey: WG_PUB_PEER_A, latestHandshakeEpoch: T0_SEC - DEFAULT_WG_HANDSHAKE_FRESH_SECONDS },
            ]),
        },
      });

      const loop = new QuorumObserverLoopService(dbClient, quorumFailover, router);
      const result = await loop.tick(T0);

      // Witness -> A, B (2) + Peer A WG -> B (1) + Peer B WG -> A (1) = 4 (local-uds witness skipped as WG target)
      expect(result).toEqual({ reportsRecorded: 4, failoversExecuted: 0, errors: 0 });
      const reports = await db().select().from(nodeObserverReports);
      expect(reports).toHaveLength(4);
      expect(reports.every((report) => report.observedStatus === "healthy")).toBe(true);
      expect(reports.some((report) => report.targetHostId === "hst_witness")).toBe(false);
      // Control Plane local-uds host is never evaluated for self-failover.
      expect(evalSpy.mock.calls.map(([input]) => input.targetHostId)).not.toContain("hst_witness");
      const [peerA] = await db().select().from(hosts).where(eq(hosts.id, "hst_peer_a"));
      expect(peerA?.status).toBe("ready");
    } finally {
      evalSpy.mockRestore();
    }
  });

  it("executes failover only after Witness AND Peer B report Peer A unreachable past the 90s handshake window and 35s grace window", async () => {
    await seedThreeNodeCluster();
    const router = makeRouter({
      tunnelConnected: (hostId, component) => {
        if (hostId === "hst_peer_a") {
          // Only one component connected must still count as unreachable for worker role.
          return component === "host-agent";
        }
        return true;
      },
      probes: {
        hst_peer_b: async () =>
          makeProbe(T0, [
            { publicKey: WG_PUB_WITNESS, latestHandshakeEpoch: T0_SEC - 10 },
            { publicKey: WG_PUB_PEER_A, latestHandshakeEpoch: T0_SEC - 91 },
          ]),
      },
    });

    const loop = new QuorumObserverLoopService(dbClient, quorumFailover, router);

    const first = await loop.tick(T0);
    // Witness -> A, B (2) + Peer B WG -> A (1) = 3 (local-uds witness skipped as WG target)
    expect(first).toEqual({ reportsRecorded: 3, failoversExecuted: 0, errors: 0 });
    expect((await db().select().from(hosts).where(eq(hosts.id, "hst_peer_a")))[0]?.status).toBe("ready");

    // 20s elapsed: still within 35s quorum grace window.
    const withinGrace = await loop.tick(new Date(T0.getTime() + 20_000));
    expect(withinGrace.failoversExecuted).toBe(0);

    // 36s elapsed: grace window elapsed in 2 distinct fault domains (fd_qol_1 & fd_qol_3).
    const pastGrace = await loop.tick(new Date(T0.getTime() + 36_000));
    expect(pastGrace.failoversExecuted).toBe(1);
    expect((await db().select().from(hosts).where(eq(hosts.id, "hst_peer_a")))[0]?.status).toBe("offline");
  });

  it("rejects failover via anti-flapping guard when Peer B still sees a fresh WireGuard handshake", async () => {
    await seedThreeNodeCluster();
    const router = makeRouter({
      tunnelConnected: (hostId) => hostId !== "hst_peer_a",
      probes: {
        hst_peer_b: async () =>
          makeProbe(T0, [
            { publicKey: WG_PUB_WITNESS, latestHandshakeEpoch: T0_SEC - 15 },
            { publicKey: WG_PUB_PEER_A, latestHandshakeEpoch: T0_SEC - 10 },
          ]),
      },
    });

    const loop = new QuorumObserverLoopService(dbClient, quorumFailover, router);
    await loop.tick(T0);
    const later = await loop.tick(new Date(T0.getTime() + 60_000));
    expect(later.failoversExecuted).toBe(0);
    expect((await db().select().from(hosts).where(eq(hosts.id, "hst_peer_a")))[0]?.status).toBe("ready");
  });

  it("skips single fault domain clusters and tolerates per-peer probe errors", async () => {
    await db().insert(hosts).values([
      {
        id: "hst_sfd_1",
        platformInstallationId: "pin_qol",
        clusterId: "cls_qol_single_fd",
        faultDomainId: "fd_sfd_1",
        name: "sfd-1",
        hostname: "sfd-1.test",
        ipv4Address: "203.0.113.20",
        status: "ready",
        enrollmentStatus: "enrolled",
        transportMode: "local-uds",
        totalCpuMilli: 4000,
        totalMemoryBytes: "4294967296",
        totalStorageBytes: "53687091200",
      },
      {
        id: "hst_sfd_2",
        platformInstallationId: "pin_qol",
        clusterId: "cls_qol_single_fd",
        faultDomainId: "fd_sfd_1",
        name: "sfd-2",
        hostname: "sfd-2.test",
        ipv4Address: "203.0.113.21",
        status: "ready",
        enrollmentStatus: "enrolled",
        transportMode: "remote-outbound",
        totalCpuMilli: 4000,
        totalMemoryBytes: "4294967296",
        totalStorageBytes: "53687091200",
      },
    ]);

    const singleFdRouter = makeRouter({ tunnelConnected: () => false, probes: {} });
    const singleFdLoop = new QuorumObserverLoopService(dbClient, quorumFailover, singleFdRouter);
    expect(await singleFdLoop.tick(T0)).toEqual({
      reportsRecorded: 0,
      failoversExecuted: 0,
      errors: 0,
    });
    expect(await db().select().from(nodeObserverReports)).toHaveLength(0);

    // Three-node cluster where Peer A's probe throws: Peer B still runs cleanly.
    await seedThreeNodeCluster();
    const flakyRouter = makeRouter({
      tunnelConnected: () => true,
      probes: {
        hst_peer_a: async () => {
          throw new Error("probe timeout");
        },
        hst_peer_b: async () =>
          makeProbe(T0, [
            { publicKey: WG_PUB_WITNESS, latestHandshakeEpoch: T0_SEC - 10 },
            { publicKey: WG_PUB_PEER_A, latestHandshakeEpoch: T0_SEC - 10 },
          ]),
      },
    });
    const flakyLoop = new QuorumObserverLoopService(dbClient, quorumFailover, flakyRouter);
    expect(await flakyLoop.tick(T0)).toEqual({
      reportsRecorded: 3,
      failoversExecuted: 0,
      errors: 1,
    });
  });

  it("skips unpeered nat-outbound targets absent from probe.peers and cold-mesh epoch 0 peers", async () => {
    await seedThreeNodeCluster();
    const router = makeRouter({
      tunnelConnected: () => true,
      probes: {
        hst_peer_a: async () =>
          // Cold mesh: zero active handshakes anywhere on observer -> do not report Peer B unreachable.
          makeProbe(T0, [
            { publicKey: WG_PUB_PEER_B, latestHandshakeEpoch: 0 },
          ]),
        hst_peer_b: async () =>
          // Unpeered target: Peer A absent from WireGuard peer table -> skip instead of marking unreachable.
          makeProbe(T0, [
            { publicKey: WG_PUB_WITNESS, latestHandshakeEpoch: T0_SEC - 15 },
          ]),
      },
    });

    const loop = new QuorumObserverLoopService(dbClient, quorumFailover, router);
    const result = await loop.tick(T0);

    // Only the 2 Witness tunnel observations are recorded; both WG peer observations were skipped.
    expect(result).toEqual({ reportsRecorded: 2, failoversExecuted: 0, errors: 0 });
    const reports = await db().select().from(nodeObserverReports);
    expect(reports).toHaveLength(2);
    expect(reports.every((report) => report.observerHostId === "hst_witness")).toBe(true);
    expect(reports.every((report) => report.observedStatus === "healthy")).toBe(true);
  });

  it("uses WireGuard probes from healthy observers when a cluster has no local-uds witness", async () => {
    await db().insert(hosts).values([
      {
        id: "hst_ro_1",
        platformInstallationId: "pin_qol",
        clusterId: "cls_qol_remote_only",
        faultDomainId: "fd_ro_1",
        name: "ro-1",
        hostname: "ro-1.test",
        ipv4Address: "203.0.113.30",
        status: "ready",
        enrollmentStatus: "enrolled",
        transportMode: "remote-outbound",
        nodeRoles: ["worker"],
        wireguardPublicKey: WG_PUB_WITNESS,
        totalCpuMilli: 4000,
        totalMemoryBytes: "4294967296",
        totalStorageBytes: "53687091200",
      },
      {
        id: "hst_ro_2",
        platformInstallationId: "pin_qol",
        clusterId: "cls_qol_remote_only",
        faultDomainId: "fd_ro_2",
        name: "ro-2",
        hostname: "ro-2.test",
        ipv4Address: "203.0.113.31",
        status: "ready",
        enrollmentStatus: "enrolled",
        transportMode: "remote-outbound",
        nodeRoles: ["worker"],
        wireguardPublicKey: WG_PUB_PEER_A,
        totalCpuMilli: 4000,
        totalMemoryBytes: "4294967296",
        totalStorageBytes: "53687091200",
      },
      {
        id: "hst_ro_3",
        platformInstallationId: "pin_qol",
        clusterId: "cls_qol_remote_only",
        faultDomainId: "fd_ro_3",
        name: "ro-3",
        hostname: "ro-3.test",
        ipv4Address: "203.0.113.32",
        status: "ready",
        enrollmentStatus: "enrolled",
        transportMode: "remote-outbound",
        nodeRoles: ["worker"],
        wireguardPublicKey: WG_PUB_PEER_B,
        totalCpuMilli: 4000,
        totalMemoryBytes: "4294967296",
        totalStorageBytes: "53687091200",
      },
    ]);

    const router = makeRouter({
      tunnelConnected: (hostId) => hostId !== "hst_ro_3",
      probes: {
        hst_ro_1: async () =>
          makeProbe(T0, [
            { publicKey: WG_PUB_PEER_A, latestHandshakeEpoch: T0_SEC - 10 },
            { publicKey: WG_PUB_PEER_B, latestHandshakeEpoch: 0 },
          ]),
        hst_ro_2: async () =>
          makeProbe(T0, [
            { publicKey: WG_PUB_WITNESS, latestHandshakeEpoch: T0_SEC - 10 },
            { publicKey: WG_PUB_PEER_B, latestHandshakeEpoch: 0 },
          ]),
      },
    });
    const loop = new QuorumObserverLoopService(dbClient, quorumFailover, router);
    const first = await loop.tick(T0);
    expect(first).toEqual({ reportsRecorded: 4, failoversExecuted: 0, errors: 0 });
    const afterGrace = await loop.tick(new Date(T0.getTime() + 36_000));
    expect(afterGrace.failoversExecuted).toBe(1);
    expect((await db().select().from(hosts).where(eq(hosts.id, "hst_ro_3")))[0]?.status).toBe("offline");
  });

  it("manages startBackgroundLoop / stop lifecycle cleanly with leader election and runs TunnelHostAgentAdapter.probeWireguardPeers", async () => {
    expect(DEFAULT_QUORUM_OBSERVER_INTERVAL_MS).toBe(10_000);
    await seedThreeNodeCluster();

    const router = makeRouter({ tunnelConnected: () => true, probes: {} });
    const runIfLeader = vi.fn(
      async <T>(_leaseKey: string, _ttlMs: number, fn: () => Promise<T>): Promise<T | undefined> =>
        fn(),
    );
    const leader = { isEnabled: () => true, runIfLeader } as unknown as ControlPlaneLeaderService;

    const loop = new QuorumObserverLoopService(dbClient, quorumFailover, router, leader);
    loop.startBackgroundLoop(60_000);
    await new Promise((resolve) => setTimeout(resolve, 25));
    await loop.stop();

    expect(runIfLeader).toHaveBeenCalledWith(
      "loop:quorum-observer",
      expect.any(Number),
      expect.any(Function),
    );
    expect((await db().select().from(nodeObserverReports)).length).toBe(2);

    expect(await loop.tick(T0)).toEqual({ reportsRecorded: 0, failoversExecuted: 0, errors: 0 });
    loop.startBackgroundLoop(10);
    await loop.onModuleDestroy();
    expect(runIfLeader).toHaveBeenCalledTimes(1);

    const probePayload = makeProbe(T0, [
      { publicKey: WG_PUB_PEER_A, latestHandshakeEpoch: T0_SEC - 5 },
    ]);
    const invokeRpc = vi.fn(async () => ({
      statusCode: 200,
      headers: {},
      bodyBuffer: Buffer.from(JSON.stringify({ data: probePayload })),
    }));
    const adapter = new TunnelHostAgentAdapter("hst_peer_b", {
      isConnected: () => true,
      invokeRpc,
    } as unknown as NodeTunnelHubService);

    await expect(adapter.probeWireguardPeers()).resolves.toEqual(probePayload);
    expect(invokeRpc).toHaveBeenCalledWith(
      expect.objectContaining({
        hostId: "hst_peer_b",
        component: "host-agent",
        method: "GET",
        pathWithQuery: "/v1/wireguard/peers",
        readOnly: true,
        timeoutMs: 8_000,
      }),
    );
  });
});
