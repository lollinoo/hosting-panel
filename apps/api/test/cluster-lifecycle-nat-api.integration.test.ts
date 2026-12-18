import http from "node:http";
import {
  findForbiddenPublicDtoKeys,
  generateEd25519IpcKeyPair,
  IpcNonceReplayCache,
  NodeTunnelRpcRequestFrameSchema,
  signIpcRequest,
  verifyIpcRequest,
  type ApiErrorEnvelope,
  type ClusterDto,
  type CompleteNodeEnrollmentResponse,
  type ControlPlaneBootstrapInfoDto,
  type DeleteHostResultDto,
  type FaultDomainDto,
  type HostDto,
  type IpcVerificationKeyring,
  type NodeEnrollmentCreatedDto,
  type NodePoolDto,
  type NodeProvisioningJobDto,
  type NodeTunnelRpcRequestFrame,
  type NodeTunnelRpcResponseFrame,
} from "@hosting-panel/contracts";
import {
  auditEvents,
  createDatabaseClient,
  DEFAULT_CLUSTER_ID,
  DEFAULT_FAULT_DOMAIN_ID,
  DEMO_IDS,
  desc,
  eq,
  hosts,
  type DatabaseClient,
} from "@hosting-panel/database";
import { InMemoryDockerSimulatorAdapter } from "@hosting-panel/docker-executor";
import { InMemoryHostSimulatorAdapter } from "@hosting-panel/host-agent";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createControlPlaneApp, type ControlPlaneAppHandle } from "../src/index.js";
import {
  computeSshHostKeyFingerprint,
  type SshConnectRequest,
  type SshExecResult,
  type SshSessionHandle,
  type SshTransportAdapter,
} from "../src/nodes/node-provisioning.service.js";

const MASTER_KEY = Buffer.alloc(32, 13);
const SAMPLE_WG_PUB_1 = Buffer.alloc(32, 31).toString("base64");
const SAMPLE_WG_PUB_2 = Buffer.alloc(32, 32).toString("base64");
const SAMPLE_WG_PUB_3 = Buffer.alloc(32, 33).toString("base64");
const SAMPLE_WG_PUB_4 = Buffer.alloc(32, 34).toString("base64");

const FAKE_HOST_KEY_BLOB = Buffer.concat([
  Buffer.from([0, 0, 0, 11]),
  Buffer.from("ssh-ed25519", "ascii"),
  Buffer.from("fedcba9876543210fedcba9876543210", "utf8"),
]);
const FAKE_HOST_KEY_FP = computeSshHostKeyFingerprint(FAKE_HOST_KEY_BLOB).fingerprintSha256;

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

describe("Wave 3B — Cluster Lifecycle, Fault Domains, Host Topology, NAT Profiles & Safe Delete API", () => {
  let dbClient: DatabaseClient;
  let app: ControlPlaneAppHandle;
  let adminToken: string;
  let hostingToken: string;
  let customerToken: string;
  let writtenSshFiles: Map<string, string>;

  const fakeSshTransport: SshTransportAdapter = {
    async connect(_req: SshConnectRequest): Promise<SshSessionHandle> {
      return {
        hostKeyAlgorithm: "ssh-ed25519",
        hostKeyFingerprintSha256: FAKE_HOST_KEY_FP,
        async writeFile(remotePath, content) {
          writtenSshFiles.set(
            remotePath,
            Buffer.isBuffer(content) ? content.toString("utf8") : content,
          );
        },
        async exec(_command): Promise<SshExecResult> {
          return { exitCode: 0, stdout: "", stderr: "" };
        },
        close() {
          // no-op
        },
      };
    },
  };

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
      readonly headers?: Record<string, string>;
    },
  ): Promise<{ status: number; body: T; raw: string }> {
    const headers: Record<string, string> = { ...(options?.headers ?? {}) };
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
    const parsed = (raw ? JSON.parse(raw) : {}) as T;
    expect(findForbiddenPublicDtoKeys(parsed)).toEqual([]);
    return { status: res.status, body: parsed, raw };
  }

  async function enrollRemoteWorker(params: {
    readonly clusterId: string;
    readonly faultDomainId: string;
    readonly label: string;
    readonly hostname: string;
    readonly ipv4Address: string;
    readonly intendedRoles: readonly ("worker" | "edge" | "data" | "control-plane")[];
    readonly wireguardPublicKey: string;
    readonly networkExposure?: "public-direct" | "nat-outbound" | "nat-port-forwarded";
    readonly privateIpv4?: string | null;
    readonly publicIpv4?: string | null;
    readonly wireguardEndpoint?: string | null;
  }): Promise<{
    readonly status: number;
    readonly enrollResponse: CompleteNodeEnrollmentResponse | ApiErrorEnvelope;
    readonly workerKeys: ReturnType<typeof generateEd25519IpcKeyPair>;
  }> {
    const issued = await apiCall<{ data: NodeEnrollmentCreatedDto }>(
      "POST",
      "/v1/nodes/enrollments",
      {
        token: adminToken,
        body: {
          clusterId: params.clusterId,
          faultDomainId: params.faultDomainId,
          label: params.label,
          intendedRoles: params.intendedRoles,
          ttlMinutes: 30,
        },
      },
    );
    expect(issued.status).toBe(201);

    const workerKeys = generateEd25519IpcKeyPair(params.label);
    const enroll = await apiCall<{ data: CompleteNodeEnrollmentResponse } | ApiErrorEnvelope>(
      "POST",
      "/v1/nodes/enroll",
      {
        body: {
          token: issued.body.data.enrollmentToken,
          hostname: params.hostname,
          ipv4Address: params.ipv4Address,
          ...(params.networkExposure !== undefined
            ? { networkExposure: params.networkExposure }
            : {}),
          ...(params.privateIpv4 !== undefined ? { privateIpv4: params.privateIpv4 } : {}),
          ...(params.publicIpv4 !== undefined ? { publicIpv4: params.publicIpv4 } : {}),
          ...(params.wireguardEndpoint !== undefined
            ? { wireguardEndpoint: params.wireguardEndpoint }
            : {}),
          wireguardPublicKey: params.wireguardPublicKey,
          ipcEd25519PublicKey: workerKeys.publicKeyPem,
          totalCpuMilli: 4000,
          totalMemoryBytes: "8589934592",
          totalStorageBytes: "107374182400",
        },
      },
    );
    return {
      status: enroll.status,
      enrollResponse:
        enroll.status === 201
          ? (enroll.body as { data: CompleteNodeEnrollmentResponse }).data
          : (enroll.body as ApiErrorEnvelope),
      workerKeys,
    };
  }

  beforeEach(async () => {
    writtenSshFiles = new Map();
    dbClient = createDatabaseClient({ mode: "pglite" });
    await dbClient.migrate();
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
      hostAgent: new InMemoryHostSimulatorAdapter(),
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
      sshTransportAdapter: fakeSshTransport,
      nodeProvisioningOptions: {
        dnsLookup: async () => [{ address: "172.16.20.105", family: 4 }],
        tunnelWaitMs: 250,
        tunnelPollMs: 50,
      },
    });

    adminToken = await devToken(DEMO_IDS.users.infra);
    hostingToken = await devToken(DEMO_IDS.users.hosting);
    customerToken = await devToken(DEMO_IDS.users.elena);
  });

  afterEach(async () => {
    await app.close();
    await dbClient.close();
  });

  it("enforces RBAC and full cluster CRUD lifecycle including operational params, counts, CIDR lock and safe delete guards", async () => {
    // Non-admins are strictly denied on all new cluster/fault-domain/host mutations
    for (const deniedToken of [customerToken, hostingToken]) {
      for (const [method, route, body] of [
        ["PATCH", `/v1/clusters/${DEFAULT_CLUSTER_ID}`, { name: "Hijacked" }],
        ["DELETE", `/v1/clusters/${DEFAULT_CLUSTER_ID}`, undefined],
        ["PATCH", `/v1/fault-domains/${DEFAULT_FAULT_DOMAIN_ID}`, { name: "Hijacked" }],
        ["DELETE", `/v1/fault-domains/${DEFAULT_FAULT_DOMAIN_ID}`, undefined],
        ["PATCH", `/v1/hosts/${DEMO_IDS.hosts.free}/topology`, { nodeRoles: ["worker"] }],
        ["DELETE", `/v1/hosts/${DEMO_IDS.hosts.free}`, undefined],
      ] as const) {
        const res = await apiCall<ApiErrorEnvelope>(method, route, { token: deniedToken, body });
        expect(res.status, `${method} ${route}`).toBe(403);
        expect(res.body.error.code).toBe("PERMISSION_DENIED");
      }
    }

    // Create cluster with operational parameters (description, region, listen port, MTU)
    const createRes = await apiCall<{ data: ClusterDto }>("POST", "/v1/clusters", {
      token: adminToken,
      body: {
        name: "Milan Edge Lab",
        slug: "milan-lab",
        description: "Primary Italian regional cluster",
        region: "eu-south-1",
        wireguardCidr: "10.210.0.0/24",
        wireguardListenPort: 51830,
        wireguardMtu: 1380,
      },
    });
    expect(createRes.status, createRes.raw).toBe(201);
    const cluster = createRes.body.data;
    expect(cluster).toMatchObject({
      name: "Milan Edge Lab",
      slug: "milan-lab",
      description: "Primary Italian regional cluster",
      region: "eu-south-1",
      wireguardCidr: "10.210.0.0/24",
      wireguardListenPort: 51830,
      wireguardMtu: 1380,
      defaultNodePoolId: null,
    });

    // Empty cluster allows changing WireGuard CIDR, name, MTU, region
    const patchEmpty = await apiCall<{ data: ClusterDto }>("PATCH", `/v1/clusters/${cluster.id}`, {
      token: adminToken,
      body: {
        name: "Milan Production",
        description: "Updated regional description",
        region: "eu-south-2",
        wireguardCidr: "10.211.0.0/24",
        wireguardListenPort: 51831,
        wireguardMtu: 1400,
      },
    });
    expect(patchEmpty.status, patchEmpty.raw).toBe(200);
    expect(patchEmpty.body.data).toMatchObject({
      id: cluster.id,
      name: "Milan Production",
      description: "Updated regional description",
      region: "eu-south-2",
      wireguardCidr: "10.211.0.0/24",
      wireguardListenPort: 51831,
      wireguardMtu: 1400,
    });

    // Add a fault domain and a pool in this cluster, then set defaultNodePoolId
    const fdRes = await apiCall<{ data: FaultDomainDto }>("POST", "/v1/fault-domains", {
      token: adminToken,
      body: {
        clusterId: cluster.id,
        name: "Milan Rack A",
        slug: "milan-rack-a",
        providerLabel: "on-prem",
      },
    });
    expect(fdRes.status).toBe(201);
    const fdId = fdRes.body.data.id;

    const poolRes = await apiCall<{ data: NodePoolDto }>("POST", "/v1/node-pools", {
      token: adminToken,
      body: {
        clusterId: cluster.id,
        name: "Milan Dedicated Pool",
        slug: "milan-dedicated",
        isolationPolicy: "dedicated",
      },
    });
    expect(poolRes.status).toBe(201);
    const poolId = poolRes.body.data.id;

    const patchDefaultPool = await apiCall<{ data: ClusterDto }>(
      "PATCH",
      `/v1/clusters/${cluster.id}`,
      {
        token: adminToken,
        body: { defaultNodePoolId: poolId },
      },
    );
    expect(patchDefaultPool.status).toBe(200);
    expect(patchDefaultPool.body.data.defaultNodePoolId).toBe(poolId);

    // GET /v1/clusters includes counts (nodeCount, poolCount, faultDomainCount)
    const listRes = await apiCall<{ data: ClusterDto[] }>("GET", "/v1/clusters", {
      token: adminToken,
    });
    expect(listRes.status).toBe(200);
    const listedMilan = listRes.body.data.find((c) => c.id === cluster.id);
    expect(listedMilan).toMatchObject({
      id: cluster.id,
      nodeCount: 0,
      poolCount: 1,
      faultDomainCount: 1,
      defaultNodePoolId: poolId,
      wireguardListenPort: 51831,
      wireguardMtu: 1400,
    });

    // DELETE default cluster is blocked with cluster_default_protected
    const deleteDefault = await apiCall<ApiErrorEnvelope>(
      "DELETE",
      `/v1/clusters/${DEFAULT_CLUSTER_ID}`,
      { token: adminToken },
    );
    expect(deleteDefault.status).toBe(409);
    expect(deleteDefault.body.error.code).toBe("RESOURCE_LOCKED");
    expect(deleteDefault.body.error.details[0]?.reason).toBe("cluster_default_protected");

    // DELETE cluster with pools is blocked with cluster_has_pools
    const deleteWithPools = await apiCall<ApiErrorEnvelope>(
      "DELETE",
      `/v1/clusters/${cluster.id}`,
      { token: adminToken },
    );
    expect(deleteWithPools.status).toBe(409);
    expect(deleteWithPools.body.error.code).toBe("RESOURCE_LOCKED");
    expect(deleteWithPools.body.error.details[0]?.reason).toBe("cluster_has_pools");

    // Enroll a worker into this cluster -> CIDR becomes locked, and DELETE reports cluster_has_nodes
    const enrolled = await enrollRemoteWorker({
      clusterId: cluster.id,
      faultDomainId: fdId,
      label: "milan-worker-1",
      hostname: "milan-worker-1.internal",
      ipv4Address: "203.0.113.41",
      intendedRoles: ["worker"],
      wireguardPublicKey: SAMPLE_WG_PUB_1,
    });
    expect(enrolled.status).toBe(201);
    const workerId = (enrolled.enrollResponse as CompleteNodeEnrollmentResponse).nodeId;

    const cidrLocked = await apiCall<ApiErrorEnvelope>(
      "PATCH",
      `/v1/clusters/${cluster.id}`,
      {
        token: adminToken,
        body: { wireguardCidr: "10.212.0.0/24" },
      },
    );
    expect(cidrLocked.status).toBe(409);
    expect(cidrLocked.body.error.code).toBe("RESOURCE_LOCKED");
    expect(cidrLocked.body.error.details[0]?.reason).toBe("cluster_cidr_locked");

    const deleteWithNodes = await apiCall<ApiErrorEnvelope>(
      "DELETE",
      `/v1/clusters/${cluster.id}`,
      { token: adminToken },
    );
    expect(deleteWithNodes.status).toBe(409);
    expect(deleteWithNodes.body.error.code).toBe("RESOURCE_LOCKED");
    expect(deleteWithNodes.body.error.details[0]?.reason).toBe("cluster_has_nodes");

    // Create a brand new empty cluster (with an empty fault domain) and delete it cleanly
    const emptyClusterRes = await apiCall<{ data: ClusterDto }>("POST", "/v1/clusters", {
      token: adminToken,
      body: { name: "Temporary Cluster", slug: "temp-cluster" },
    });
    expect(emptyClusterRes.status).toBe(201);
    const emptyClusterId = emptyClusterRes.body.data.id;

    const emptyFdRes = await apiCall<{ data: FaultDomainDto }>("POST", "/v1/fault-domains", {
      token: adminToken,
      body: {
        clusterId: emptyClusterId,
        name: "Temp FD",
        slug: "temp-fd",
        providerLabel: "self-hosted",
      },
    });
    expect(emptyFdRes.status).toBe(201);

    const deletedCluster = await apiCall<{ data: ClusterDto }>(
      "DELETE",
      `/v1/clusters/${emptyClusterId}`,
      { token: adminToken },
    );
    expect(deletedCluster.status).toBe(200);
    expect(deletedCluster.body.data.id).toBe(emptyClusterId);

    // Verify cluster.update & cluster.delete audit events exist
    const audits = await dbClient.db
      .select({ action: auditEvents.action, targetId: auditEvents.targetId })
      .from(auditEvents)
      .orderBy(desc(auditEvents.timestamp))
      .limit(20);
    expect(audits.some((a) => a.action === "cluster.update" && a.targetId === cluster.id)).toBe(true);
    expect(audits.some((a) => a.action === "cluster.delete" && a.targetId === emptyClusterId)).toBe(
      true,
    );

    // Clean up worker check: GET /v1/hosts/:workerId returns clusterName and defaultNodePoolId assignment
    const hostRes = await apiCall<{ data: HostDto }>("GET", `/v1/hosts/${workerId}`, {
      token: adminToken,
    });
    expect(hostRes.status).toBe(200);
    expect(hostRes.body.data).toMatchObject({
      id: workerId,
      clusterId: cluster.id,
      clusterName: "Milan Production",
      faultDomainId: fdId,
      faultDomainName: "Milan Rack A",
      nodePoolId: poolId,
    });
  });

  it("supports fault domain update and safe delete guards", async () => {
    const clusterRes = await apiCall<{ data: ClusterDto }>("POST", "/v1/clusters", {
      token: adminToken,
      body: { name: "Rome Cluster", slug: "rome-cluster", wireguardCidr: "10.215.0.0/24" },
    });
    expect(clusterRes.status).toBe(201);
    const clusterId = clusterRes.body.data.id;

    const fdRes = await apiCall<{ data: FaultDomainDto }>("POST", "/v1/fault-domains", {
      token: adminToken,
      body: {
        clusterId,
        name: "Rack 1",
        slug: "rack-1",
        providerLabel: "datacenter-a",
      },
    });
    expect(fdRes.status).toBe(201);
    const fdId = fdRes.body.data.id;

    // PATCH fault domain
    const updatedFd = await apiCall<{ data: FaultDomainDto }>(
      "PATCH",
      `/v1/fault-domains/${fdId}`,
      {
        token: adminToken,
        body: { name: "Rack 1 Primary", providerLabel: "hetzner" },
      },
    );
    expect(updatedFd.status).toBe(200);
    expect(updatedFd.body.data).toMatchObject({
      id: fdId,
      name: "Rack 1 Primary",
      providerLabel: "hetzner",
    });

    // DELETE default fault domain is blocked
    const deleteDefaultFd = await apiCall<ApiErrorEnvelope>(
      "DELETE",
      `/v1/fault-domains/${DEFAULT_FAULT_DOMAIN_ID}`,
      { token: adminToken },
    );
    expect(deleteDefaultFd.status).toBe(409);
    expect(deleteDefaultFd.body.error.code).toBe("RESOURCE_LOCKED");
    expect(deleteDefaultFd.body.error.details[0]?.reason).toBe("fault_domain_default_protected");

    // Enroll a worker into fdId -> DELETE blocked by fault_domain_has_nodes
    const enrolled = await enrollRemoteWorker({
      clusterId,
      faultDomainId: fdId,
      label: "rome-worker-1",
      hostname: "rome-worker-1.internal",
      ipv4Address: "203.0.113.55",
      intendedRoles: ["worker"],
      wireguardPublicKey: SAMPLE_WG_PUB_1,
    });
    expect(enrolled.status).toBe(201);

    const deleteBusyFd = await apiCall<ApiErrorEnvelope>(
      "DELETE",
      `/v1/fault-domains/${fdId}`,
      { token: adminToken },
    );
    expect(deleteBusyFd.status).toBe(409);
    expect(deleteBusyFd.body.error.code).toBe("RESOURCE_LOCKED");
    expect(deleteBusyFd.body.error.details[0]?.reason).toBe("fault_domain_has_nodes");

    // Create second empty fault domain and delete it cleanly
    const fd2Res = await apiCall<{ data: FaultDomainDto }>("POST", "/v1/fault-domains", {
      token: adminToken,
      body: {
        clusterId,
        name: "Rack 2",
        slug: "rack-2",
        providerLabel: "ovh",
      },
    });
    expect(fd2Res.status).toBe(201);
    const fd2Id = fd2Res.body.data.id;

    const deletedFd2 = await apiCall<{ data: FaultDomainDto }>(
      "DELETE",
      `/v1/fault-domains/${fd2Id}`,
      { token: adminToken },
    );
    expect(deletedFd2.status).toBe(200);
    expect(deletedFd2.body.data.id).toBe(fd2Id);
  });

  it("handles NAT enrollment, custom WireGuard port/MTU, Edge+NAT refusal, and cross-cluster pool mismatch details", async () => {
    // Configure local Control Plane host with a public IPv4 so controlPlaneWireguardEndpoint uses cluster port
    await dbClient.db
      .update(hosts)
      .set({ publicIpv4: "198.51.100.10", networkExposure: "public-direct" })
      .where(eq(hosts.id, DEMO_IDS.hosts.acme));

    // Create two custom clusters with distinct WG ports/MTUs
    const natClusterRes = await apiCall<{ data: ClusterDto }>("POST", "/v1/clusters", {
      token: adminToken,
      body: {
        name: "Private Office LAN",
        slug: "office-lan",
        wireguardCidr: "10.220.0.0/24",
        wireguardListenPort: 51845,
        wireguardMtu: 1360,
      },
    });
    expect(natClusterRes.status).toBe(201);
    const natCluster = natClusterRes.body.data;

    const otherClusterRes = await apiCall<{ data: ClusterDto }>("POST", "/v1/clusters", {
      token: adminToken,
      body: {
        name: "Cloud Core EU",
        slug: "cloud-core-eu",
        wireguardCidr: "10.221.0.0/24",
        wireguardListenPort: 51846,
        wireguardMtu: 1420,
      },
    });
    expect(otherClusterRes.status).toBe(201);
    const otherCluster = otherClusterRes.body.data;

    const natFdRes = await apiCall<{ data: FaultDomainDto }>("POST", "/v1/fault-domains", {
      token: adminToken,
      body: {
        clusterId: natCluster.id,
        name: "Office Rack",
        slug: "office-rack",
        providerLabel: "on-prem",
      },
    });
    expect(natFdRes.status).toBe(201);
    const natFdId = natFdRes.body.data.id;

    // 1. Enroll NAT IP (172.16.20.105) into custom cluster without defaultNodePoolId
    const natWorker = await enrollRemoteWorker({
      clusterId: natCluster.id,
      faultDomainId: natFdId,
      label: "nat-worker-01",
      hostname: "nat-worker-01.lan",
      ipv4Address: "172.16.20.105",
      intendedRoles: ["worker"],
      wireguardPublicKey: SAMPLE_WG_PUB_1,
    });
    expect(natWorker.status).toBe(201);
    const natEnrollData = natWorker.enrollResponse as CompleteNodeEnrollmentResponse;
    expect(natEnrollData.wireguardListenPort).toBe(51845);
    expect(natEnrollData.wireguardMtu).toBe(1360);
    expect(natEnrollData.wireguardCidr).toBe("10.220.0.0/24");
    expect(natEnrollData.wireguardIp).toBe("10.220.0.2");
    if (natEnrollData.controlPlaneWireguardEndpoint) {
      expect(natEnrollData.controlPlaneWireguardEndpoint).toBe("198.51.100.10:51845");
    }

    const natHostRes = await apiCall<{ data: HostDto }>(
      "GET",
      `/v1/hosts/${natEnrollData.nodeId}`,
      { token: adminToken },
    );
    expect(natHostRes.status).toBe(200);
    expect(natHostRes.body.data).toMatchObject({
      id: natEnrollData.nodeId,
      clusterId: natCluster.id,
      clusterName: "Private Office LAN",
      networkExposure: "nat-outbound",
      privateIpv4: "172.16.20.105",
      publicIpv4: null,
      wireguardEndpoint: null,
      nodePoolId: null,
    });

    // 2. Enrolling a NAT worker with the "edge" role is rejected with nat_node_cannot_be_public_edge
    const natEdgeRejected = await enrollRemoteWorker({
      clusterId: natCluster.id,
      faultDomainId: natFdId,
      label: "nat-edge-bad",
      hostname: "nat-edge-bad.lan",
      ipv4Address: "172.16.20.106",
      intendedRoles: ["edge", "worker"],
      wireguardPublicKey: SAMPLE_WG_PUB_2,
    });
    expect(natEdgeRejected.status).toBe(400);
    const natEdgeErr = natEdgeRejected.enrollResponse as ApiErrorEnvelope;
    expect(natEdgeErr.error.code).toBe("VALIDATION_ERROR");
    expect(natEdgeErr.error.details[0]?.reason).toBe("nat_node_cannot_be_public_edge");

    // 3. Cross-cluster pool assignment returns 400 VALIDATION_ERROR with cluster_mismatch + human-readable cluster names
    const otherPoolRes = await apiCall<{ data: NodePoolDto }>("POST", "/v1/node-pools", {
      token: adminToken,
      body: {
        clusterId: otherCluster.id,
        name: "Cloud EU Workers",
        slug: "cloud-eu-workers",
        isolationPolicy: "dedicated",
      },
    });
    expect(otherPoolRes.status).toBe(201);
    const otherPool = otherPoolRes.body.data;

    const mismatchAssign = await apiCall<ApiErrorEnvelope>(
      "POST",
      `/v1/node-pools/${otherPool.id}/nodes`,
      {
        token: adminToken,
        body: { hostId: natEnrollData.nodeId },
      },
    );
    expect(mismatchAssign.status).toBe(400);
    expect(mismatchAssign.body.error.code).toBe("VALIDATION_ERROR");
    expect(mismatchAssign.body.error.details[0]).toMatchObject({
      field: "hostId",
      reason: "cluster_mismatch",
    });
    expect(mismatchAssign.body.error.message).toContain("Private Office LAN");
    expect(mismatchAssign.body.error.message).toContain("Cloud Core EU");

    // 4. Provisioning API validates NAT + Edge, nat-port-forwarded without publicIpv4, cross-cluster poolId, and passes flags
    const badProvEdge = await apiCall<ApiErrorEnvelope>("POST", "/v1/nodes/provisioning/jobs", {
      token: adminToken,
      body: {
        clusterId: natCluster.id,
        faultDomainId: natFdId,
        label: "bad-prov-nat-edge",
        intendedRoles: ["edge"],
        networkExposure: "nat-outbound",
        ssh: {
          host: "172.16.20.105",
          authMode: "password",
          sshPassword: "ephemeral-secret-password",
        },
        confirmedHostKeyFingerprintSha256: FAKE_HOST_KEY_FP,
      },
    });
    expect(badProvEdge.status).toBe(400);
    expect(badProvEdge.body.error.details[0]?.reason).toBe("nat_node_cannot_be_public_edge");

    const badProvPortFwd = await apiCall<ApiErrorEnvelope>("POST", "/v1/nodes/provisioning/jobs", {
      token: adminToken,
      body: {
        clusterId: natCluster.id,
        faultDomainId: natFdId,
        label: "bad-prov-port-fwd",
        intendedRoles: ["worker"],
        networkExposure: "nat-port-forwarded",
        publicIpv4: "192.168.1.50",
        ssh: {
          host: "172.16.20.105",
          authMode: "password",
          sshPassword: "ephemeral-secret-password",
        },
        confirmedHostKeyFingerprintSha256: FAKE_HOST_KEY_FP,
      },
    });
    expect(badProvPortFwd.status).toBe(400);
    expect(badProvPortFwd.body.error.details[0]?.reason).toBe("public_ipv4_required");

    const badProvPublicDirectPrivatePublicIp = await apiCall<ApiErrorEnvelope>(
      "POST",
      "/v1/nodes/provisioning/jobs",
      {
        token: adminToken,
        body: {
          clusterId: natCluster.id,
          faultDomainId: natFdId,
          label: "bad-prov-public-direct-1",
          intendedRoles: ["worker"],
          networkExposure: "public-direct",
          publicIpv4: "10.0.0.15",
          ssh: {
            host: "172.16.20.105",
            authMode: "password",
            sshPassword: "ephemeral-secret-password",
          },
          confirmedHostKeyFingerprintSha256: FAKE_HOST_KEY_FP,
        },
      },
    );
    expect(badProvPublicDirectPrivatePublicIp.status).toBe(400);
    expect(badProvPublicDirectPrivatePublicIp.body.error.details[0]).toMatchObject({
      field: "publicIpv4",
      reason: "public_ipv4_required",
    });

    const badProvPublicDirectPrivateIpv4 = await apiCall<ApiErrorEnvelope>(
      "POST",
      "/v1/nodes/provisioning/jobs",
      {
        token: adminToken,
        body: {
          clusterId: natCluster.id,
          faultDomainId: natFdId,
          label: "bad-prov-public-direct-2",
          intendedRoles: ["worker"],
          networkExposure: "public-direct",
          ipv4Address: "172.16.20.105",
          ssh: {
            host: "172.16.20.105",
            authMode: "password",
            sshPassword: "ephemeral-secret-password",
          },
          confirmedHostKeyFingerprintSha256: FAKE_HOST_KEY_FP,
        },
      },
    );
    expect(badProvPublicDirectPrivateIpv4.status).toBe(400);
    expect(badProvPublicDirectPrivateIpv4.body.error.details[0]).toMatchObject({
      field: "publicIpv4",
      reason: "public_ipv4_required",
    });

    const badProvPool = await apiCall<ApiErrorEnvelope>("POST", "/v1/nodes/provisioning/jobs", {
      token: adminToken,
      body: {
        clusterId: natCluster.id,
        faultDomainId: natFdId,
        nodePoolId: otherPool.id,
        label: "bad-prov-pool",
        intendedRoles: ["worker"],
        networkExposure: "nat-outbound",
        ssh: {
          host: "172.16.20.105",
          authMode: "password",
          sshPassword: "ephemeral-secret-password",
        },
        confirmedHostKeyFingerprintSha256: FAKE_HOST_KEY_FP,
      },
    });
    expect(badProvPool.status).toBe(400);
    expect(badProvPool.body.error.details[0]).toMatchObject({
      field: "nodePoolId",
      reason: "cluster_mismatch",
    });

    // Valid NAT port-forwarded provisioning job passes --wg-port, --network-exposure, --public-ipv4 into runner script
    const okProv = await apiCall<{ data: NodeProvisioningJobDto }>(
      "POST",
      "/v1/nodes/provisioning/jobs",
      {
        token: adminToken,
        body: {
          clusterId: natCluster.id,
          faultDomainId: natFdId,
          label: "ok-prov-port-fwd",
          intendedRoles: ["worker", "edge"],
          networkExposure: "nat-port-forwarded",
          publicIpv4: "198.51.100.77",
          ssh: {
            host: "172.16.20.105",
            authMode: "password",
            sshPassword: "ephemeral-secret-password",
          },
          confirmedHostKeyFingerprintSha256: FAKE_HOST_KEY_FP,
        },
      },
    );
    expect(okProv.status).toBe(202);
    // Wait briefly for runner.sh to be written via fakeSshTransport
    const deadline = Date.now() + 2_000;
    let runnerScriptContent = "";
    while (Date.now() < deadline) {
      const entry = [...writtenSshFiles.entries()].find(([k]) => k.endsWith("/runner.sh"));
      if (entry) {
        runnerScriptContent = entry[1];
        break;
      }
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(runnerScriptContent).toContain("--wg-port '51845'");
    expect(runnerScriptContent).toContain("--network-exposure 'nat-port-forwarded'");
    expect(runnerScriptContent).toContain("--public-ipv4 '198.51.100.77'");

    // Bootstrap info exposes wireguardMtu
    const bootstrapInfo = await apiCall<{ data: ControlPlaneBootstrapInfoDto }>(
      "GET",
      "/v1/nodes/bootstrap-info",
      { token: adminToken },
    );
    expect(bootstrapInfo.status).toBe(200);
    expect(bootstrapInfo.body.data.wireguardMtu).toBe(1420);
  });

  it("updates host topology across clusters and NAT exposure profiles while enforcing Edge+NAT invariant", async () => {
    const clusterA = (
      await apiCall<{ data: ClusterDto }>("POST", "/v1/clusters", {
        token: adminToken,
        body: { name: "Cluster Alpha", slug: "cluster-alpha", wireguardCidr: "10.225.0.0/24" },
      })
    ).body.data;
    const fdA = (
      await apiCall<{ data: FaultDomainDto }>("POST", "/v1/fault-domains", {
        token: adminToken,
        body: { clusterId: clusterA.id, name: "Alpha FD", slug: "alpha-fd", providerLabel: "lan" },
      })
    ).body.data;

    const clusterB = (
      await apiCall<{ data: ClusterDto }>("POST", "/v1/clusters", {
        token: adminToken,
        body: { name: "Cluster Beta", slug: "cluster-beta", wireguardCidr: "10.226.0.0/24" },
      })
    ).body.data;
    const fdB = (
      await apiCall<{ data: FaultDomainDto }>("POST", "/v1/fault-domains", {
        token: adminToken,
        body: { clusterId: clusterB.id, name: "Beta FD", slug: "beta-fd", providerLabel: "hetzner" },
      })
    ).body.data;

    // Enroll NAT outbound worker in Cluster Alpha
    const enrolled = await enrollRemoteWorker({
      clusterId: clusterA.id,
      faultDomainId: fdA.id,
      label: "topo-worker-1",
      hostname: "topo-worker-1.lan",
      ipv4Address: "172.16.20.110",
      intendedRoles: ["worker"],
      wireguardPublicKey: SAMPLE_WG_PUB_1,
    });
    expect(enrolled.status).toBe(201);
    const hostId = (enrolled.enrollResponse as CompleteNodeEnrollmentResponse).nodeId;

    // Reject adding "edge" role while host is nat-outbound
    const rejectEdge = await apiCall<ApiErrorEnvelope>("PATCH", `/v1/hosts/${hostId}/topology`, {
      token: adminToken,
      body: { nodeRoles: ["worker", "edge"] },
    });
    expect(rejectEdge.status).toBe(400);
    expect(rejectEdge.body.error.code).toBe("VALIDATION_ERROR");
    expect(rejectEdge.body.error.details[0]?.reason).toBe("nat_node_cannot_be_public_edge");

    // Reject invalid / private wireguardEndpoint with structured wireguard_endpoint_invalid reason
    const rejectBadWgEndpoint = await apiCall<ApiErrorEnvelope>(
      "PATCH",
      `/v1/hosts/${hostId}/topology`,
      {
        token: adminToken,
        body: {
          networkExposure: "nat-port-forwarded",
          publicIpv4: "203.0.113.90",
          wireguardEndpoint: "192.168.1.50:51820",
        },
      },
    );
    expect(rejectBadWgEndpoint.status).toBe(400);
    expect(rejectBadWgEndpoint.body.error.code).toBe("VALIDATION_ERROR");
    expect(rejectBadWgEndpoint.body.error.details[0]?.reason).toBe("wireguard_endpoint_invalid");

    // Switch nat-outbound -> nat-port-forwarded with publicIpv4 and add edge role in one step
    const promoteEdge = await apiCall<{ data: HostDto }>("PATCH", `/v1/hosts/${hostId}/topology`, {
      token: adminToken,
      body: {
        networkExposure: "nat-port-forwarded",
        publicIpv4: "203.0.113.90",
        wireguardEndpoint: "203.0.113.90:51820",
        nodeRoles: ["worker", "edge"],
      },
    });
    expect(promoteEdge.status, promoteEdge.raw).toBe(200);
    expect(promoteEdge.body.data).toMatchObject({
      id: hostId,
      clusterId: clusterA.id,
      clusterName: "Cluster Alpha",
      networkExposure: "nat-port-forwarded",
      privateIpv4: "172.16.20.110",
      publicIpv4: "203.0.113.90",
      wireguardEndpoint: "203.0.113.90:51820",
      nodeRoles: ["worker", "edge"],
    });

    // Move host from Cluster Alpha -> Cluster Beta (updates clusterId, faultDomainId, re-allocates WG IP)
    const moveCluster = await apiCall<{ data: HostDto }>("PATCH", `/v1/hosts/${hostId}/topology`, {
      token: adminToken,
      body: {
        clusterId: clusterB.id,
        faultDomainId: fdB.id,
      },
    });
    expect(moveCluster.status, moveCluster.raw).toBe(200);
    expect(moveCluster.body.data).toMatchObject({
      id: hostId,
      clusterId: clusterB.id,
      clusterName: "Cluster Beta",
      faultDomainId: fdB.id,
      faultDomainName: "Beta FD",
      wireguardIp: "10.226.0.2",
      nodePoolId: null,
    });
  });

  it("enforces host safe delete blockers and performs offline/online remote worker cleanup with tunnel teardown", async () => {
    const cluster = (
      await apiCall<{ data: ClusterDto }>("POST", "/v1/clusters", {
        token: adminToken,
        body: { name: "Decommission Cluster", slug: "decomm-cluster", wireguardCidr: "10.230.0.0/24" },
      })
    ).body.data;
    const fd = (
      await apiCall<{ data: FaultDomainDto }>("POST", "/v1/fault-domains", {
        token: adminToken,
        body: { clusterId: cluster.id, name: "Decomm FD", slug: "decomm-fd", providerLabel: "test" },
      })
    ).body.data;

    // 1. Deleting local Control Plane host is blocked with host_is_control_plane
    const deleteCp = await apiCall<ApiErrorEnvelope>(
      "DELETE",
      `/v1/hosts/${DEMO_IDS.hosts.acme}`,
      { token: adminToken },
    );
    expect(deleteCp.status).toBe(409);
    expect(deleteCp.body.error.code).toBe("RESOURCE_LOCKED");
    expect(deleteCp.body.error.details[0]?.reason).toBe("host_is_control_plane");

    // 2. Deleting a remote worker with an active host allocation is blocked with host_has_active_workloads
    const busyWorker = await enrollRemoteWorker({
      clusterId: cluster.id,
      faultDomainId: fd.id,
      label: "busy-worker",
      hostname: "busy-worker.internal",
      ipv4Address: "203.0.113.101",
      intendedRoles: ["worker"],
      wireguardPublicKey: SAMPLE_WG_PUB_1,
    });
    expect(busyWorker.status).toBe(201);
    const busyHostId = (busyWorker.enrollResponse as CompleteNodeEnrollmentResponse).nodeId;

    const allocRes = await apiCall("POST", `/v1/hosts/${busyHostId}/allocations`, {
      token: adminToken,
      body: {
        organizationId: DEMO_IDS.organizations.acme,
        hostingMode: "dedicated",
      },
    });
    expect(allocRes.status).toBe(201);

    const deleteBusy = await apiCall<ApiErrorEnvelope>("DELETE", `/v1/hosts/${busyHostId}`, {
      token: adminToken,
    });
    expect(deleteBusy.status).toBe(409);
    expect(deleteBusy.body.error.code).toBe("RESOURCE_LOCKED");
    expect(deleteBusy.body.error.details[0]?.reason).toBe("host_has_active_workloads");
    expect(deleteBusy.body.error.message).toContain("1 active allocation(s)");

    // 3. Deleting a clean offline worker with ?cleanupRemote=true returns skipped_offline + manualCleanupCommand
    const offlineWorker = await enrollRemoteWorker({
      clusterId: cluster.id,
      faultDomainId: fd.id,
      label: "offline-worker",
      hostname: "offline-worker.internal",
      ipv4Address: "203.0.113.102",
      intendedRoles: ["worker"],
      wireguardPublicKey: SAMPLE_WG_PUB_2,
    });
    expect(offlineWorker.status).toBe(201);
    const offlineHostId = (offlineWorker.enrollResponse as CompleteNodeEnrollmentResponse).nodeId;

    const deleteOffline = await apiCall<{ data: DeleteHostResultDto }>(
      "DELETE",
      `/v1/hosts/${offlineHostId}?cleanupRemote=true`,
      { token: adminToken },
    );
    expect(deleteOffline.status, deleteOffline.raw).toBe(200);
    expect(deleteOffline.body.data).toMatchObject({
      hostId: offlineHostId,
      deleted: true,
      remoteCleanupAttempted: true,
      remoteCleanupStatus: "skipped_offline",
    });
    expect(deleteOffline.body.data.manualCleanupCommand).toContain(
      "sudo test -x /usr/local/sbin/hp-decommission-worker",
    );
    expect(deleteOffline.body.data.manualCleanupCommand).toContain(
      "sudo test -f /etc/hosting-panel/worker-mode",
    );
    expect(deleteOffline.body.data.manualCleanupCommand).toContain("exit 1");

    const goneOffline = await apiCall<ApiErrorEnvelope>("GET", `/v1/hosts/${offlineHostId}`, {
      token: adminToken,
    });
    expect(goneOffline.status).toBe(404);

    // 4. Deleting an online worker with { cleanupRemote: true } invokes /v1/worker/decommission -> scheduled + disconnects tunnel
    const onlineWorker = await enrollRemoteWorker({
      clusterId: cluster.id,
      faultDomainId: fd.id,
      label: "online-worker",
      hostname: "online-worker.internal",
      ipv4Address: "203.0.113.103",
      intendedRoles: ["worker"],
      wireguardPublicKey: SAMPLE_WG_PUB_3,
    });
    expect(onlineWorker.status).toBe(201);
    const onlineEnrollData = onlineWorker.enrollResponse as CompleteNodeEnrollmentResponse;
    const onlineHostId = onlineEnrollData.nodeId;

    const cpKeyring: IpcVerificationKeyring = {
      [onlineEnrollData.controlPlaneKeyId]: {
        keyId: onlineEnrollData.controlPlaneKeyId,
        algorithm: "ed25519",
        publicKey: onlineEnrollData.controlPlaneEd25519PublicKey,
      },
    };
    const cpNonceCache = new IpcNonceReplayCache();
    const receivedRpcs: NodeTunnelRpcRequestFrame[] = [];
    let hostStatusDuringDecommission: string | null = null;
    const streamPath = `/v1/internal/node-tunnel/${onlineHostId}/stream?component=host-agent`;
    const streamHeaders = signIpcRequest({
      method: "GET",
      pathWithQuery: streamPath,
      key: onlineWorker.workerKeys.signingKey,
    });
    const parsedBase = new URL(app.baseUrl!);
    let sseBuffer = "";

    const tunnelConn = await new Promise<{ close: () => void }>((resolveReady, rejectReady) => {
      const sseReq = http.request(
        {
          hostname: parsedBase.hostname,
          port: Number(parsedBase.port),
          path: streamPath,
          method: "GET",
          headers: streamHeaders,
        },
        (res) => {
          if (res.statusCode !== 200) {
            rejectReady(new Error(`Unexpected SSE status: ${String(res.statusCode)}`));
            return;
          }
          res.setEncoding("utf8");
          res.on("data", (chunk: string) => {
            sseBuffer += chunk;
            const parsed = parseSseChunks(sseBuffer);
            sseBuffer = parsed.rest;
            for (const ev of parsed.events) {
              if (ev.event === "ready") {
                resolveReady({
                  close: () => {
                    res.destroy();
                    sseReq.destroy();
                  },
                });
              } else if (ev.event === "rpc") {
                const rpcFrame = NodeTunnelRpcRequestFrameSchema.parse(JSON.parse(ev.data));
                const rawBody = Buffer.from(rpcFrame.bodyBase64, "base64");
                const verified = verifyIpcRequest({
                  method: rpcFrame.method,
                  pathWithQuery: rpcFrame.pathWithQuery,
                  headers: rpcFrame.headers,
                  body: rawBody,
                  keyring: cpKeyring,
                  nonceCache: cpNonceCache,
                });
                expect(verified.ok).toBe(true);
                receivedRpcs.push(rpcFrame);

                void (async () => {
                  let statusCode = 200;
                  let responseBody: unknown;
                  if (rpcFrame.pathWithQuery === "/v1/worker/decommission") {
                    const [row] = await dbClient.db
                      .select({ status: hosts.status })
                      .from(hosts)
                      .where(eq(hosts.id, onlineHostId))
                      .limit(1);
                    hostStatusDuringDecommission = row?.status ?? null;
                    responseBody = {
                      data: {
                        hostId: onlineHostId,
                        accepted: true,
                        scheduledUnitsStopped: [
                          "hp-docker-executor.service",
                          "hp-host-agent.service",
                          "wg-quick@hp-wg0.service",
                        ],
                        message: "Scheduled asynchronous worker decommission.",
                      },
                    };
                  } else if (rpcFrame.pathWithQuery === "/v1/wireguard/reconcile") {
                    responseBody = {
                      data: {
                        interfaceName: "hp-wg0",
                        applied: true,
                        peerCount: 0,
                        activePeerCount: 0,
                        status: "applied",
                        message: null,
                      },
                    };
                  } else {
                    statusCode = 404;
                    responseBody = {
                      error: {
                        code: "NOT_FOUND",
                        message: "Not found",
                        requestId: "r",
                        retryable: false,
                        details: [],
                      },
                    };
                  }

                  const replyFrame: NodeTunnelRpcResponseFrame = {
                    type: "rpc_response",
                    requestId: rpcFrame.requestId,
                    statusCode,
                    headers: { "content-type": "application/json" },
                    bodyBase64: Buffer.from(JSON.stringify(responseBody), "utf8").toString(
                      "base64",
                    ),
                  };
                  const replyBodyStr = JSON.stringify(replyFrame);
                  const replyPath = `/v1/internal/node-tunnel/${onlineHostId}/reply/${rpcFrame.requestId}`;
                  const replyHeaders = signIpcRequest({
                    method: "POST",
                    pathWithQuery: replyPath,
                    body: replyBodyStr,
                    key: onlineWorker.workerKeys.signingKey,
                  });
                  await fetch(`${app.baseUrl!}${replyPath}`, {
                    method: "POST",
                    headers: {
                      "Content-Type": "application/json",
                      ...replyHeaders,
                    },
                    body: replyBodyStr,
                  });
                })();
              }
            }
          });
        },
      );
      sseReq.on("error", rejectReady);
      sseReq.end();
    });

    try {
      expect(app.nodeTunnelHub.isConnected(onlineHostId, "host-agent")).toBe(true);

      const deleteOnline = await apiCall<{ data: DeleteHostResultDto }>(
        "DELETE",
        `/v1/hosts/${onlineHostId}`,
        {
          token: adminToken,
          body: { cleanupRemote: true },
        },
      );
      expect(deleteOnline.status, deleteOnline.raw).toBe(200);
      expect(deleteOnline.body.data).toMatchObject({
        hostId: onlineHostId,
        deleted: true,
        remoteCleanupAttempted: true,
        remoteCleanupStatus: "scheduled",
      });
      expect(receivedRpcs.some((r) => r.pathWithQuery === "/v1/worker/decommission")).toBe(true);
      expect(hostStatusDuringDecommission).toBe("drained");
      expect(app.nodeTunnelHub.isConnected(onlineHostId)).toBe(false);

      const goneOnline = await apiCall<ApiErrorEnvelope>("GET", `/v1/hosts/${onlineHostId}`, {
        token: adminToken,
      });
      expect(goneOnline.status).toBe(404);
    } finally {
      tunnelConn.close();
    }

    // 5. Deleting a clean worker without cleanupRemote returns not_requested
    const cleanWorker = await enrollRemoteWorker({
      clusterId: cluster.id,
      faultDomainId: fd.id,
      label: "clean-worker-no-cleanup",
      hostname: "clean-worker.internal",
      ipv4Address: "203.0.113.104",
      intendedRoles: ["worker"],
      wireguardPublicKey: SAMPLE_WG_PUB_4,
    });
    expect(cleanWorker.status).toBe(201);
    const cleanHostId = (cleanWorker.enrollResponse as CompleteNodeEnrollmentResponse).nodeId;

    const deleteNoCleanup = await apiCall<{ data: DeleteHostResultDto }>(
      "DELETE",
      `/v1/hosts/${cleanHostId}`,
      { token: adminToken },
    );
    expect(deleteNoCleanup.status).toBe(200);
    expect(deleteNoCleanup.body.data).toMatchObject({
      hostId: cleanHostId,
      deleted: true,
      remoteCleanupAttempted: false,
      remoteCleanupStatus: "not_requested",
      remoteCleanupMessage: null,
    });
  });
});
