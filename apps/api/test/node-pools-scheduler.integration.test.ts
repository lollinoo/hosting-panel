import http from "node:http";
import {
  findForbiddenPublicDtoKeys,
  generateEd25519IpcKeyPair,
  IpcNonceReplayCache,
  NodeTunnelRpcRequestFrameSchema,
  signIpcRequest,
  verifyIpcRequest,
  type ApiErrorEnvelope,
  type CompleteNodeEnrollmentResponse,
  type HostDto,
  type IpcSigningKey,
  type IpcVerificationKeyring,
  type MeDto,
  type NodeEnrollmentCreatedDto,
  type NodePoolDto,
  type NodeTunnelRpcResponseFrame,
  type PoolAllocationDto,
  type SchedulePreviewResponse,
  type SharedReadinessReport,
} from "@hosting-panel/contracts";
import {
  auditEvents,
  createDatabaseClient,
  DEFAULT_NODE_POOL_ID,
  DEMO_IDS,
  eq,
  hosts,
  type DatabaseClient,
} from "@hosting-panel/database";
import { InMemoryDockerSimulatorAdapter } from "@hosting-panel/docker-executor";
import { InMemoryHostSimulatorAdapter } from "@hosting-panel/host-agent";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createControlPlaneApp, type ControlPlaneAppHandle } from "../src/index.js";

const MASTER_KEY = Buffer.alloc(32, 11);
const SAMPLE_WG_PUB_A = Buffer.alloc(32, 21).toString("base64");
const SAMPLE_WG_PUB_B = Buffer.alloc(32, 22).toString("base64");
const SAMPLE_WG_PUB_C = Buffer.alloc(32, 23).toString("base64");

function makeAllPassedReadiness(checkedAt: string = "2026-12-17T18:00:00.000Z"): SharedReadinessReport {
  return {
    ready: true,
    checkedAt,
    diskQuotaBackend: "xfs-pquota",
    gates: {
      diskQuota: { passed: true, detail: "XFS pquota active on Docker data root" },
      cgroupV2: { passed: true, detail: "cgroup v2 unified hierarchy with cpu, memory, io, pids" },
      usernsAndHardening: { passed: true, detail: "userns-remap and dedicated nftables baseline active" },
      isolatedNetworks: { passed: true, detail: "Isolated bridge networking ready" },
      catalogOnlyPolicy: { passed: true, detail: "Catalog-only workload policy enforced" },
    },
  };
}

function makeFailedDiskQuotaReadiness(checkedAt: string = "2026-12-17T18:00:00.000Z"): SharedReadinessReport {
  return {
    ready: false,
    checkedAt,
    diskQuotaBackend: "none",
    gates: {
      diskQuota: {
        passed: false,
        detail: "Docker data root is ext4 without XFS pquota or ZFS refquota",
        remediation: "Mount Docker data root on XFS with pquota or ZFS with refquota enabled",
      },
      cgroupV2: { passed: true, detail: "cgroup v2 unified hierarchy with cpu, memory, io, pids" },
      usernsAndHardening: {
        passed: false,
        detail: "userns-remap is not configured in Docker daemon.json",
        remediation: "Configure userns-remap in /etc/docker/daemon.json",
      },
      isolatedNetworks: { passed: true, detail: "Isolated bridge networking ready" },
      catalogOnlyPolicy: { passed: true, detail: "Catalog-only workload policy enforced" },
    },
  };
}

interface SseParsedEvent {
  readonly event: string;
  readonly data: string;
}

function parseSseChunks(buffer: string): { events: SseParsedEvent[]; rest: string } {
  const events: SseParsedEvent[] = [];
  let working = buffer;
  while (true) {
    const boundary = working.indexOf("\n\n");
    if (boundary === -1) {
      break;
    }
    const block = working.slice(0, boundary);
    working = working.slice(boundary + 2);
    let eventName = "message";
    const dataLines: string[] = [];
    for (const line of block.split("\n")) {
      if (line.startsWith("event:")) {
        eventName = line.slice("event:".length).trim();
      } else if (line.startsWith("data:")) {
        dataLines.push(line.slice("data:".length).trim());
      }
    }
    events.push({ event: eventName, data: dataLines.join("\n") });
  }
  return { events, rest: working };
}

describe("Wave 2.3 — Node Pools, Shared-Readiness Probe, Pool Allocations & Scheduler Preview", () => {
  let dbClient: DatabaseClient;
  let hostAgentSim: InMemoryHostSimulatorAdapter;
  let app: ControlPlaneAppHandle;
  let adminToken: string;
  let hostingToken: string;
  let customerToken: string;

  async function devToken(userId: string): Promise<string> {
    const res = await fetch(`${app.baseUrl!}/v1/dev/auth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ userId }),
    });
    expect(res.status).toBe(200);
    return ((await res.json()) as { data: { accessToken: string } }).data.accessToken;
  }

  async function apiCall<T = unknown>(
    method: string,
    urlPath: string,
    options?: {
      readonly token?: string;
      readonly body?: unknown;
    },
  ): Promise<{ status: number; body: T }> {
    const headers: Record<string, string> = {};
    if (options?.token) {
      headers["Authorization"] = `Bearer ${options.token}`;
    }
    if (options?.body !== undefined) {
      headers["Content-Type"] = "application/json";
    }
    const res = await fetch(`${app.baseUrl!}${urlPath}`, {
      method,
      headers,
      body: options?.body !== undefined ? JSON.stringify(options.body) : undefined,
    });
    const raw = await res.text();
    const parsed = raw ? (JSON.parse(raw) as T) : ({} as T);
    expect(findForbiddenPublicDtoKeys(parsed)).toEqual([]);
    return { status: res.status, body: parsed };
  }

  beforeEach(async () => {
    dbClient = createDatabaseClient({ mode: "pglite" });
    await dbClient.migrate();
    hostAgentSim = new InMemoryHostSimulatorAdapter();
    app = await createControlPlaneApp({
      listen: true,
      host: "127.0.0.1",
      port: 0,
      databaseClient: dbClient,
      secretsMasterKey: MASTER_KEY,
      seedPhase1: true,
      enableDevOidc: true,
      runtimeBackend: "local-simulator",
      dockerExecutor: new InMemoryDockerSimulatorAdapter(),
      hostAgent: hostAgentSim,
      autoProcessOutbox: false,
      outboxPollIntervalMs: null,
      driftReconcileIntervalMs: null,
      domainReconcileIntervalMs: null,
      mailRelayRetryIntervalMs: null,
      tlsConvergeIntervalMs: null,
      notificationsIntervalMs: null,
      appTaskScheduleIntervalMs: null,
      terminalSweepIntervalMs: null,
      recoverUnknownOnStart: false,
    });

    adminToken = await devToken(DEMO_IDS.users.infra);
    hostingToken = await devToken(DEMO_IDS.users.hosting);
    customerToken = await devToken(DEMO_IDS.users.elena);
  });

  afterEach(async () => {
    await app.close();
    await dbClient.close();
  });

  it("lists backfilled pool_default, preserves sharedHostingEnabled: false, and enriches HostDto", async () => {
    const poolsRes = await apiCall<{ data: NodePoolDto[] }>("GET", "/v1/node-pools", {
      token: adminToken,
    });
    expect(poolsRes.status).toBe(200);
    const defaultPool = poolsRes.body.data.find((p) => p.id === DEFAULT_NODE_POOL_ID);
    expect(defaultPool).toMatchObject({
      id: DEFAULT_NODE_POOL_ID,
      clusterId: "cluster_default",
      slug: "default",
      isolationPolicy: "dedicated",
      allowCustomCompose: false,
      status: "active",
      sharedReadyNodeCount: 0,
    });
    expect(defaultPool!.nodeCount).toBeGreaterThanOrEqual(5);

    const clusterFiltered = await apiCall<{ data: NodePoolDto[] }>(
      "GET",
      "/v1/node-pools?clusterId=cluster_missing",
      { token: adminToken },
    );
    expect(clusterFiltered.status).toBe(200);
    expect(clusterFiltered.body.data).toEqual([]);

    // Backward compatibility: PlatformCapabilitiesDto.sharedHostingEnabled remains false & legacy mode transition remains gated
    const meRes = await apiCall<{ data: MeDto }>("GET", "/v1/me", { token: customerToken });
    expect(meRes.status).toBe(200);
    expect(meRes.body.data.platformCapabilities.sharedHostingEnabled).toBe(false);

    const legacyMode = await apiCall<ApiErrorEnvelope>(
      "PATCH",
      `/v1/hosts/${DEMO_IDS.hosts.acme}/mode`,
      {
        token: adminToken,
        body: { hostingMode: "shared" },
      },
    );
    expect(legacyMode.status).toBe(409);
    expect(legacyMode.body.error.code).toBe("SHARED_MODE_GATED");

    // HostDto is enriched with nodePoolId, sharedReadiness, sharedReadinessCheckedAt
    const hostRes = await apiCall<{ data: HostDto }>(
      "GET",
      `/v1/hosts/${DEMO_IDS.hosts.free}`,
      { token: adminToken },
    );
    expect(hostRes.status).toBe(200);
    expect(hostRes.body.data).toMatchObject({
      id: DEMO_IDS.hosts.free,
      nodePoolId: DEFAULT_NODE_POOL_ID,
      sharedReadiness: null,
      sharedReadinessCheckedAt: null,
    });
  });

  it("creates dedicated/shared pools, rejects shared + allowCustomCompose: true, and gates shared pool admission on 5-gate probe", async () => {
    // HostingAdmin cannot create pools or assign nodes (requires host.security.manage)
    const deniedCreate = await apiCall<ApiErrorEnvelope>("POST", "/v1/node-pools", {
      token: hostingToken,
      body: {
        clusterId: "cluster_default",
        name: "Denied Shared",
        slug: "denied-shared",
        isolationPolicy: "shared",
      },
    });
    expect(deniedCreate.status).toBe(403);
    expect(deniedCreate.body.error.code).toBe("PERMISSION_DENIED");

    // Reject shared + allowCustomCompose: true with 400 VALIDATION_ERROR
    const invalidShared = await apiCall<ApiErrorEnvelope>("POST", "/v1/node-pools", {
      token: adminToken,
      body: {
        clusterId: "cluster_default",
        name: "Unsafe Shared",
        slug: "unsafe-shared",
        isolationPolicy: "shared",
        allowCustomCompose: true,
      },
    });
    expect(invalidShared.status).toBe(400);
    expect(invalidShared.body.error.code).toBe("VALIDATION_ERROR");

    // Create dedicated pool and shared pool
    const dedicatedPoolRes = await apiCall<{ data: NodePoolDto }>("POST", "/v1/node-pools", {
      token: adminToken,
      body: {
        clusterId: "cluster_default",
        name: "Acme Dedicated Pool",
        slug: "acme-dedicated",
        isolationPolicy: "dedicated",
        dedicatedOrganizationId: DEMO_IDS.organizations.acme,
        allowCustomCompose: true,
      },
    });
    expect(dedicatedPoolRes.status).toBe(201);
    expect(dedicatedPoolRes.body.data).toMatchObject({
      clusterId: "cluster_default",
      slug: "acme-dedicated",
      isolationPolicy: "dedicated",
      dedicatedOrganizationId: DEMO_IDS.organizations.acme,
      allowCustomCompose: true,
      status: "active",
    });

    const sharedPoolRes = await apiCall<{ data: NodePoolDto }>("POST", "/v1/node-pools", {
      token: adminToken,
      body: {
        clusterId: "cluster_default",
        name: "Multi-Tenant Shared Pool",
        slug: "mt-shared",
        isolationPolicy: "shared",
      },
    });
    expect(sharedPoolRes.status).toBe(201);
    const sharedPoolId = sharedPoolRes.body.data.id;
    expect(sharedPoolRes.body.data.allowCustomCompose).toBe(false);

    // Probe GET /v1/hosts/:hostId/shared-readiness while host fails gates -> persists snapshot
    hostAgentSim.setSharedReadiness(makeFailedDiskQuotaReadiness("2026-12-17T18:01:00.000Z"));
    const probeFailRes = await apiCall<{ data: SharedReadinessReport }>(
      "GET",
      `/v1/hosts/${DEMO_IDS.hosts.free}/shared-readiness`,
      { token: adminToken },
    );
    expect(probeFailRes.status).toBe(200);
    expect(probeFailRes.body.data.ready).toBe(false);
    expect(probeFailRes.body.data.diskQuotaBackend).toBe("none");

    const [persistedHostRow] = await dbClient.db
      .select()
      .from(hosts)
      .where(eq(hosts.id, DEMO_IDS.hosts.free))
      .limit(1);
    expect(persistedHostRow?.sharedReadinessSnapshot?.ready).toBe(false);
    expect(persistedHostRow?.sharedReadinessCheckedAt).toBeInstanceOf(Date);

    const hostAfterProbe = await apiCall<{ data: HostDto }>(
      "GET",
      `/v1/hosts/${DEMO_IDS.hosts.free}`,
      { token: adminToken },
    );
    expect(hostAfterProbe.status).toBe(200);
    expect(hostAfterProbe.body.data.sharedReadiness?.ready).toBe(false);
    expect(hostAfterProbe.body.data.sharedReadinessCheckedAt).toBeTruthy();

    // Assigning unverified host (ready: false) to shared pool -> MUST throw 409 SHARED_MODE_GATED with failing gate details
    const gatedAssign = await apiCall<ApiErrorEnvelope>(
      "POST",
      `/v1/node-pools/${sharedPoolId}/nodes`,
      {
        token: adminToken,
        body: { hostId: DEMO_IDS.hosts.free },
      },
    );
    expect(gatedAssign.status).toBe(409);
    expect(gatedAssign.body.error.code).toBe("SHARED_MODE_GATED");
    expect(gatedAssign.body.error.details.map((d) => d.field)).toEqual([
      "diskQuota",
      "usernsAndHardening",
    ]);

    // Flipping simulator to allPassedReport -> assigning host to shared pool succeeds (200)
    const passedReport = makeAllPassedReadiness("2026-12-17T18:05:00.000Z");
    hostAgentSim.setSharedReadiness(passedReport);
    const admittedAssign = await apiCall<{ data: HostDto }>(
      "POST",
      `/v1/node-pools/${sharedPoolId}/nodes`,
      {
        token: adminToken,
        body: { hostId: DEMO_IDS.hosts.free },
      },
    );
    expect(admittedAssign.status).toBe(200);
    expect(admittedAssign.body.data).toMatchObject({
      id: DEMO_IDS.hosts.free,
      nodePoolId: sharedPoolId,
      sharedReadiness: passedReport,
    });

    // List pools now shows nodeCount: 1, sharedReadyNodeCount: 1 on the shared pool
    const poolsAfter = await apiCall<{ data: NodePoolDto[] }>("GET", "/v1/node-pools", {
      token: adminToken,
    });
    expect(poolsAfter.status).toBe(200);
    const updatedSharedPool = poolsAfter.body.data.find((p) => p.id === sharedPoolId);
    expect(updatedSharedPool).toMatchObject({
      nodeCount: 1,
      sharedReadyNodeCount: 1,
    });

    // Audit trail records pool creation, denied gate attempt, and successful node assignment
    const audits = await dbClient.db.select().from(auditEvents);
    expect(audits.some((a) => a.action === "node_pool.create")).toBe(true);
    expect(
      audits.some(
        (a) =>
          a.action === "node_pool.node.assign" &&
          (a.details as Record<string, unknown>)["outcome"] === "denied",
      ),
    ).toBe(true);
    expect(
      audits.some(
        (a) =>
          a.action === "node_pool.node.assign" &&
          (a.details as Record<string, unknown>)["outcome"] === "succeeded",
      ),
    ).toBe(true);
  });

  it("fails closed (409 SHARED_MODE_GATED) when a live getSharedReadiness probe throws on a previously-ready host", async () => {
    const sharedPoolRes = await apiCall<{ data: NodePoolDto }>("POST", "/v1/node-pools", {
      token: adminToken,
      body: {
        clusterId: "cluster_default",
        name: "Fail-Closed Shared Pool",
        slug: "fail-closed-shared",
        isolationPolicy: "shared",
      },
    });
    expect(sharedPoolRes.status).toBe(201);
    const sharedPoolId = sharedPoolRes.body.data.id;

    // 1. Probe host while ready -> persists ready: true snapshot in DB
    const passedReport = makeAllPassedReadiness("2026-12-17T18:06:00.000Z");
    hostAgentSim.setSharedReadiness(passedReport);
    const initialProbe = await apiCall<{ data: SharedReadinessReport }>(
      "GET",
      `/v1/hosts/${DEMO_IDS.hosts.free}/shared-readiness`,
      { token: adminToken },
    );
    expect(initialProbe.status).toBe(200);
    expect(initialProbe.body.data.ready).toBe(true);

    // 2. Host agent runtime remains available (isRuntimeAvailable === true), but getSharedReadiness() throws
    hostAgentSim.setUnavailable(true);
    try {
      const assignRes = await apiCall<ApiErrorEnvelope>(
        "POST",
        `/v1/node-pools/${sharedPoolId}/nodes`,
        {
          token: adminToken,
          body: { hostId: DEMO_IDS.hosts.free },
        },
      );
      expect([409, 503]).toContain(assignRes.status);
      expect(assignRes.status).toBe(409);
      expect(assignRes.body.error.code).toBe("SHARED_MODE_GATED");
    } finally {
      hostAgentSim.setUnavailable(false);
    }

    // Host must NOT have moved into the shared pool
    const hostAfter = await apiCall<{ data: HostDto }>(
      "GET",
      `/v1/hosts/${DEMO_IDS.hosts.free}`,
      { token: adminToken },
    );
    expect(hostAfter.status).toBe(200);
    expect(hostAfter.body.data.nodePoolId).toBe(DEFAULT_NODE_POOL_ID);
  });

  it("enforces PoolAllocations multi-tenant sharing vs dedicated isolation (409 DEDICATED_HOST_OCCUPIED)", async () => {
    const sharedPool = await apiCall<{ data: NodePoolDto }>("POST", "/v1/node-pools", {
      token: adminToken,
      body: {
        clusterId: "cluster_default",
        name: "Shared Pool A",
        slug: "shared-pool-a",
        isolationPolicy: "shared",
      },
    });
    expect(sharedPool.status).toBe(201);
    const sharedPoolId = sharedPool.body.data.id;

    // Two different tenants succeed on a shared pool
    const allocAcmeShared = await apiCall<{ data: PoolAllocationDto }>(
      "POST",
      `/v1/node-pools/${sharedPoolId}/allocations`,
      {
        token: adminToken,
        body: {
          organizationId: DEMO_IDS.organizations.acme,
          maxWorkloads: 5,
          maxReplicas: 10,
          maxCpuMilli: 4000,
          maxMemoryBytes: 4294967296,
          maxStorageBytes: 21474836480,
        },
      },
    );
    expect(allocAcmeShared.status).toBe(201);

    const allocBetaShared = await apiCall<{ data: PoolAllocationDto }>(
      "POST",
      `/v1/node-pools/${sharedPoolId}/allocations`,
      {
        token: adminToken,
        body: {
          organizationId: DEMO_IDS.organizations.beta,
          maxWorkloads: 3,
          maxReplicas: 6,
          maxCpuMilli: 2000,
          maxMemoryBytes: 2147483648,
          maxStorageBytes: 10737418240,
        },
      },
    );
    expect(allocBetaShared.status).toBe(201);

    const listSharedAllocs = await apiCall<{ data: PoolAllocationDto[] }>(
      "GET",
      `/v1/node-pools/${sharedPoolId}/allocations`,
      { token: adminToken },
    );
    expect(listSharedAllocs.status).toBe(200);
    expect(listSharedAllocs.body.data.map((a) => a.organizationId).sort()).toEqual([
      DEMO_IDS.organizations.acme,
      DEMO_IDS.organizations.beta,
    ]);

    // Dedicated pool (both pinned and unpinned): first tenant succeeds, second tenant fails with 409 DEDICATED_HOST_OCCUPIED
    const unpinnedDedicated = await apiCall<{ data: NodePoolDto }>("POST", "/v1/node-pools", {
      token: adminToken,
      body: {
        clusterId: "cluster_default",
        name: "Dedicated Pool B",
        slug: "dedicated-pool-b",
        isolationPolicy: "dedicated",
      },
    });
    expect(unpinnedDedicated.status).toBe(201);
    const dedicatedPoolId = unpinnedDedicated.body.data.id;

    const allocAcmeDedicated = await apiCall<{ data: PoolAllocationDto }>(
      "POST",
      `/v1/node-pools/${dedicatedPoolId}/allocations`,
      {
        token: adminToken,
        body: {
          organizationId: DEMO_IDS.organizations.acme,
          maxWorkloads: 10,
          maxReplicas: 20,
          maxCpuMilli: 8000,
          maxMemoryBytes: 8589934592,
          maxStorageBytes: 53687091200,
        },
      },
    );
    expect(allocAcmeDedicated.status).toBe(201);

    const allocBetaDedicated = await apiCall<ApiErrorEnvelope>(
      "POST",
      `/v1/node-pools/${dedicatedPoolId}/allocations`,
      {
        token: adminToken,
        body: {
          organizationId: DEMO_IDS.organizations.beta,
          maxWorkloads: 2,
          maxReplicas: 4,
          maxCpuMilli: 1000,
          maxMemoryBytes: 1073741824,
          maxStorageBytes: 5368709120,
        },
      },
    );
    expect(allocBetaDedicated.status).toBe(409);
    expect(allocBetaDedicated.body.error.code).toBe("DEDICATED_HOST_OCCUPIED");

    // Pinned dedicated pool rejects a different organization immediately
    const pinnedDedicated = await apiCall<{ data: NodePoolDto }>("POST", "/v1/node-pools", {
      token: adminToken,
      body: {
        clusterId: "cluster_default",
        name: "Beta Pinned Pool",
        slug: "beta-pinned",
        isolationPolicy: "dedicated",
        dedicatedOrganizationId: DEMO_IDS.organizations.beta,
      },
    });
    expect(pinnedDedicated.status).toBe(201);

    const wrongTenantPinned = await apiCall<ApiErrorEnvelope>(
      "POST",
      `/v1/node-pools/${pinnedDedicated.body.data.id}/allocations`,
      {
        token: adminToken,
        body: {
          organizationId: DEMO_IDS.organizations.acme,
          maxWorkloads: 1,
          maxReplicas: 1,
          maxCpuMilli: 500,
          maxMemoryBytes: 536870912,
          maxStorageBytes: 1073741824,
        },
      },
    );
    expect(wrongTenantPinned.status).toBe(409);
    expect(wrongTenantPinned.body.error.code).toBe("DEDICATED_HOST_OCCUPIED");
  });

  it("schedules replicas with fault-domain anti-affinity spread across enrolled nodes and refuses insufficient capacity", async () => {
    const clusterRes = await apiCall<{ data: { id: string } }>("POST", "/v1/clusters", {
      token: adminToken,
      body: { name: "EU Scheduling Cluster", slug: "eu-sched", wireguardCidr: "10.202.0.0/24" },
    });
    expect(clusterRes.status).toBe(201);
    const clusterId = clusterRes.body.data.id;

    const fd1Res = await apiCall<{ data: { id: string } }>("POST", "/v1/fault-domains", {
      token: adminToken,
      body: { clusterId, name: "Hetzner FSN1", slug: "hetzner-fsn1", providerLabel: "hetzner" },
    });
    const fd2Res = await apiCall<{ data: { id: string } }>("POST", "/v1/fault-domains", {
      token: adminToken,
      body: { clusterId, name: "Scaleway PAR1", slug: "scaleway-par1", providerLabel: "scaleway" },
    });
    expect(fd1Res.status).toBe(201);
    expect(fd2Res.status).toBe(201);
    const fd1 = fd1Res.body.data.id;
    const fd2 = fd2Res.body.data.id;

    const sharedPoolRes = await apiCall<{ data: NodePoolDto }>("POST", "/v1/node-pools", {
      token: adminToken,
      body: {
        clusterId,
        name: "EU Shared Workers",
        slug: "eu-shared",
        isolationPolicy: "shared",
      },
    });
    expect(sharedPoolRes.status).toBe(201);
    const poolId = sharedPoolRes.body.data.id;

    const enrollNode = async (
      faultDomainId: string,
      label: string,
      ipv4Address: string,
      wgPub: string,
      totalCpuMilli: number,
      totalMemoryBytes: string,
      totalStorageBytes: string,
    ): Promise<{
      nodeId: string;
      signingKey: IpcSigningKey;
      cpKeyId: string;
      cpPubPem: string;
    }> => {
      const issued = await apiCall<{ data: NodeEnrollmentCreatedDto }>(
        "POST",
        "/v1/nodes/enrollments",
        {
          token: adminToken,
          body: { clusterId, faultDomainId, label, intendedRoles: ["worker"] },
        },
      );
      expect(issued.status).toBe(201);
      const keys = generateEd25519IpcKeyPair(label);
      const completed = await apiCall<{ data: CompleteNodeEnrollmentResponse }>("POST", "/v1/nodes/enroll", {
        body: {
          token: issued.body.data.enrollmentToken,
          hostname: `${label}.internal`,
          ipv4Address,
          wireguardPublicKey: wgPub,
          ipcEd25519PublicKey: keys.publicKeyPem,
          totalCpuMilli,
          totalMemoryBytes,
          totalStorageBytes,
        },
      });
      expect(completed.status).toBe(201);
      return {
        nodeId: completed.body.data.nodeId,
        signingKey: keys.signingKey,
        cpKeyId: completed.body.data.controlPlaneKeyId,
        cpPubPem: completed.body.data.controlPlaneEd25519PublicKey,
      };
    };

    const node1 = await enrollNode(
      fd1,
      "worker-fd1-a",
      "203.0.113.31",
      SAMPLE_WG_PUB_A,
      4000,
      "8589934592",
      "107374182400",
    );
    const node2 = await enrollNode(
      fd1,
      "worker-fd1-b",
      "203.0.113.32",
      SAMPLE_WG_PUB_B,
      4000,
      "8589934592",
      "107374182400",
    );
    const node3 = await enrollNode(
      fd2,
      "worker-fd2-a",
      "203.0.113.33",
      SAMPLE_WG_PUB_C,
      4000,
      "8589934592",
      "107374182400",
    );

    // Connect live outbound SSE + Ed25519 host-agent tunnel for node1 to exercise TunnelHostAgentAdapter.getSharedReadiness()
    const cpKeyring: IpcVerificationKeyring = {
      [node1.cpKeyId]: {
        keyId: node1.cpKeyId,
        algorithm: "ed25519",
        publicKey: node1.cpPubPem,
      },
    };
    const cpReplayCache = new IpcNonceReplayCache();
    let tunnelReadiness = makeAllPassedReadiness("2026-12-17T18:10:00.000Z");

    const baseUrl = new URL(app.baseUrl!);
    let sseReq: http.ClientRequest | undefined;
    await new Promise<void>((resolveReady, rejectReady) => {
      const streamPath = `/v1/internal/node-tunnel/${node1.nodeId}/stream?component=host-agent`;
      const headers = signIpcRequest({
        method: "GET",
        pathWithQuery: streamPath,
        body: null,
        key: node1.signingKey,
      });
      sseReq = http.request(
        {
          hostname: baseUrl.hostname,
          port: Number(baseUrl.port),
          path: streamPath,
          method: "GET",
          headers,
        },
        (res) => {
          let buf = "";
          res.on("data", (chunk: Buffer) => {
            buf += chunk.toString("utf8");
            const parsed = parseSseChunks(buf);
            buf = parsed.rest;
            for (const evt of parsed.events) {
              if (evt.event === "ready") {
                resolveReady();
              } else if (evt.event === "rpc") {
                const rpcFrame = NodeTunnelRpcRequestFrameSchema.parse(JSON.parse(evt.data));
                const verified = verifyIpcRequest({
                  method: rpcFrame.method,
                  pathWithQuery: rpcFrame.pathWithQuery,
                  headers: rpcFrame.headers,
                  body: rpcFrame.bodyBase64
                    ? Buffer.from(rpcFrame.bodyBase64, "base64").toString("utf8")
                    : null,
                  keyring: cpKeyring,
                  nonceCache: cpReplayCache,
                });
                expect(verified.ok).toBe(true);

                const isReadinessProbe =
                  rpcFrame.method === "GET" && rpcFrame.pathWithQuery === "/v1/shared-readiness";
                const replyFrame: NodeTunnelRpcResponseFrame = {
                  type: "rpc_response",
                  requestId: rpcFrame.requestId,
                  statusCode: isReadinessProbe ? 200 : 404,
                  headers: { "content-type": "application/json" },
                  bodyBase64: Buffer.from(
                    JSON.stringify(
                      isReadinessProbe
                        ? { data: tunnelReadiness }
                        : {
                            error: {
                              code: "NOT_FOUND",
                              message: "Not found",
                              requestId: "r",
                              retryable: false,
                              details: [],
                            },
                          },
                    ),
                    "utf8",
                  ).toString("base64"),
                };
                const replyBodyStr = JSON.stringify(replyFrame);
                const replyPath = `/v1/internal/node-tunnel/${node1.nodeId}/reply/${rpcFrame.requestId}`;
                const replyHeaders = signIpcRequest({
                  method: "POST",
                  pathWithQuery: replyPath,
                  body: replyBodyStr,
                  key: node1.signingKey,
                });
                void fetch(`${app.baseUrl!}${replyPath}`, {
                  method: "POST",
                  headers: { "Content-Type": "application/json", ...replyHeaders },
                  body: replyBodyStr,
                });
              }
            }
          });
        },
      );
      sseReq.on("error", rejectReady);
      sseReq.end();
    });

    try {
      // Probe node1 over live SSE + Ed25519 tunnel and admit into shared pool
      const remoteProbe = await apiCall<{ data: SharedReadinessReport }>(
        "GET",
        `/v1/hosts/${node1.nodeId}/shared-readiness`,
        { token: adminToken },
      );
      expect(remoteProbe.status).toBe(200);
      expect(remoteProbe.body.data.ready).toBe(true);

      const assign1 = await apiCall<{ data: HostDto }>(
        "POST",
        `/v1/node-pools/${poolId}/nodes`,
        { token: adminToken, body: { hostId: node1.nodeId } },
      );
      expect(assign1.status).toBe(200);
      expect(assign1.body.data.nodePoolId).toBe(poolId);

      // Verify tunnel failure while node1 was previously probed: snapshot still stored, while live GET fails 503 NODE_TUNNEL_OFFLINE
      tunnelReadiness = makeFailedDiskQuotaReadiness();
      const assign1FailedLive = await apiCall<ApiErrorEnvelope>(
        "POST",
        `/v1/node-pools/${poolId}/nodes`,
        { token: adminToken, body: { hostId: node1.nodeId } },
      );
      expect(assign1FailedLive.status).toBe(409);
      expect(assign1FailedLive.body.error.code).toBe("SHARED_MODE_GATED");

      // Re-probe with passing report for scheduling tests
      tunnelReadiness = makeAllPassedReadiness("2026-12-17T18:12:00.000Z");
      const assign1PassedAgain = await apiCall<{ data: HostDto }>(
        "POST",
        `/v1/node-pools/${poolId}/nodes`,
        { token: adminToken, body: { hostId: node1.nodeId } },
      );
      expect(assign1PassedAgain.status).toBe(200);
    } finally {
      sseReq?.destroy();
    }

    // Wait briefly for tunnel stream disconnect cleanup, then test snapshot fallback for offline remote nodes
    const passedSnapshot = makeAllPassedReadiness("2026-12-17T18:15:00.000Z");
    await dbClient.db
      .update(hosts)
      .set({
        sharedReadinessSnapshot: passedSnapshot,
        sharedReadinessCheckedAt: new Date(passedSnapshot.checkedAt),
      })
      .where(eq(hosts.id, node2.nodeId));
    await dbClient.db
      .update(hosts)
      .set({
        sharedReadinessSnapshot: passedSnapshot,
        sharedReadinessCheckedAt: new Date(passedSnapshot.checkedAt),
      })
      .where(eq(hosts.id, node3.nodeId));

    const assign2 = await apiCall<{ data: HostDto }>(
      "POST",
      `/v1/node-pools/${poolId}/nodes`,
      { token: adminToken, body: { hostId: node2.nodeId } },
    );
    const assign3 = await apiCall<{ data: HostDto }>(
      "POST",
      `/v1/node-pools/${poolId}/nodes`,
      { token: adminToken, body: { hostId: node3.nodeId } },
    );
    expect(assign2.status).toBe(200);
    expect(assign3.status).toBe(200);

    // Offline remote host GET /v1/hosts/:nodeId/shared-readiness returns 503 NODE_TUNNEL_OFFLINE
    const offlineProbe = await apiCall<ApiErrorEnvelope>(
      "GET",
      `/v1/hosts/${node2.nodeId}/shared-readiness`,
      { token: adminToken },
    );
    expect(offlineProbe.status).toBe(503);
    expect(offlineProbe.body.error.code).toBe("NODE_TUNNEL_OFFLINE");

    // Preview 2 replicas -> spreads across both fault domains (fd1 and fd2)
    const spreadPreview = await apiCall<{ data: SchedulePreviewResponse }>(
      "POST",
      `/v1/node-pools/${poolId}/schedule-preview`,
      {
        token: adminToken,
        body: {
          replicas: 2,
          perReplicaCpuMilli: 1000,
          perReplicaMemoryBytes: 1073741824,
          perReplicaStorageBytes: 5368709120,
          requireDistinctFaultDomains: true,
        },
      },
    );
    expect(spreadPreview.status).toBe(200);
    expect(spreadPreview.body.data.scheduled).toBe(true);
    expect(spreadPreview.body.data.distinctFaultDomains).toBe(2);
    expect(spreadPreview.body.data.distinctNodes).toBe(2);
    expect(new Set(spreadPreview.body.data.placements.map((p) => p.faultDomainId))).toEqual(
      new Set([fd1, fd2]),
    );

    // Preview 3 replicas without requireDistinctFaultDomains -> still spreads across all 3 nodes and 2 fault domains first
    const threePreview = await apiCall<{ data: SchedulePreviewResponse }>(
      "POST",
      `/v1/node-pools/${poolId}/schedule-preview`,
      {
        token: adminToken,
        body: {
          replicas: 3,
          perReplicaCpuMilli: 1000,
          perReplicaMemoryBytes: 1073741824,
          perReplicaStorageBytes: 5368709120,
        },
      },
    );
    expect(threePreview.status).toBe(200);
    expect(threePreview.body.data.scheduled).toBe(true);
    expect(threePreview.body.data.distinctFaultDomains).toBe(2);
    expect(threePreview.body.data.distinctNodes).toBe(3);

    // Preview 3 replicas WITH requireDistinctFaultDomains: true when only 2 fault domains exist -> refused with QUOTA_EXCEEDED
    const tooManyFaultDomains = await apiCall<{ data: SchedulePreviewResponse }>(
      "POST",
      `/v1/node-pools/${poolId}/schedule-preview`,
      {
        token: adminToken,
        body: {
          replicas: 3,
          perReplicaCpuMilli: 1000,
          perReplicaMemoryBytes: 1073741824,
          perReplicaStorageBytes: 5368709120,
          requireDistinctFaultDomains: true,
        },
      },
    );
    expect(tooManyFaultDomains.status).toBe(200);
    expect(tooManyFaultDomains.body.data.scheduled).toBe(false);
    expect(tooManyFaultDomains.body.data.errorCode).toBe("QUOTA_EXCEEDED");

    // Preview exceeding node CPU capacity -> refused with QUOTA_EXCEEDED
    const overCapacity = await apiCall<{ data: SchedulePreviewResponse }>(
      "POST",
      `/v1/node-pools/${poolId}/schedule-preview`,
      {
        token: adminToken,
        body: {
          replicas: 2,
          perReplicaCpuMilli: 8000,
          perReplicaMemoryBytes: 1073741824,
          perReplicaStorageBytes: 5368709120,
        },
      },
    );
    expect(overCapacity.status).toBe(200);
    expect(overCapacity.body.data.scheduled).toBe(false);
    expect(overCapacity.body.data.errorCode).toBe("QUOTA_EXCEEDED");
  });
});
