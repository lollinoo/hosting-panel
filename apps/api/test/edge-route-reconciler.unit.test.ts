import {
  EDGE_ROUTE_KEY_PATTERN,
  type EdgeRouteListIpcResult,
  type EdgeRouteRemoveIpcResult,
  type EdgeRouteUpsertIpcRequest,
  type EdgeRouteUpsertIpcResult,
} from "@hosting-panel/contracts";
import {
  DEMO_IDS,
  WORDPRESS_TEMPLATE_ID,
  allocateHostUpstreamPort,
  appStackComponents,
  appStackDomains,
  appStacks,
  appTemplateVersions,
  appTemplates,
  clusters,
  createDatabaseClient,
  domains,
  ensureWordpressTemplate,
  eq,
  hostAllocations,
  hosts,
  replaceSiteReplicas,
  seedPhase1Dataset,
  serviceInstances,
  sites,
  type DatabaseClient,
} from "@hosting-panel/database";
import { InMemoryDockerSimulatorAdapter } from "@hosting-panel/docker-executor";
import type { DockerExecutorPort } from "@hosting-panel/executor-contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  EdgeRouteReconcilerService,
  buildAppStackEdgeRouteKey,
  buildSiteEdgeRouteKey,
  resolveAcmeControlPlaneUpstreamUrlForEdge,
  type EdgeRouteReconcilerOptions,
} from "../src/edge/edge-route-reconciler.service.js";
import {
  createControlPlaneApp,
  parseStrictAcmeHttp01PortEnv,
} from "../src/create-app.js";
import type { NodeRouterService } from "../src/nodes/node-router.service.js";
import { ControlPlaneLeaderService } from "../src/runtime/control-plane-leader.service.js";

const CLUSTER_ID = "cls_edge_test";
const CP_HOST_ID = "hst_cp";
const WORKER_NAT_ID = "hst_worker_nat";
const REMOTE_EDGE_ID = "hst_edge_remote";
const NAT_EDGE_ID = "hst_edge_nat_ignored";
const ALLOC_CP_ID = "hal_cp";
const ALLOC_WORKER_ID = "hal_worker_nat";
const SITE_REMOTE_ID = "site_remote_wp";
const SITE_LOCAL_ID = "site_local_wp";
const STACK_REMOTE_ID = "stk_remote_app";
const APP_TPL_ID = "atpl_edge_test";
const APP_TPL_VER_ID = "atv_edge_test_1";

class FakeNodeRouter {
  public readonly executors = new Map<string, DockerExecutorPort>();
  public readonly connectedTunnels = new Set<string>();

  public isTunnelConnected(hostId: string, _component?: string): boolean {
    return this.connectedTunnels.has(hostId);
  }

  public async getExecutorForHost(hostId: string): Promise<DockerExecutorPort> {
    const exec = this.executors.get(hostId);
    if (!exec) {
      throw new Error(`No executor registered for ${hostId}`);
    }
    return exec;
  }
}

describe("EdgeRouteReconcilerService helpers", () => {
  it("builds collision-free deterministic site route keys matching EDGE_ROUTE_KEY_PATTERN", () => {
    const clean = buildSiteEdgeRouteKey("alpha-1");
    expect(clean).toBe("site_alpha-1");
    expect(clean).toMatch(EDGE_ROUTE_KEY_PATTERN);

    const dotted = buildSiteEdgeRouteKey("a.b");
    const underscored = buildSiteEdgeRouteKey("a_b");
    expect(dotted).not.toBe(underscored);
    expect(dotted).toMatch(EDGE_ROUTE_KEY_PATTERN);
    expect(underscored).toMatch(EDGE_ROUTE_KEY_PATTERN);

    const upper = buildSiteEdgeRouteKey("Site_A");
    const lower = buildSiteEdgeRouteKey("site_a");
    expect(upper).not.toBe(lower);
    expect(upper).toMatch(EDGE_ROUTE_KEY_PATTERN);

    const longA = buildSiteEdgeRouteKey(`${"x".repeat(60)}1`);
    const longB = buildSiteEdgeRouteKey(`${"x".repeat(60)}2`);
    expect(longA).not.toBe(longB);
    expect(longA.length).toBeLessThanOrEqual(64);
    expect(longA).toMatch(EDGE_ROUTE_KEY_PATTERN);
    expect(buildSiteEdgeRouteKey(`${"x".repeat(60)}1`)).toBe(longA);
  });

  it("builds collision-free deterministic app stack route keys <= 64 chars", () => {
    const web80 = buildAppStackEdgeRouteKey("stk_abc", "web", 80);
    const web3000 = buildAppStackEdgeRouteKey("stk_abc", "web", 3000);
    const api80 = buildAppStackEdgeRouteKey("stk_abc", "api", 80);
    expect(web80).toMatch(/^app_stk_abc_[0-9a-f]{8}$/);
    expect(web80).toMatch(EDGE_ROUTE_KEY_PATTERN);
    expect(web80).not.toBe(web3000);
    expect(web80).not.toBe(api80);
    expect(buildAppStackEdgeRouteKey("stk_abc", "web", 80)).toBe(web80);

    const veryLong = buildAppStackEdgeRouteKey("stack_".repeat(15), "web", 8080);
    expect(veryLong.length).toBeLessThanOrEqual(64);
    expect(veryLong).toMatch(EDGE_ROUTE_KEY_PATTERN);
  });

  it("resolves ACME Control Plane upstream URLs safely per transport mode", () => {
    expect(
      resolveAcmeControlPlaneUpstreamUrlForEdge(
        { transportMode: "local-uds" },
        "10.100.0.0/24",
        {
          internalBindHost: "172.17.0.1",
          acmeControlPlaneUrl: "http://10.100.0.1:4999",
          wireguardBindHost: "10.100.0.1",
          apiPort: 4000,
          acmePort: 4001,
        },
      ),
    ).toBe("http://172.17.0.1:4000");

    expect(
      resolveAcmeControlPlaneUpstreamUrlForEdge(
        { transportMode: "local-uds" },
        "10.100.0.0/24",
        {
          internalBindHost: "127.0.0.1",
          acmeControlPlaneUrl: "https://10.100.0.9:4443",
          wireguardBindHost: "10.100.0.1",
          apiPort: 4000,
          acmePort: 4001,
        },
      ),
    ).toBe("https://10.100.0.9:4443");

    expect(
      resolveAcmeControlPlaneUpstreamUrlForEdge(
        { transportMode: "local-uds" },
        "10.100.0.0/24",
        {
          internalBindHost: "8.8.8.8",
          acmeControlPlaneUrl: "http://10.100.0.1:4000/bad-path",
          wireguardBindHost: "100.64.0.1",
          apiPort: 4000,
          acmePort: 4001,
        },
      ),
    ).toBe("http://100.64.0.1:4001");

    expect(
      resolveAcmeControlPlaneUpstreamUrlForEdge(
        { transportMode: "remote-outbound" },
        "10.100.0.0/24",
        {
          internalBindHost: "172.17.0.1",
          acmeControlPlaneUrl: null,
          wireguardBindHost: null,
          apiPort: 4000,
          acmePort: 4000,
        },
      ),
    ).toBeNull();

    expect(
      resolveAcmeControlPlaneUpstreamUrlForEdge(
        { transportMode: "remote-outbound" },
        "10.100.0.0/24",
        {
          internalBindHost: "172.17.0.1",
          acmeControlPlaneUrl: null,
          wireguardBindHost: "10.100.0.1",
          apiPort: 4000,
          acmePort: 4001,
        },
      ),
    ).toBe("http://10.100.0.1:4001");

    expect(
      resolveAcmeControlPlaneUpstreamUrlForEdge(
        { transportMode: "remote-outbound" },
        "10.100.0.0/24",
        {
          internalBindHost: null,
          acmeControlPlaneUrl: "http://203.0.113.1:4000",
          wireguardBindHost: "10.100.0.254",
          apiPort: 4000,
          acmePort: 4005,
        },
      ),
    ).toBe("http://10.100.0.254:4005");

    expect(
      resolveAcmeControlPlaneUpstreamUrlForEdge(
        { transportMode: "remote-outbound" },
        "not-a-cidr",
        {
          internalBindHost: null,
          acmeControlPlaneUrl: "http://127.0.0.1:4000",
          wireguardBindHost: null,
          apiPort: 4000,
          acmePort: 4000,
        },
      ),
    ).toBeNull();
  });

  it("fails fast on invalid HP_ACME_HTTP01_PORT during startup validation", async () => {
    expect(parseStrictAcmeHttp01PortEnv(undefined)).toBeUndefined();
    expect(parseStrictAcmeHttp01PortEnv("   ")).toBeUndefined();
    expect(parseStrictAcmeHttp01PortEnv("4001")).toBe(4001);
    expect(parseStrictAcmeHttp01PortEnv("65535")).toBe(65535);

    for (const badPort of ["0", "65536", "99999", "-1", "abc", "4000.5", "04000"]) {
      expect(() => parseStrictAcmeHttp01PortEnv(badPort), badPort).toThrow(/HP_ACME_HTTP01_PORT/);
    }

    const previous = process.env["HP_ACME_HTTP01_PORT"];
    process.env["HP_ACME_HTTP01_PORT"] = "not-a-port";
    try {
      await expect(createControlPlaneApp({ listen: false })).rejects.toThrow(/HP_ACME_HTTP01_PORT/);
    } finally {
      if (previous === undefined) {
        delete process.env["HP_ACME_HTTP01_PORT"];
      } else {
        process.env["HP_ACME_HTTP01_PORT"] = previous;
      }
    }
  });
});

describe("EdgeRouteReconcilerService", () => {
  let dbClient: DatabaseClient;
  let router: FakeNodeRouter;
  let localSim: InMemoryDockerSimulatorAdapter;
  let remoteEdgeSim: InMemoryDockerSimulatorAdapter;
  let natEdgeSim: InMemoryDockerSimulatorAdapter;
  let reconciler: EdgeRouteReconcilerService;
  let logger: {
    warn: ReturnType<typeof vi.fn<(msg: string) => void>>;
    error: ReturnType<typeof vi.fn<(msg: string) => void>>;
  };

  function createService(
    options?: Partial<EdgeRouteReconcilerOptions>,
    leader?: ControlPlaneLeaderService,
  ): EdgeRouteReconcilerService {
    return new EdgeRouteReconcilerService(
      dbClient,
      router as unknown as NodeRouterService,
      leader,
      {
        internalBindHost: "172.17.0.1",
        apiPort: 4000,
        acmePort: 4000,
        acmeControlPlaneUrl: null,
        wireguardBindHost: "10.100.0.1",
        logger,
        ...options,
      },
    );
  }

  async function seedClusterHosts(options?: {
    includeRemoteWorker?: boolean;
    includeRemoteEdge?: boolean;
    includeNatEdge?: boolean;
  }): Promise<void> {
    await dbClient.db.insert(clusters).values({
      id: CLUSTER_ID,
      name: "Edge Test Cluster",
      slug: "edge-test",
      wireguardCidr: "10.100.0.0/24",
    });

    const hostCapacity = {
      totalCpuMilli: 4000,
      totalMemoryBytes: "8589934592",
      totalStorageBytes: "107374182400",
    };

    await dbClient.db.insert(hosts).values({
      id: CP_HOST_ID,
      platformInstallationId: DEMO_IDS.installation,
      name: "CP Host",
      hostname: "cp.local",
      ipv4Address: "203.0.113.10",
      publicIpv4: "203.0.113.10",
      status: "ready",
      enrollmentStatus: "enrolled",
      transportMode: "local-uds",
      nodeRoles: ["control-plane", "edge", "worker"],
      networkExposure: "public-direct",
      wireguardIp: "10.100.0.1",
      clusterId: CLUSTER_ID,
      ...hostCapacity,
    });

    await dbClient.db.insert(hostAllocations).values({
      id: ALLOC_CP_ID,
      hostId: CP_HOST_ID,
      organizationId: DEMO_IDS.organizations.acme,
      status: "active",
    });

    if (options?.includeRemoteWorker) {
      await dbClient.db.insert(hosts).values({
        id: WORKER_NAT_ID,
        platformInstallationId: DEMO_IDS.installation,
        name: "NAT Worker",
        hostname: "worker-nat.local",
        ipv4Address: "192.168.10.2",
        status: "ready",
        enrollmentStatus: "enrolled",
        transportMode: "remote-outbound",
        nodeRoles: ["worker"],
        networkExposure: "nat-outbound",
        wireguardIp: "10.100.0.2",
        clusterId: CLUSTER_ID,
        ...hostCapacity,
      });
      await dbClient.db.insert(hostAllocations).values({
        id: ALLOC_WORKER_ID,
        hostId: WORKER_NAT_ID,
        organizationId: DEMO_IDS.organizations.acme,
        status: "active",
      });
      router.connectedTunnels.add(WORKER_NAT_ID);
    }

    if (options?.includeRemoteEdge) {
      await dbClient.db.insert(hosts).values({
        id: REMOTE_EDGE_ID,
        platformInstallationId: DEMO_IDS.installation,
        name: "Remote Edge",
        hostname: "edge-remote.local",
        ipv4Address: "203.0.113.20",
        publicIpv4: "203.0.113.20",
        status: "ready",
        enrollmentStatus: "enrolled",
        transportMode: "remote-outbound",
        nodeRoles: ["edge", "worker"],
        networkExposure: "public-direct",
        wireguardIp: "10.100.0.3",
        clusterId: CLUSTER_ID,
        ...hostCapacity,
      });
      router.connectedTunnels.add(REMOTE_EDGE_ID);
    }

    if (options?.includeNatEdge) {
      await dbClient.db.insert(hosts).values({
        id: NAT_EDGE_ID,
        platformInstallationId: DEMO_IDS.installation,
        name: "NAT Edge Ignored",
        hostname: "edge-nat.local",
        ipv4Address: "192.168.10.99",
        status: "ready",
        enrollmentStatus: "enrolled",
        transportMode: "remote-outbound",
        nodeRoles: ["edge"],
        networkExposure: "nat-outbound",
        wireguardIp: "10.100.0.4",
        clusterId: CLUSTER_ID,
        ...hostCapacity,
      });
      router.connectedTunnels.add(NAT_EDGE_ID);
    }
  }

  async function seedSite(input: {
    siteId: string;
    allocationId: string;
    hostId: string;
    hostname: string;
    siteStatus?: "deploying" | "ready" | "degraded" | "stopped" | "maintenance";
    domainStatus?: "pending" | "active" | "failed";
    certStatus?: "none" | "requested" | "active" | "failed";
    certMode?: "acme" | "manual";
    desiredStatus?: "running" | "stopped";
    allocatePort?: boolean;
  }): Promise<number | null> {
    await dbClient.db.insert(sites).values({
      id: input.siteId,
      organizationId: DEMO_IDS.organizations.acme,
      hostAllocationId: input.allocationId,
      name: input.siteId,
      slug: input.siteId.replaceAll("_", "-"),
      status: input.siteStatus ?? "ready",
    });
    await dbClient.db.insert(serviceInstances).values({
      id: `svc_${input.siteId}`,
      siteId: input.siteId,
      organizationId: DEMO_IDS.organizations.acme,
      serviceTemplateId: WORDPRESS_TEMPLATE_ID,
      name: `wp-${input.siteId}`,
      desiredStatus: input.desiredStatus ?? "running",
    });
    await dbClient.db.insert(domains).values({
      id: `dom_${input.siteId}`,
      siteId: input.siteId,
      organizationId: DEMO_IDS.organizations.acme,
      hostname: input.hostname,
      isPrimary: true,
      status: input.domainStatus ?? "active",
      certStatus: input.certStatus ?? "none",
      certMode: input.certMode ?? "acme",
    });
    if (input.allocatePort === false) {
      return null;
    }
    const port = await allocateHostUpstreamPort(dbClient.db, {
      hostId: input.hostId,
      workloadKind: "site",
      workloadId: input.siteId,
    });
    return port.publishedPort;
  }

  async function seedAppStack(input: {
    stackId: string;
    allocationId: string;
    hostId: string;
    status: "running" | "degraded" | "stopped";
    hostname: string;
    removedHostname?: string;
    certStatus?: "none" | "active";
  }): Promise<number> {
    await dbClient.db.insert(appTemplates).values({
      id: APP_TPL_ID,
      slug: "edge-app-tpl",
      name: "Edge App Template",
      category: "web",
    });
    await dbClient.db.insert(appTemplateVersions).values({
      id: APP_TPL_VER_ID,
      templateId: APP_TPL_ID,
      versionNumber: 1,
      source: "services: {}",
      specVersion: 1,
      compiledSchema: {},
      specHash: "a".repeat(64),
    });
    await dbClient.db.insert(appStacks).values({
      id: input.stackId,
      organizationId: DEMO_IDS.organizations.acme,
      hostAllocationId: input.allocationId,
      templateId: APP_TPL_ID,
      templateVersionId: APP_TPL_VER_ID,
      name: input.stackId,
      status: input.status,
    });
    await dbClient.db.insert(appStackComponents).values({
      stackId: input.stackId,
      organizationId: DEMO_IDS.organizations.acme,
      componentKey: "web",
    });
    await dbClient.db.insert(appStackDomains).values({
      id: `asd_${input.stackId}_live`,
      stackId: input.stackId,
      organizationId: DEMO_IDS.organizations.acme,
      componentKey: "web",
      internalPort: 3000,
      hostname: input.hostname,
      certStatus: input.certStatus ?? "none",
    });
    if (input.removedHostname) {
      await dbClient.db.insert(appStackDomains).values({
        id: `asd_${input.stackId}_removed`,
        stackId: input.stackId,
        organizationId: DEMO_IDS.organizations.acme,
        componentKey: "web",
        internalPort: 3000,
        hostname: input.removedHostname,
        certStatus: "active",
        removalRequestedAt: new Date("2026-12-01T00:00:00.000Z"),
      });
    }
    const port = await allocateHostUpstreamPort(dbClient.db, {
      hostId: input.hostId,
      workloadKind: "app_stack",
      workloadId: input.stackId,
      componentKey: "web",
      internalPort: 3000,
    });
    return port.publishedPort;
  }

  beforeEach(async () => {
    dbClient = createDatabaseClient({ mode: "pglite" });
    await dbClient.migrate();
    await seedPhase1Dataset(dbClient.db);
    await ensureWordpressTemplate(dbClient.db);
    router = new FakeNodeRouter();
    localSim = new InMemoryDockerSimulatorAdapter();
    remoteEdgeSim = new InMemoryDockerSimulatorAdapter();
    natEdgeSim = new InMemoryDockerSimulatorAdapter();
    router.executors.set(CP_HOST_ID, localSim);
    router.executors.set(REMOTE_EDGE_ID, remoteEdgeSim);
    router.executors.set(NAT_EDGE_ID, natEdgeSim);
    logger = {
      warn: vi.fn<(msg: string) => void>(),
      error: vi.fn<(msg: string) => void>(),
    };
    reconciler = createService();
  });

  afterEach(async () => {
    reconciler?.stopBackgroundLoop();
    await dbClient?.close();
  });

  it("is a pure no-op on a single-node Control Plane install without touching ingress proxy", async () => {
    await seedClusterHosts();
    await seedSite({
      siteId: SITE_LOCAL_ID,
      allocationId: ALLOC_CP_ID,
      hostId: CP_HOST_ID,
      hostname: "solo.example.test",
    });
    const ensureSpy = vi.spyOn(localSim, "ensureIngressProxy");

    const summaries = await reconciler.reconcileAllClusters();
    const edgeSummary = summaries.find((s) => s.clusterId === CLUSTER_ID);
    expect(edgeSummary).toMatchObject({
      clusterId: CLUSTER_ID,
      edgeCount: 1,
      applied: 0,
      removed: 0,
      skipped: 0,
      failed: 0,
    });
    expect(localSim.edgeRoutes.size).toBe(0);
    expect(localSim.edgeRouteHistory).toEqual([]);
    expect(ensureSpy).not.toHaveBeenCalled();
  });

  it("pushes remote NAT worker site routes to both CP Edge and remote Edge and flips forceHttps on cert issuance", async () => {
    await seedClusterHosts({
      includeRemoteWorker: true,
      includeRemoteEdge: true,
      includeNatEdge: true,
    });
    const publishedPort = await seedSite({
      siteId: SITE_REMOTE_ID,
      allocationId: ALLOC_WORKER_ID,
      hostId: WORKER_NAT_ID,
      hostname: "shop.example.test",
      certStatus: "none",
    });

    const routeKey = buildSiteEdgeRouteKey(SITE_REMOTE_ID);
    const first = await reconciler.reconcileCluster(CLUSTER_ID);
    expect(first).toMatchObject({
      clusterId: CLUSTER_ID,
      edgeCount: 2,
      desiredRouteCount: 1,
      applied: 2,
      removed: 0,
      skipped: 0,
      failed: 0,
    });
    expect(natEdgeSim.edgeRoutes.size).toBe(0);

    expect(localSim.edgeRoutes.get(routeKey)).toEqual({
      routeKey,
      hostnames: ["shop.example.test"],
      upstreams: [{ hostId: WORKER_NAT_ID, wireguardIp: "10.100.0.2", port: publishedPort }],
      acmeControlPlaneUpstreamUrl: "http://172.17.0.1:4000",
      forceHttps: false,
    });
    expect(remoteEdgeSim.edgeRoutes.get(routeKey)).toEqual({
      routeKey,
      hostnames: ["shop.example.test"],
      upstreams: [{ hostId: WORKER_NAT_ID, wireguardIp: "10.100.0.2", port: publishedPort }],
      acmeControlPlaneUpstreamUrl: "http://10.100.0.1:4000",
      forceHttps: false,
    });

    // Second pass with no changes is a clean noop.
    const second = await reconciler.reconcileCluster(CLUSTER_ID);
    expect(second.applied).toBe(0);
    expect(second.removed).toBe(0);
    expect(second.results.every((r) => r.status === "noop")).toBe(true);

    // Issuing the certificate flips forceHttps to true across all Edges.
    await dbClient.db
      .update(domains)
      .set({ certStatus: "active", status: "active" })
      .where(eq(domains.siteId, SITE_REMOTE_ID));

    const third = await reconciler.reconcileSite(SITE_REMOTE_ID);
    expect(third?.applied).toBe(2);
    expect(localSim.edgeRoutes.get(routeKey)?.forceHttps).toBe(true);
    expect(remoteEdgeSim.edgeRoutes.get(routeKey)?.forceHttps).toBe(true);
  });

  it("omits local CP single-upstream sites from local CP Edge while publishing them to remote Edge", async () => {
    await seedClusterHosts({ includeRemoteEdge: true });
    const localPort = await seedSite({
      siteId: SITE_LOCAL_ID,
      allocationId: ALLOC_CP_ID,
      hostId: CP_HOST_ID,
      hostname: "cp-hosted.example.test",
      certStatus: "active",
    });

    const routeKey = buildSiteEdgeRouteKey(SITE_LOCAL_ID);
    const ensureLocalSpy = vi.spyOn(localSim, "ensureIngressProxy");
    const summary = await reconciler.reconcileCluster(CLUSTER_ID);

    expect(summary.applied).toBe(1);
    expect(localSim.edgeRoutes.size).toBe(0);
    expect(ensureLocalSpy).not.toHaveBeenCalled();
    expect(remoteEdgeSim.edgeRoutes.get(routeKey)).toEqual({
      routeKey,
      hostnames: ["cp-hosted.example.test"],
      upstreams: [{ hostId: CP_HOST_ID, wireguardIp: "10.100.0.1", port: localPort }],
      acmeControlPlaneUpstreamUrl: "http://10.100.0.1:4000",
      forceHttps: true,
    });
  });

  it("prunes worker routes when worker enters drained, offline, or disconnects its tunnel", async () => {
    await seedClusterHosts({ includeRemoteWorker: true, includeRemoteEdge: true });
    await seedSite({
      siteId: SITE_REMOTE_ID,
      allocationId: ALLOC_WORKER_ID,
      hostId: WORKER_NAT_ID,
      hostname: "drain.example.test",
    });
    const routeKey = buildSiteEdgeRouteKey(SITE_REMOTE_ID);

    await reconciler.reconcileCluster(CLUSTER_ID);
    expect(localSim.edgeRoutes.has(routeKey)).toBe(true);
    expect(remoteEdgeSim.edgeRoutes.has(routeKey)).toBe(true);

    // Draining keeps ready sites routable until each site enters maintenance during its own site.move.
    await dbClient.db
      .update(hosts)
      .set({ status: "draining" })
      .where(eq(hosts.id, WORKER_NAT_ID));
    const afterDraining = await reconciler.reconcileHost(WORKER_NAT_ID);
    expect(afterDraining?.removed).toBe(0);
    expect(localSim.edgeRoutes.has(routeKey)).toBe(true);
    expect(remoteEdgeSim.edgeRoutes.has(routeKey)).toBe(true);

    // Maintenance removes the individual site route while the worker is still draining.
    await dbClient.db
      .update(sites)
      .set({ status: "maintenance" })
      .where(eq(sites.id, SITE_REMOTE_ID));
    const afterMaintenance = await reconciler.reconcileSite(SITE_REMOTE_ID);
    expect(afterMaintenance?.removed).toBe(2);
    expect(localSim.edgeRoutes.size).toBe(0);
    expect(remoteEdgeSim.edgeRoutes.size).toBe(0);

    // Restore site status to ready, then mark worker drained: drained excludes the host completely.
    await dbClient.db
      .update(sites)
      .set({ status: "ready" })
      .where(eq(sites.id, SITE_REMOTE_ID));
    await reconciler.reconcileSite(SITE_REMOTE_ID);
    expect(localSim.edgeRoutes.has(routeKey)).toBe(true);

    // Drained
    await dbClient.db
      .update(hosts)
      .set({ status: "drained" })
      .where(eq(hosts.id, WORKER_NAT_ID));
    const afterDrain = await reconciler.reconcileHost(WORKER_NAT_ID);
    expect(afterDrain?.removed).toBe(2);
    expect(localSim.edgeRoutes.size).toBe(0);
    expect(remoteEdgeSim.edgeRoutes.size).toBe(0);

    // Back to ready restores the route
    await dbClient.db
      .update(hosts)
      .set({ status: "ready" })
      .where(eq(hosts.id, WORKER_NAT_ID));
    await reconciler.reconcileHost(WORKER_NAT_ID);
    expect(localSim.edgeRoutes.has(routeKey)).toBe(true);
    expect(remoteEdgeSim.edgeRoutes.has(routeKey)).toBe(true);

    // Offline removes it
    await dbClient.db
      .update(hosts)
      .set({ status: "offline" })
      .where(eq(hosts.id, WORKER_NAT_ID));
    await reconciler.reconcileHost(WORKER_NAT_ID);
    expect(localSim.edgeRoutes.size).toBe(0);
    expect(remoteEdgeSim.edgeRoutes.size).toBe(0);

    // Ready again, then tunnel disconnect removes it
    await dbClient.db
      .update(hosts)
      .set({ status: "ready" })
      .where(eq(hosts.id, WORKER_NAT_ID));
    await reconciler.reconcileHost(WORKER_NAT_ID);
    expect(localSim.edgeRoutes.has(routeKey)).toBe(true);

    router.connectedTunnels.delete(WORKER_NAT_ID);
    const afterDisconnect = await reconciler.reconcileHost(WORKER_NAT_ID);
    expect(afterDisconnect?.removed).toBe(2);
    expect(localSim.edgeRoutes.size).toBe(0);
    expect(remoteEdgeSim.edgeRoutes.size).toBe(0);
  });

  it("prunes routes when a site is stopped or deleted", async () => {
    await seedClusterHosts({ includeRemoteWorker: true, includeRemoteEdge: true });
    await seedSite({
      siteId: SITE_REMOTE_ID,
      allocationId: ALLOC_WORKER_ID,
      hostId: WORKER_NAT_ID,
      hostname: "lifecycle.example.test",
    });
    const routeKey = buildSiteEdgeRouteKey(SITE_REMOTE_ID);

    await reconciler.reconcileCluster(CLUSTER_ID);
    expect(localSim.edgeRoutes.has(routeKey)).toBe(true);

    await dbClient.db
      .update(serviceInstances)
      .set({ desiredStatus: "stopped" })
      .where(eq(serviceInstances.siteId, SITE_REMOTE_ID));
    const afterStop = await reconciler.reconcileSite(SITE_REMOTE_ID);
    expect(afterStop?.removed).toBe(2);
    expect(localSim.edgeRoutes.size).toBe(0);
    expect(remoteEdgeSim.edgeRoutes.size).toBe(0);

    // Restart then hard-delete site row: reconcileSite falls back to reconcileAllClusters.
    await dbClient.db
      .update(serviceInstances)
      .set({ desiredStatus: "running" })
      .where(eq(serviceInstances.siteId, SITE_REMOTE_ID));
    await reconciler.reconcileSite(SITE_REMOTE_ID);
    expect(localSim.edgeRoutes.has(routeKey)).toBe(true);

    await dbClient.db.delete(sites).where(eq(sites.id, SITE_REMOTE_ID));
    const afterDelete = await reconciler.reconcileSite(SITE_REMOTE_ID);
    expect(afterDelete).not.toBeNull();
    expect(localSim.edgeRoutes.size).toBe(0);
    expect(remoteEdgeSim.edgeRoutes.size).toBe(0);
  });

  it("reconciles running app stacks and prunes removed domains or stopped stacks", async () => {
    await seedClusterHosts({ includeRemoteWorker: true, includeRemoteEdge: true });
    const stackPort = await seedAppStack({
      stackId: STACK_REMOTE_ID,
      allocationId: ALLOC_WORKER_ID,
      hostId: WORKER_NAT_ID,
      status: "running",
      hostname: "app.example.test",
      removedHostname: "old.example.test",
      certStatus: "none",
    });
    const routeKey = buildAppStackEdgeRouteKey(STACK_REMOTE_ID, "web", 3000);

    const applied = await reconciler.reconcileAppStack(STACK_REMOTE_ID);
    expect(applied?.applied).toBe(2);
    expect(localSim.edgeRoutes.get(routeKey)).toEqual({
      routeKey,
      hostnames: ["app.example.test"],
      upstreams: [{ hostId: WORKER_NAT_ID, wireguardIp: "10.100.0.2", port: stackPort }],
      acmeControlPlaneUpstreamUrl: "http://172.17.0.1:4000",
      forceHttps: false,
    });
    expect(remoteEdgeSim.edgeRoutes.get(routeKey)?.hostnames).toEqual(["app.example.test"]);

    await dbClient.db
      .update(appStacks)
      .set({ status: "stopped" })
      .where(eq(appStacks.id, STACK_REMOTE_ID));
    const pruned = await reconciler.reconcileAppStack(STACK_REMOTE_ID);
    expect(pruned?.removed).toBe(2);
    expect(localSim.edgeRoutes.size).toBe(0);
    expect(remoteEdgeSim.edgeRoutes.size).toBe(0);
  });

  it("isolates failing or offline Edge nodes and sanitizes error messages", async () => {
    await seedClusterHosts({ includeRemoteWorker: true, includeRemoteEdge: true });
    await seedSite({
      siteId: SITE_REMOTE_ID,
      allocationId: ALLOC_WORKER_ID,
      hostId: WORKER_NAT_ID,
      hostname: "resilient.example.test",
    });
    const routeKey = buildSiteEdgeRouteKey(SITE_REMOTE_ID);

    const failingEdgeExecutor: DockerExecutorPort = {
      isRuntimeAvailable: true,
      async applyEdgeRoute(_req: EdgeRouteUpsertIpcRequest): Promise<EdgeRouteUpsertIpcResult> {
        throw new Error("boom reading /etc/hp/secret.key bearer supersecret123");
      },
      async removeEdgeRoute(key: string): Promise<EdgeRouteRemoveIpcResult> {
        return { routeKey: key, removed: false };
      },
      async listEdgeRoutes(): Promise<EdgeRouteListIpcResult> {
        return { routeKeys: [] };
      },
    } as unknown as DockerExecutorPort;
    router.executors.set(REMOTE_EDGE_ID, failingEdgeExecutor);

    const summary = await reconciler.reconcileCluster(CLUSTER_ID);
    expect(summary.failed).toBe(1);
    expect(summary.applied).toBe(1);
    expect(localSim.edgeRoutes.has(routeKey)).toBe(true);

    const remoteOutcome = summary.results.find((r) => r.hostId === REMOTE_EDGE_ID);
    expect(remoteOutcome?.status).toBe("failed");
    expect(remoteOutcome?.message).not.toContain("/etc/hp/secret.key");
    expect(remoteOutcome?.message).not.toContain("supersecret123");
    expect(logger.error).toHaveBeenCalledTimes(1);

    // Offline edge is skipped cleanly while healthy edge stays unaffected.
    const offlineEdgeExecutor = {
      isRuntimeAvailable: false,
    } as unknown as DockerExecutorPort;
    router.executors.set(REMOTE_EDGE_ID, offlineEdgeExecutor);

    const summaryOffline = await reconciler.reconcileCluster(CLUSTER_ID);
    expect(summaryOffline.skipped).toBe(1);
    expect(summaryOffline.failed).toBe(0);
    expect(
      summaryOffline.results.find((r) => r.hostId === REMOTE_EDGE_ID)?.status,
    ).toBe("skipped_offline");
  });

  it("gates background loop reconciliation behind ControlPlaneLeaderService", async () => {
    vi.useFakeTimers();
    try {
      await seedClusterHosts({ includeRemoteWorker: true, includeRemoteEdge: true });
      await seedSite({
        siteId: SITE_REMOTE_ID,
        allocationId: ALLOC_WORKER_ID,
        hostId: WORKER_NAT_ID,
        hostname: "leader.example.test",
      });

      const standbyLeader = new ControlPlaneLeaderService(dbClient, {
        enabled: true,
        holderId: "cp-standby",
      });
      const activeLeader = new ControlPlaneLeaderService(dbClient, {
        enabled: true,
        holderId: "cp-active",
      });
      const lease = await activeLeader.tryAcquire("loop:edge-route-reconciler", 60_000);
      expect(lease.acquired).toBe(true);

      const gatedReconciler = createService({ reconcileIntervalMs: 50 }, standbyLeader);
      const reconcileSpy = vi.spyOn(gatedReconciler, "reconcileAllClusters");

      gatedReconciler.startBackgroundLoop(50);
      await vi.advanceTimersByTimeAsync(50);
      expect(reconcileSpy).not.toHaveBeenCalled();

      await activeLeader.releaseLease("loop:edge-route-reconciler");
      await vi.advanceTimersByTimeAsync(50);
      expect(reconcileSpy).toHaveBeenCalledTimes(1);

      gatedReconciler.stopBackgroundLoop();
      await standbyLeader.releaseAll();
      await activeLeader.releaseAll();
    } finally {
      vi.useRealTimers();
    }
  });

  it("serializes concurrent reconcileCluster calls without racing apply/remove operations", async () => {
    await seedClusterHosts({ includeRemoteWorker: true, includeRemoteEdge: true });
    await seedSite({
      siteId: SITE_REMOTE_ID,
      allocationId: ALLOC_WORKER_ID,
      hostId: WORKER_NAT_ID,
      hostname: "serial.example.test",
    });

    let activeCalls = 0;
    let maxObservedConcurrency = 0;
    const origApply = localSim.applyEdgeRoute.bind(localSim);
    vi.spyOn(localSim, "applyEdgeRoute").mockImplementation(async (req) => {
      activeCalls += 1;
      maxObservedConcurrency = Math.max(maxObservedConcurrency, activeCalls);
      await new Promise((resolve) => setTimeout(resolve, 25));
      try {
        return await origApply(req);
      } finally {
        activeCalls -= 1;
      }
    });

    const [a, b] = await Promise.all([
      reconciler.reconcileCluster(CLUSTER_ID),
      reconciler.reconcileCluster(CLUSTER_ID),
    ]);
    expect(maxObservedConcurrency).toBe(1);
    expect(a.applied + b.applied).toBe(2);
  });

  it("never publishes deploying/maintenance sites or pending site domains", async () => {
    await seedClusterHosts({ includeRemoteWorker: true, includeRemoteEdge: true });
    await seedSite({
      siteId: "site_deploying",
      allocationId: ALLOC_WORKER_ID,
      hostId: WORKER_NAT_ID,
      hostname: "setup.example.test",
      siteStatus: "deploying",
      domainStatus: "active",
    });
    await seedSite({
      siteId: "site_pending_domain",
      allocationId: ALLOC_WORKER_ID,
      hostId: WORKER_NAT_ID,
      hostname: "pending.example.test",
      siteStatus: "ready",
      domainStatus: "pending",
    });

    const summary = await reconciler.reconcileCluster(CLUSTER_ID);
    expect(summary.desiredRouteCount).toBe(0);
    expect(summary.applied).toBe(0);
    expect(localSim.edgeRoutes.size).toBe(0);
    expect(remoteEdgeSim.edgeRoutes.size).toBe(0);

    // Once the domain is active and the site is degraded (still serving), it is published.
    await dbClient.db
      .update(sites)
      .set({ status: "degraded" })
      .where(eq(sites.id, "site_deploying"));
    const afterDegraded = await reconciler.reconcileCluster(CLUSTER_ID);
    expect(afterDegraded.desiredRouteCount).toBe(1);
    expect(remoteEdgeSim.edgeRoutes.has(buildSiteEdgeRouteKey("site_deploying"))).toBe(true);
    expect(remoteEdgeSim.edgeRoutes.has(buildSiteEdgeRouteKey("site_pending_domain"))).toBe(false);
  });

  it("keeps Edge routes for degraded app stacks and requires all group domains certified before forceHttps", async () => {
    await seedClusterHosts({ includeRemoteWorker: true, includeRemoteEdge: true });
    await seedAppStack({
      stackId: STACK_REMOTE_ID,
      allocationId: ALLOC_WORKER_ID,
      hostId: WORKER_NAT_ID,
      status: "degraded",
      hostname: "app-cert.example.test",
      certStatus: "active",
    });
    await dbClient.db.insert(appStackDomains).values({
      id: `asd_${STACK_REMOTE_ID}_uncert`,
      stackId: STACK_REMOTE_ID,
      organizationId: DEMO_IDS.organizations.acme,
      componentKey: "web",
      internalPort: 3000,
      hostname: "app-new.example.test",
      certStatus: "none",
    });

    const routeKey = buildAppStackEdgeRouteKey(STACK_REMOTE_ID, "web", 3000);
    const summary = await reconciler.reconcileCluster(CLUSTER_ID);
    expect(summary.applied).toBe(2);
    expect(remoteEdgeSim.edgeRoutes.get(routeKey)?.hostnames).toEqual([
      "app-cert.example.test",
      "app-new.example.test",
    ]);
    expect(remoteEdgeSim.edgeRoutes.get(routeKey)?.forceHttps).toBe(false);

    await dbClient.db
      .update(appStackDomains)
      .set({ certStatus: "active" })
      .where(eq(appStackDomains.id, `asd_${STACK_REMOTE_ID}_uncert`));
    await reconciler.reconcileAppStack(STACK_REMOTE_ID);
    expect(remoteEdgeSim.edgeRoutes.get(routeKey)?.forceHttps).toBe(true);
  });

  it("keeps forceHttps false on multi-domain sites until every active domain is certified", async () => {
    await seedClusterHosts({ includeRemoteWorker: true, includeRemoteEdge: true });
    await seedSite({
      siteId: SITE_REMOTE_ID,
      allocationId: ALLOC_WORKER_ID,
      hostId: WORKER_NAT_ID,
      hostname: "primary.example.test",
      certStatus: "active",
    });
    // Even if appliedRoutes previously had httpsRedirect: true for the primary domain,
    // an uncertified active alias must keep forceHttps false for the shared route.
    await dbClient.db
      .update(sites)
      .set({
        appliedRoutes: [
          {
            hostname: "primary.example.test",
            tls: true,
            httpsRedirect: true,
            redirectTo: null,
          },
        ],
      })
      .where(eq(sites.id, SITE_REMOTE_ID));
    await dbClient.db.insert(domains).values({
      id: `dom_${SITE_REMOTE_ID}_alias`,
      siteId: SITE_REMOTE_ID,
      organizationId: DEMO_IDS.organizations.acme,
      hostname: "alias.example.test",
      isPrimary: false,
      status: "active",
      certStatus: "none",
      certMode: "acme",
    });

    const routeKey = buildSiteEdgeRouteKey(SITE_REMOTE_ID);
    await reconciler.reconcileCluster(CLUSTER_ID);
    expect(remoteEdgeSim.edgeRoutes.get(routeKey)?.hostnames).toEqual([
      "alias.example.test",
      "primary.example.test",
    ]);
    expect(remoteEdgeSim.edgeRoutes.get(routeKey)?.forceHttps).toBe(false);

    await dbClient.db
      .update(domains)
      .set({ certStatus: "active" })
      .where(eq(domains.id, `dom_${SITE_REMOTE_ID}_alias`));
    await reconciler.reconcileSite(SITE_REMOTE_ID);
    expect(remoteEdgeSim.edgeRoutes.get(routeKey)?.forceHttps).toBe(true);
  });

  it("omits acmeControlPlaneUpstreamUrl on remote Edges when neither acmeControlPlaneUrl nor wireguardBindHost is set", async () => {
    await seedClusterHosts({ includeRemoteWorker: true, includeRemoteEdge: true });
    await seedSite({
      siteId: SITE_REMOTE_ID,
      allocationId: ALLOC_WORKER_ID,
      hostId: WORKER_NAT_ID,
      hostname: "no-acme.example.test",
    });

    const unconfiguredReconciler = createService({
      wireguardBindHost: null,
      acmeControlPlaneUrl: null,
    });
    await unconfiguredReconciler.reconcileCluster(CLUSTER_ID);

    const route = remoteEdgeSim.edgeRoutes.get(buildSiteEdgeRouteKey(SITE_REMOTE_ID));
    expect(route).toBeDefined();
    expect(route?.acmeControlPlaneUpstreamUrl).toBeUndefined();
  });

  it("awaits in-flight cluster reconciliations in stop()", async () => {
    await seedClusterHosts({ includeRemoteWorker: true, includeRemoteEdge: true });
    await seedSite({
      siteId: SITE_REMOTE_ID,
      allocationId: ALLOC_WORKER_ID,
      hostId: WORKER_NAT_ID,
      hostname: "shutdown.example.test",
    });

    let releaseApply!: () => void;
    let applyStarted!: () => void;
    const startedPromise = new Promise<void>((resolve) => {
      applyStarted = resolve;
    });
    const origApply = localSim.applyEdgeRoute.bind(localSim);
    let finished = false;
    vi.spyOn(localSim, "applyEdgeRoute").mockImplementation(async (req) => {
      applyStarted();
      await new Promise<void>((resolve) => {
        releaseApply = resolve;
      });
      const res = await origApply(req);
      finished = true;
      return res;
    });

    const inFlight = reconciler.reconcileCluster(CLUSTER_ID);
    await startedPromise;

    let stopResolved = false;
    const stopPromise = reconciler.stop().then(() => {
      stopResolved = true;
    });

    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(stopResolved).toBe(false);
    expect(finished).toBe(false);

    releaseApply();
    await stopPromise;
    await inFlight;
    expect(finished).toBe(true);
    expect(stopResolved).toBe(true);
  });

  it("waits for an active background tick in stop(), skips overlapping ticks, and stops advancing to remaining clusters", async () => {
    await dbClient.db.insert(clusters).values([
      {
        id: "cls_edge_a",
        name: "Cluster A",
        slug: "cluster-a",
        wireguardCidr: "10.101.0.0/24",
      },
      {
        id: "cls_edge_b",
        name: "Cluster B",
        slug: "cluster-b",
        wireguardCidr: "10.102.0.0/24",
      },
    ]);

    const loopReconciler = createService({ reconcileIntervalMs: 15 });
    const visitedClusterIds: string[] = [];
    let releaseFirst!: () => void;
    let firstStarted!: () => void;
    const firstStartedPromise = new Promise<void>((resolve) => {
      firstStarted = resolve;
    });

    const reconcileAllSpy = vi.spyOn(loopReconciler, "reconcileAllClusters");
    vi.spyOn(loopReconciler, "reconcileCluster").mockImplementation(async (clusterId) => {
      visitedClusterIds.push(clusterId);
      if (visitedClusterIds.length === 1) {
        firstStarted();
        await new Promise<void>((resolve) => {
          releaseFirst = resolve;
        });
      }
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
    });

    loopReconciler.startBackgroundLoop(15);
    await firstStartedPromise;
    // Allow at least one more interval tick to fire while the first tick is still blocked.
    await new Promise((resolve) => setTimeout(resolve, 45));
    expect(reconcileAllSpy).toHaveBeenCalledTimes(1);

    let stopResolved = false;
    const stopPromise = loopReconciler.stop().then(() => {
      stopResolved = true;
    });

    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(stopResolved).toBe(false);

    releaseFirst();
    await stopPromise;
    expect(stopResolved).toBe(true);
    expect(visitedClusterIds).toHaveLength(1);
    expect(reconcileAllSpy).toHaveBeenCalledTimes(1);
  });

  it("prunes stale edge routes on demoted hosts and handles offline/unsupported/errors safely", async () => {
    await seedClusterHosts({ includeRemoteWorker: true, includeRemoteEdge: true });
    await seedSite({
      siteId: SITE_REMOTE_ID,
      allocationId: ALLOC_WORKER_ID,
      hostId: WORKER_NAT_ID,
      hostname: "prune.example.test",
    });

    await reconciler.reconcileCluster(CLUSTER_ID);
    expect(remoteEdgeSim.edgeRoutes.size).toBe(1);

    const pruned = await reconciler.pruneHostEdgeRoutes(REMOTE_EDGE_ID);
    expect(pruned).toEqual({
      hostId: REMOTE_EDGE_ID,
      status: "applied",
      applied: 0,
      removed: 1,
      message: null,
    });
    expect(remoteEdgeSim.edgeRoutes.size).toBe(0);

    const noop = await reconciler.pruneHostEdgeRoutes(REMOTE_EDGE_ID);
    expect(noop.status).toBe("noop");
    expect(noop.removed).toBe(0);

    router.executors.set(REMOTE_EDGE_ID, { isRuntimeAvailable: false } as DockerExecutorPort);
    const offline = await reconciler.pruneHostEdgeRoutes(REMOTE_EDGE_ID);
    expect(offline.status).toBe("skipped_offline");

    router.executors.set(REMOTE_EDGE_ID, { isRuntimeAvailable: true } as DockerExecutorPort);
    const unsupported = await reconciler.pruneHostEdgeRoutes(REMOTE_EDGE_ID);
    expect(unsupported.status).toBe("skipped_unsupported");

    router.executors.set(REMOTE_EDGE_ID, {
      isRuntimeAvailable: true,
      async listEdgeRoutes(): Promise<EdgeRouteListIpcResult> {
        throw new Error("prune boom bearer secret-token-value");
      },
      async removeEdgeRoute(key: string): Promise<EdgeRouteRemoveIpcResult> {
        return { routeKey: key, removed: false };
      },
    } as unknown as DockerExecutorPort);
    const failed = await reconciler.pruneHostEdgeRoutes(REMOTE_EDGE_ID);
    expect(failed.status).toBe("failed");
    expect(failed.message).not.toContain("secret-token-value");
  });

  it("routes active-active sites across all healthy replica upstreams and keeps routing when the primary goes offline", async () => {
    await seedClusterHosts({ includeRemoteWorker: true, includeRemoteEdge: true });
    const secondaryPort = await seedSite({
      siteId: SITE_REMOTE_ID,
      allocationId: ALLOC_WORKER_ID,
      hostId: WORKER_NAT_ID,
      hostname: "ha.example.test",
      certStatus: "active",
    });
    const cpPort = (
      await allocateHostUpstreamPort(dbClient.db, {
        hostId: CP_HOST_ID,
        workloadKind: "site",
        workloadId: SITE_REMOTE_ID,
      })
    ).publishedPort;

    await dbClient.db
      .update(sites)
      .set({ haTier: "active-active" })
      .where(eq(sites.id, SITE_REMOTE_ID));
    await replaceSiteReplicas(dbClient.db, {
      siteId: SITE_REMOTE_ID,
      organizationId: DEMO_IDS.organizations.acme,
      replicas: [
        {
          hostId: WORKER_NAT_ID,
          replicaIndex: 0,
          role: "active",
          status: "running",
          fencingEpoch: 1,
          wireguardIp: "10.100.0.2",
          publishedPort: secondaryPort,
        },
        {
          hostId: CP_HOST_ID,
          replicaIndex: 1,
          role: "active",
          status: "running",
          fencingEpoch: 1,
          wireguardIp: "10.100.0.1",
          publishedPort: cpPort,
        },
      ],
    });

    const routeKey = buildSiteEdgeRouteKey(SITE_REMOTE_ID);
    await reconciler.reconcileCluster(CLUSTER_ID);
    const expectedBoth = [
      { hostId: CP_HOST_ID, wireguardIp: "10.100.0.1", port: cpPort },
      { hostId: WORKER_NAT_ID, wireguardIp: "10.100.0.2", port: secondaryPort },
    ];
    expect(localSim.edgeRoutes.get(routeKey)?.upstreams).toEqual(expectedBoth);
    expect(remoteEdgeSim.edgeRoutes.get(routeKey)?.upstreams).toEqual(expectedBoth);

    // Primary host goes offline: active-active site MUST stay routed to surviving replica VPS-B alone.
    await dbClient.db
      .update(hosts)
      .set({ status: "offline" })
      .where(eq(hosts.id, WORKER_NAT_ID));
    await reconciler.reconcileHost(WORKER_NAT_ID);
    expect(remoteEdgeSim.edgeRoutes.get(routeKey)?.upstreams).toEqual([
      { hostId: CP_HOST_ID, wireguardIp: "10.100.0.1", port: cpPort },
    ]);
    // Local CP Edge omits a single local-only upstream because local Traefik serves it directly.
    expect(localSim.edgeRoutes.has(routeKey)).toBe(false);

    // When both hosts go offline, the route is removed cleanly.
    await dbClient.db
      .update(hosts)
      .set({ status: "offline" })
      .where(eq(hosts.id, CP_HOST_ID));
    await reconciler.reconcileHost(CP_HOST_ID);
    expect(remoteEdgeSim.edgeRoutes.has(routeKey)).toBe(false);
    expect(localSim.edgeRoutes.has(routeKey)).toBe(false);
  });
});
