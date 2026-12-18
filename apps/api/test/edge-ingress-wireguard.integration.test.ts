import { randomUUID } from "node:crypto";
import {
  EDGE_UPSTREAM_PORT_MAX,
  EDGE_UPSTREAM_PORT_MIN,
  NodeTunnelRpcRequestFrameSchema,
  findForbiddenPublicDtoKeys,
  generateEd25519IpcKeyPair,
  type ClusterDto,
  type CompleteNodeEnrollmentResponse,
  type FaultDomainDto,
  type IpcVerificationKeyring,
  type NodeEnrollmentCreatedDto,
  type NodeTunnelRpcRequestFrame,
} from "@hosting-panel/contracts";
import {
  DEMO_IDS,
  createDatabaseClient,
  ensureWordpressTemplate,
  eq,
  hosts,
  operations,
  putAcmeChallenge,
  type DatabaseClient,
} from "@hosting-panel/database";
import {
  DockerExecutorIpcServer,
  InMemoryDockerSimulatorAdapter,
} from "@hosting-panel/docker-executor";
import {
  HostAgentIpcServer,
  InMemoryHostSimulatorAdapter,
} from "@hosting-panel/host-agent";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createControlPlaneApp, type ControlPlaneAppHandle } from "../src/create-app.js";
import { buildSiteEdgeRouteKey } from "../src/edge/edge-route-reconciler.service.js";
import type { SshSessionHandle, SshTransportAdapter } from "../src/nodes/node-provisioning.service.js";
import { computeSshHostKeyFingerprint } from "../src/nodes/node-provisioning.service.js";

const MASTER_KEY = Buffer.alloc(32, 42);
const CP_WG_PUB = Buffer.alloc(32, 101).toString("base64");
const NAT_WORKER_WG_PUB = Buffer.alloc(32, 102).toString("base64");
const REMOTE_EDGE_WG_PUB = Buffer.alloc(32, 103).toString("base64");
const PROVISIONED_EDGE_WG_PUB = Buffer.alloc(32, 104).toString("base64");
const PROMO_WORKER_WG_PUB = Buffer.alloc(32, 105).toString("base64");
const MANUAL_EDGE_WG_PUB = Buffer.alloc(32, 106).toString("base64");

const FAKE_HOST_KEY_BLOB = Buffer.concat([
  Buffer.from([0, 0, 0, 11]),
  Buffer.from("ssh-ed25519", "ascii"),
  Buffer.from("abcdef0123456789abcdef0123456789", "utf8"),
]);
const FAKE_HOST_KEY_FP = computeSshHostKeyFingerprint(FAKE_HOST_KEY_BLOB).fingerprintSha256;

async function waitForCondition(
  predicate: () => boolean,
  timeoutMs = 5_000,
  pollMs = 20,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() <= deadline) {
    if (predicate()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
  throw new Error(`Timed out waiting for condition after ${String(timeoutMs)}ms`);
}

function attachIpcServerTunnel(params: {
  readonly app: ControlPlaneAppHandle;
  readonly hostId: string;
  readonly component: "docker-executor" | "host-agent";
  readonly dispatch: (input: {
    readonly method: string;
    readonly pathWithQuery: string;
    readonly headers: Readonly<Record<string, string | readonly string[] | undefined>>;
    readonly body: Buffer;
  }) => Promise<{
    readonly statusCode: number;
    readonly headers: Record<string, string>;
    readonly body: Buffer;
  }>;
}): () => void {
  const { app, hostId, component, dispatch } = params;
  return app.nodeTunnelHub.registerStream(
    hostId,
    component,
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
      void (async () => {
        const res = await dispatch({
          method: frame.method,
          pathWithQuery: frame.pathWithQuery,
          headers: frame.headers,
          body: Buffer.from(frame.bodyBase64, "base64"),
        });
        app.nodeTunnelHub.handleReply(hostId, frame.requestId, {
          type: "rpc_response",
          requestId: frame.requestId,
          statusCode: res.statusCode,
          headers: res.headers,
          bodyBase64: res.body.toString("base64"),
        });
      })();
    },
    () => undefined,
  );
}

describe("Wave 3C-2 — Edge Ingress, WireGuard Upstreams, ACME Listener & Tunnel Triggers (FEAT-76)", () => {
  let dbClient: DatabaseClient;
  let app: ControlPlaneAppHandle;
  let localDockerSim: InMemoryDockerSimulatorAdapter;
  let localHostSim: InMemoryHostSimulatorAdapter;
  let natWorkerDockerSim: InMemoryDockerSimulatorAdapter;
  let natWorkerHostSim: InMemoryHostSimulatorAdapter;
  let remoteEdgeDockerSim: InMemoryDockerSimulatorAdapter;
  let remoteEdgeHostSim: InMemoryHostSimulatorAdapter;
  let cpKeyring: IpcVerificationKeyring;
  let adminToken: string;
  let clusterId: string;
  let faultDomainId: string;
  let natWorkerHostId: string;
  let remoteEdgeHostId: string;
  let provisionedSiteId: string;
  let detachNatDocker: () => void;
  let detachNatHostAgent: () => void;
  let detachEdgeDocker: () => void;
  let detachEdgeHostAgent: () => void;
  let provisioningBootstrapHook: ((envText: string) => Promise<number>) | null = null;

  const fakeSshTransport: SshTransportAdapter = {
    async connect(): Promise<SshSessionHandle> {
      const files = new Map<string, string>();
      return {
        hostKeyAlgorithm: "ssh-ed25519",
        hostKeyFingerprintSha256: FAKE_HOST_KEY_FP,
        async writeFile(remotePath, content) {
          files.set(remotePath, Buffer.isBuffer(content) ? content.toString("utf8") : content);
        },
        async exec(command) {
          if (command.startsWith("mkdir -p") || command.startsWith("rm -rf")) {
            return { exitCode: 0, stdout: "", stderr: "" };
          }
          const envEntry = [...files.entries()].find(([p]) => p.endsWith("/token.env"));
          if (provisioningBootstrapHook) {
            const exitCode = await provisioningBootstrapHook(envEntry?.[1] ?? "");
            return { exitCode, stdout: "", stderr: "" };
          }
          return { exitCode: 0, stdout: "", stderr: "" };
        },
        close() {
          // no-op
        },
      };
    },
  };

  async function apiCall<T = unknown>(
    method: string,
    urlPath: string,
    options?: {
      readonly token?: string;
      readonly body?: unknown;
      readonly idempotencyKey?: string;
    },
  ): Promise<{ status: number; body: T; raw: string }> {
    const headers: Record<string, string> = {};
    if (options?.token) {
      headers["Authorization"] = `Bearer ${options.token}`;
    }
    if (options?.body !== undefined) {
      headers["Content-Type"] = "application/json";
    }
    if (options?.idempotencyKey) {
      headers["Idempotency-Key"] = options.idempotencyKey;
    }
    const res = await fetch(`${app.baseUrl!}${urlPath}`, {
      method,
      headers,
      body: options?.body === undefined ? undefined : JSON.stringify(options.body),
    });
    const raw = await res.text();
    const parsed = (raw ? JSON.parse(raw) : {}) as T;
    if (urlPath !== "/v1/dev/auth/token") {
      expect(findForbiddenPublicDtoKeys(parsed)).toEqual([]);
    }
    return { status: res.status, body: parsed, raw };
  }

  async function enrollRemoteHost(params: {
    readonly label: string;
    readonly hostname: string;
    readonly ipv4Address: string;
    readonly intendedRoles: readonly ("worker" | "edge")[];
    readonly networkExposure: "nat-outbound" | "public-direct";
    readonly wireguardPublicKey: string;
    readonly privateIpv4?: string;
    readonly publicIpv4?: string;
  }): Promise<CompleteNodeEnrollmentResponse> {
    const issued = await apiCall<{ data: NodeEnrollmentCreatedDto }>(
      "POST",
      "/v1/nodes/enrollments",
      {
        token: adminToken,
        body: {
          clusterId,
          faultDomainId,
          label: params.label,
          intendedRoles: params.intendedRoles,
          ttlMinutes: 30,
        },
      },
    );
    expect(issued.status).toBe(201);

    const workerKeys = generateEd25519IpcKeyPair(params.label);
    const enrolled = await apiCall<{ data: CompleteNodeEnrollmentResponse }>(
      "POST",
      "/v1/nodes/enroll",
      {
        body: {
          token: issued.body.data.enrollmentToken,
          hostname: params.hostname,
          ipv4Address: params.ipv4Address,
          networkExposure: params.networkExposure,
          ...(params.privateIpv4 ? { privateIpv4: params.privateIpv4 } : {}),
          ...(params.publicIpv4 ? { publicIpv4: params.publicIpv4 } : {}),
          wireguardPublicKey: params.wireguardPublicKey,
          ipcEd25519PublicKey: workerKeys.publicKeyPem,
          totalCpuMilli: 4000,
          totalMemoryBytes: "8589934592",
          totalStorageBytes: "107374182400",
        },
      },
    );
    expect(enrolled.status).toBe(201);
    return enrolled.body.data;
  }

  function attachWorkerSimTunnels(
    hostId: string,
    dockerSim: InMemoryDockerSimulatorAdapter,
    hostSim: InMemoryHostSimulatorAdapter,
  ): { readonly detachDocker: () => void; readonly detachHostAgent: () => void } {
    const dockerServer = new DockerExecutorIpcServer({
      executor: dockerSim,
      keyring: cpKeyring,
    });
    const hostServer = new HostAgentIpcServer({
      adapter: hostSim,
      keyring: cpKeyring,
    });
    return {
      detachDocker: attachIpcServerTunnel({
        app,
        hostId,
        component: "docker-executor",
        dispatch: (req) => dockerServer.handleInternalRpc(req),
      }),
      detachHostAgent: attachIpcServerTunnel({
        app,
        hostId,
        component: "host-agent",
        dispatch: (req) => hostServer.handleInternalRpc(req),
      }),
    };
  }

  beforeAll(async () => {
    dbClient = createDatabaseClient({ mode: "pglite" });
    await dbClient.migrate();
    await ensureWordpressTemplate(dbClient.db);

    localDockerSim = new InMemoryDockerSimulatorAdapter();
    localHostSim = new InMemoryHostSimulatorAdapter();
    natWorkerDockerSim = new InMemoryDockerSimulatorAdapter();
    natWorkerHostSim = new InMemoryHostSimulatorAdapter();
    remoteEdgeDockerSim = new InMemoryDockerSimulatorAdapter();
    remoteEdgeHostSim = new InMemoryHostSimulatorAdapter();

    const cpKeys = generateEd25519IpcKeyPair("cp-edge-e2e");
    app = await createControlPlaneApp({
      listen: true,
      host: "127.0.0.1",
      port: 0,
      wireguardAcmeBindHost: "127.0.0.1",
      acmeHttp01Port: 0,
      databaseClient: dbClient,
      secretsMasterKey: MASTER_KEY,
      runtimeBackend: "local-simulator",
      dockerExecutor: localDockerSim,
      hostAgent: localHostSim,
      seedPhase1: true,
      enableDevOidc: true,
      autoProcessOutbox: false,
      outboxPollIntervalMs: null,
      driftReconcileIntervalMs: null,
      domainReconcileIntervalMs: null,
      mailRelayRetryIntervalMs: null,
      tlsConvergeIntervalMs: null,
      edgeRouteReconcileIntervalMs: null,
      notificationsIntervalMs: null,
      appTaskScheduleIntervalMs: null,
      terminalSweepIntervalMs: null,
      recoverUnknownOnStart: false,
      controlPlaneIdentityKeyFile: null,
      controlPlaneEd25519PrivateKeyPem: cpKeys.privateKeyPem,
      controlPlaneWireguardPublicKey: CP_WG_PUB,
      edgeRouteReconcilerOptions: {
        internalBindHost: "172.17.0.1",
        apiPort: 4000,
        acmePort: 4000,
        wireguardBindHost: "10.100.0.1",
      },
      sshTransportAdapter: fakeSshTransport,
      nodeProvisioningOptions: {
        dnsLookup: async () => [{ address: "198.51.100.77", family: 4 }],
        tunnelWaitMs: 3_000,
        tunnelPollMs: 30,
      },
    });

    const cpIdentity = app.nodeTunnelHub.getControlPlaneIdentity();
    cpKeyring = {
      [cpIdentity.keyId]: {
        keyId: cpIdentity.keyId,
        algorithm: "ed25519",
        publicKey: cpIdentity.publicKeyPem,
      },
    };

    const tokenRes = await apiCall<{ data: { accessToken: string } }>(
      "POST",
      "/v1/dev/auth/token",
      { body: { userId: DEMO_IDS.users.infra } },
    );
    expect(tokenRes.status).toBe(200);
    adminToken = tokenRes.body.data.accessToken;

    const clusterRes = await apiCall<{ data: ClusterDto }>("POST", "/v1/clusters", {
      token: adminToken,
      body: {
        name: "Edge Ingress E2E Cluster",
        slug: "edge-ingress-e2e",
        wireguardCidr: "10.100.0.0/24",
        wireguardListenPort: 51920,
        wireguardMtu: 1420,
      },
    });
    expect(clusterRes.status).toBe(201);
    clusterId = clusterRes.body.data.id;

    const fdRes = await apiCall<{ data: FaultDomainDto }>("POST", "/v1/fault-domains", {
      token: adminToken,
      body: {
        clusterId,
        name: "FD Primary",
        slug: "fd-primary",
        providerLabel: "dc-eu",
      },
    });
    expect(fdRes.status).toBe(201);
    faultDomainId = fdRes.body.data.id;

    // Place the local Control Plane host inside the cluster as the primary .1 Edge host.
    await dbClient.db
      .update(hosts)
      .set({
        clusterId,
        faultDomainId,
        nodeRoles: ["control-plane", "edge", "worker"],
        networkExposure: "public-direct",
        ipv4Address: "198.51.100.10",
        publicIpv4: "198.51.100.10",
        wireguardIp: "10.100.0.1",
      })
      .where(eq(hosts.id, DEMO_IDS.hosts.acme));
  });

  afterAll(async () => {
    detachNatDocker?.();
    detachNatHostAgent?.();
    detachEdgeDocker?.();
    detachEdgeHostAgent?.();
    await app?.close();
  });

  it("enrolls NAT worker & remote Edge, auto-reconciles WireGuard edgeUpstreamAllowedIps on host-agent connect", async () => {
    const natWorker = await enrollRemoteHost({
      label: "nat-worker-01",
      hostname: "nat-worker-01.example.test",
      ipv4Address: "192.168.50.2",
      privateIpv4: "192.168.50.2",
      intendedRoles: ["worker"],
      networkExposure: "nat-outbound",
      wireguardPublicKey: NAT_WORKER_WG_PUB,
    });
    expect(natWorker.wireguardIp).toBe("10.100.0.2");
    natWorkerHostId = natWorker.nodeId;

    const remoteEdge = await enrollRemoteHost({
      label: "public-edge-01",
      hostname: "public-edge-01.example.test",
      ipv4Address: "203.0.113.30",
      publicIpv4: "203.0.113.30",
      intendedRoles: ["edge", "worker"],
      networkExposure: "public-direct",
      wireguardPublicKey: REMOTE_EDGE_WG_PUB,
    });
    expect(remoteEdge.wireguardIp).toBe("10.100.0.3");
    remoteEdgeHostId = remoteEdge.nodeId;

    const natTunnels = attachWorkerSimTunnels(
      natWorkerHostId,
      natWorkerDockerSim,
      natWorkerHostSim,
    );
    detachNatDocker = natTunnels.detachDocker;
    detachNatHostAgent = natTunnels.detachHostAgent;

    const edgeTunnels = attachWorkerSimTunnels(
      remoteEdgeHostId,
      remoteEdgeDockerSim,
      remoteEdgeHostSim,
    );
    detachEdgeDocker = edgeTunnels.detachDocker;
    detachEdgeHostAgent = edgeTunnels.detachHostAgent;

    // Connecting host-agent streams must automatically invoke WireguardReconcilerService
    // with edgeUpstreamAllowedIps containing CP .1 and remote Edge .3, never NAT worker .2.
    await waitForCondition(() => {
      const natWg = natWorkerHostSim.getLastWireguardReconcileRequest();
      const edgeWg = remoteEdgeHostSim.getLastWireguardReconcileRequest();
      return (
        natWg?.edgeUpstreamAllowedIps?.includes("10.100.0.3") === true &&
        edgeWg?.edgeUpstreamAllowedIps?.includes("10.100.0.3") === true
      );
    });

    const expectedAllowedIps = ["10.100.0.1", "10.100.0.3"];
    expect(natWorkerHostSim.getLastWireguardReconcileRequest()?.edgeUpstreamAllowedIps).toEqual(
      expectedAllowedIps,
    );
    expect(natWorkerHostSim.getLastWireguardReconcileRequest()?.edgeUpstreamAllowedIps).not.toContain(
      "10.100.0.2",
    );
    expect(remoteEdgeHostSim.getLastWireguardReconcileRequest()?.edgeUpstreamAllowedIps).toEqual(
      expectedAllowedIps,
    );
  });

  it("provisions a site on the NAT worker with WireGuard upstreamBind + skipLocalIngress and pushes edge routes to both Edges", async () => {
    const createRes = await apiCall<{
      data: { siteId: string; operationId: string };
    }>("POST", "/v1/admin/sites", {
      token: adminToken,
      idempotencyKey: randomUUID(),
      body: {
        name: "NAT Edge Shop",
        domain: "shop-edge.example.test",
        includeWww: false,
        title: "NAT Edge Shop",
        adminUser: "admin",
        adminEmail: "admin@shop-edge.example.test",
        adminPassword: "StrongPassword!1234",
        hostId: natWorkerHostId,
        ownerOrganizationId: DEMO_IDS.organizations.acme,
      },
    });
    expect(createRes.status, createRes.raw).toBe(202);
    provisionedSiteId = createRes.body.data.siteId;

    await app.outboxWorker.processPendingOnce();

    const [op] = await dbClient.db
      .select()
      .from(operations)
      .where(eq(operations.id, createRes.body.data.operationId));
    expect(op?.status).toBe("succeeded");

    const deployedSpec = natWorkerDockerSim.deployedSpecs.find(
      (spec) => spec.siteId === provisionedSiteId,
    );
    expect(deployedSpec).toBeDefined();
    expect(deployedSpec?.skipLocalIngress).toBe(true);
    expect(deployedSpec?.upstreamBind?.wireguardIp).toBe("10.100.0.2");
    expect(deployedSpec?.upstreamBind?.publishedPort).toBeGreaterThanOrEqual(EDGE_UPSTREAM_PORT_MIN);
    expect(deployedSpec?.upstreamBind?.publishedPort).toBeLessThanOrEqual(EDGE_UPSTREAM_PORT_MAX);

    const routeKey = buildSiteEdgeRouteKey(provisionedSiteId);
    const publishedPort = deployedSpec!.upstreamBind!.publishedPort;

    expect(localDockerSim.edgeRoutes.get(routeKey)).toEqual({
      routeKey,
      hostnames: ["shop-edge.example.test"],
      upstreams: [
        {
          hostId: natWorkerHostId,
          wireguardIp: "10.100.0.2",
          port: publishedPort,
        },
      ],
      acmeControlPlaneUpstreamUrl: "http://172.17.0.1:4000",
      forceHttps: false,
    });
    expect(remoteEdgeDockerSim.edgeRoutes.get(routeKey)).toEqual({
      routeKey,
      hostnames: ["shop-edge.example.test"],
      upstreams: [
        {
          hostId: natWorkerHostId,
          wireguardIp: "10.100.0.2",
          port: publishedPort,
        },
      ],
      acmeControlPlaneUpstreamUrl: "http://10.100.0.1:4000",
      forceHttps: false,
    });
  });

  it("serves only GET /.well-known/acme-challenge/<token> on handle.acmeChallengeBaseUrl", async () => {
    expect(app.acmeChallengeBaseUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    const token = "AcmeChallengeToken_0123456789abcdef";
    const keyAuthorization = `${token}.test-jwk-thumbprint`;
    await putAcmeChallenge(dbClient.db, {
      token,
      domain: "shop-edge.example.test",
      keyAuthorization,
      expiresAt: new Date(Date.now() + 60_000),
    });

    const challengeRes = await fetch(`${app.acmeChallengeBaseUrl!}/.well-known/acme-challenge/${token}`);
    expect(challengeRes.status).toBe(200);
    expect(challengeRes.headers.get("content-type")).toContain("text/plain");
    expect(await challengeRes.text()).toBe(keyAuthorization);

    const enrollRes = await fetch(`${app.acmeChallengeBaseUrl!}/v1/nodes/enroll`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(enrollRes.status).toBe(404);

    const healthRes = await fetch(`${app.acmeChallengeBaseUrl!}/v1/health`);
    expect(healthRes.status).toBe(404);
  });

  it("automatically prunes edge routes when the NAT worker disconnects and restores them on reconnect", async () => {
    const routeKey = buildSiteEdgeRouteKey(provisionedSiteId);
    expect(localDockerSim.edgeRoutes.has(routeKey)).toBe(true);
    expect(remoteEdgeDockerSim.edgeRoutes.has(routeKey)).toBe(true);

    // Disconnect NAT worker docker-executor tunnel -> automatic prune on BOTH Edges.
    detachNatDocker();
    await waitForCondition(
      () => !localDockerSim.edgeRoutes.has(routeKey) && !remoteEdgeDockerSim.edgeRoutes.has(routeKey),
    );
    expect(localDockerSim.edgeRoutes.size).toBe(0);
    expect(remoteEdgeDockerSim.edgeRoutes.size).toBe(0);

    // Reconnect NAT worker docker-executor tunnel -> automatic restore on BOTH Edges.
    const natDockerServer = new DockerExecutorIpcServer({
      executor: natWorkerDockerSim,
      keyring: cpKeyring,
    });
    detachNatDocker = attachIpcServerTunnel({
      app,
      hostId: natWorkerHostId,
      component: "docker-executor",
      dispatch: (req) => natDockerServer.handleInternalRpc(req),
    });
    await waitForCondition(
      () => localDockerSim.edgeRoutes.has(routeKey) && remoteEdgeDockerSim.edgeRoutes.has(routeKey),
    );
    expect(localDockerSim.edgeRoutes.get(routeKey)?.hostnames).toEqual(["shop-edge.example.test"]);
    expect(remoteEdgeDockerSim.edgeRoutes.get(routeKey)?.hostnames).toEqual(["shop-edge.example.test"]);
  });

  it("calls ensureIngressProxy on remote Edge during TlsPublishService.publishToEdgeFleet", async () => {
    const remoteEnsureSpy = vi.spyOn(remoteEdgeDockerSim, "ensureIngressProxy");
    remoteEnsureSpy.mockClear();

    const fleetStatus = await app.tlsPublish.publishToEdgeFleet(clusterId);
    expect(fleetStatus.totalEdges).toBe(2);
    expect(fleetStatus.allConverged).toBe(true);
    expect(remoteEnsureSpy).toHaveBeenCalledTimes(1);
    remoteEnsureSpy.mockRestore();
  });

  it("reconciles WireGuard, Edge TLS fleet, and Edge routes automatically when provisioning a public Edge node", async () => {
    const newEdgeDockerSim = new InMemoryDockerSimulatorAdapter();
    const newEdgeHostSim = new InMemoryHostSimulatorAdapter();
    const tlsSpy = vi.spyOn(app.tlsPublish, "publishToEdgeFleet");
    const edgeReconcileSpy = vi.spyOn(app.edgeRouteReconciler, "reconcileCluster");
    const newEdgeEnsureSpy = vi.spyOn(newEdgeDockerSim, "ensureIngressProxy");
    let detachNewTunnels: Array<() => void> = [];

    let enrolledEdgeHostId = "";
    provisioningBootstrapHook = async (envText: string) => {
      const match = /HP_ENROLLMENT_TOKEN='([^']+)'/.exec(envText);
      if (!match) {
        return 1;
      }
      const workerKeys = generateEd25519IpcKeyPair("prov-edge-02");
      const enrolled = await apiCall<{ data: CompleteNodeEnrollmentResponse }>(
        "POST",
        "/v1/nodes/enroll",
        {
          body: {
            token: match[1],
            hostname: "edge-prov-02.example.test",
            ipv4Address: "198.51.100.77",
            publicIpv4: "198.51.100.77",
            networkExposure: "public-direct",
            wireguardPublicKey: PROVISIONED_EDGE_WG_PUB,
            ipcEd25519PublicKey: workerKeys.publicKeyPem,
            totalCpuMilli: 4000,
            totalMemoryBytes: "8589934592",
            totalStorageBytes: "107374182400",
          },
        },
      );
      if (enrolled.status !== 201) {
        return 1;
      }
      enrolledEdgeHostId = enrolled.body.data.nodeId;
      const tunnels = attachWorkerSimTunnels(
        enrolledEdgeHostId,
        newEdgeDockerSim,
        newEdgeHostSim,
      );
      detachNewTunnels = [tunnels.detachDocker, tunnels.detachHostAgent];
      return 0;
    };

    try {
      const startRes = await apiCall<{ data: { jobId: string } }>(
        "POST",
        "/v1/nodes/provisioning/jobs",
        {
          token: adminToken,
          body: {
            clusterId,
            faultDomainId,
            label: "prov-edge-02",
            intendedRoles: ["edge", "worker"],
            networkExposure: "public-direct",
            publicIpv4: "198.51.100.77",
            confirmedHostKeyFingerprintSha256: FAKE_HOST_KEY_FP,
            ssh: {
              host: "edge-prov-02.example.test",
              port: 22,
              username: "root",
              authMode: "password",
              sshPassword: "SshSecretPassword!1",
            },
          },
        },
      );
      expect(startRes.status).toBe(202);
      const jobId = startRes.body.data.jobId;

      await waitForCondition(
        () => tlsSpy.mock.calls.length > 0 && edgeReconcileSpy.mock.calls.length > 0,
        6_000,
      );
      await waitForCondition(
        () => newEdgeDockerSim.edgeRoutes.has(buildSiteEdgeRouteKey(provisionedSiteId)),
        6_000,
      );

      let finalStatus = "";
      const deadline = Date.now() + 6_000;
      while (Date.now() <= deadline) {
        const jobRes = await apiCall<{ data: { status: string } }>(
          "GET",
          `/v1/nodes/provisioning/jobs/${jobId}`,
          { token: adminToken },
        );
        finalStatus = jobRes.body.data.status;
        if (finalStatus !== "running") {
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 30));
      }
      expect(finalStatus).toBe("succeeded");
      expect(tlsSpy).toHaveBeenCalledWith(clusterId);
      expect(edgeReconcileSpy).toHaveBeenCalledWith(clusterId);
      expect(newEdgeEnsureSpy).toHaveBeenCalled();
      expect(newEdgeDockerSim.edgeRoutes.has(buildSiteEdgeRouteKey(provisionedSiteId))).toBe(true);

      // Verify host topology mutation removing the edge role prunes stale edge_*.yml on the demoted host.
      expect(newEdgeDockerSim.edgeRoutes.has(buildSiteEdgeRouteKey(provisionedSiteId))).toBe(true);
      edgeReconcileSpy.mockClear();
      const topoRes = await apiCall("PATCH", `/v1/hosts/${enrolledEdgeHostId}/topology`, {
        token: adminToken,
        body: { nodeRoles: ["worker"] },
      });
      expect(topoRes.status).toBe(200);
      expect(edgeReconcileSpy).toHaveBeenCalledWith(clusterId);
      expect(newEdgeDockerSim.edgeRoutes.size).toBe(0);

      edgeReconcileSpy.mockClear();
      const deleteRes = await apiCall("DELETE", `/v1/hosts/${enrolledEdgeHostId}`, {
        token: adminToken,
      });
      expect(deleteRes.status).toBe(200);
      expect(edgeReconcileSpy).toHaveBeenCalledWith(clusterId);
    } finally {
      provisioningBootstrapHook = null;
      for (const detach of detachNewTunnels) {
        detach();
      }
      tlsSpy.mockRestore();
      edgeReconcileSpy.mockRestore();
      newEdgeEnsureSpy.mockRestore();
    }
  });

  it("pushes existing cluster TLS certificates when promoting a worker host to edge via PATCH /v1/hosts/:id/topology", async () => {
    const promoDockerSim = new InMemoryDockerSimulatorAdapter();
    const promoHostSim = new InMemoryHostSimulatorAdapter();
    const promoWorker = await enrollRemoteHost({
      label: "promo-worker-01",
      hostname: "promo-worker-01.example.test",
      ipv4Address: "198.51.100.88",
      publicIpv4: "198.51.100.88",
      intendedRoles: ["worker"],
      networkExposure: "public-direct",
      wireguardPublicKey: PROMO_WORKER_WG_PUB,
    });
    const promoHostId = promoWorker.nodeId;
    const tlsSpy = vi.spyOn(app.tlsPublish, "publishToEdgeFleet");
    const promoEnsureSpy = vi.spyOn(promoDockerSim, "ensureIngressProxy");
    const promoManualTlsSpy = vi.spyOn(promoDockerSim, "manualTls");
    const tunnels = attachWorkerSimTunnels(promoHostId, promoDockerSim, promoHostSim);

    try {
      await waitForCondition(
        () => promoHostSim.getLastWireguardReconcileRequest() !== null,
        5_000,
      );
      expect(tlsSpy).not.toHaveBeenCalled();
      expect(promoEnsureSpy).not.toHaveBeenCalled();
      expect(promoManualTlsSpy).not.toHaveBeenCalled();

      tlsSpy.mockClear();
      promoEnsureSpy.mockClear();
      promoManualTlsSpy.mockClear();

      const topoRes = await apiCall("PATCH", `/v1/hosts/${promoHostId}/topology`, {
        token: adminToken,
        body: { nodeRoles: ["edge", "worker"] },
      });
      expect(topoRes.status).toBe(200);
      expect(tlsSpy).toHaveBeenCalledWith(clusterId);
      expect(promoEnsureSpy).toHaveBeenCalled();
      expect(promoManualTlsSpy).toHaveBeenCalled();
      expect(promoDockerSim.edgeRoutes.has(buildSiteEdgeRouteKey(provisionedSiteId))).toBe(true);

      const fleetStatus = await app.tlsPublish.getEdgeFleetStatus(clusterId);
      const promoEdgeStatus = fleetStatus.edges.find((edge) => edge.hostId === promoHostId);
      expect(promoEdgeStatus).toMatchObject({
        hostId: promoHostId,
        converged: true,
        lastError: null,
      });
    } finally {
      tunnels.detachDocker();
      tunnels.detachHostAgent();
      await apiCall("DELETE", `/v1/hosts/${promoHostId}`, { token: adminToken });
      tlsSpy.mockRestore();
      promoEnsureSpy.mockRestore();
      promoManualTlsSpy.mockRestore();
    }
  });

  it("triggers TLS publication when a manually-enrolled remote Edge connects its docker-executor tunnel", async () => {
    const manualEdgeDockerSim = new InMemoryDockerSimulatorAdapter();
    const manualEdgeDockerServer = new DockerExecutorIpcServer({
      executor: manualEdgeDockerSim,
      keyring: cpKeyring,
    });
    const manualEdge = await enrollRemoteHost({
      label: "manual-edge-01",
      hostname: "manual-edge-01.example.test",
      ipv4Address: "198.51.100.99",
      publicIpv4: "198.51.100.99",
      intendedRoles: ["edge", "worker"],
      networkExposure: "public-direct",
      wireguardPublicKey: MANUAL_EDGE_WG_PUB,
    });
    const manualEdgeHostId = manualEdge.nodeId;
    const tlsSpy = vi.spyOn(app.tlsPublish, "publishToEdgeFleet");
    const manualEnsureSpy = vi.spyOn(manualEdgeDockerSim, "ensureIngressProxy");
    const manualTlsSpy = vi.spyOn(manualEdgeDockerSim, "manualTls");

    const detachManualDocker = attachIpcServerTunnel({
      app,
      hostId: manualEdgeHostId,
      component: "docker-executor",
      dispatch: (req) => manualEdgeDockerServer.handleInternalRpc(req),
    });

    try {
      await waitForCondition(
        () =>
          tlsSpy.mock.calls.some((args) => args[0] === clusterId) &&
          manualEnsureSpy.mock.calls.length > 0 &&
          manualTlsSpy.mock.calls.length > 0 &&
          manualEdgeDockerSim.edgeRoutes.has(buildSiteEdgeRouteKey(provisionedSiteId)),
        5_000,
      );

      const fleetStatus = await app.tlsPublish.getEdgeFleetStatus(clusterId);
      const manualEdgeStatus = fleetStatus.edges.find((edge) => edge.hostId === manualEdgeHostId);
      expect(manualEdgeStatus).toMatchObject({
        hostId: manualEdgeHostId,
        converged: true,
        lastError: null,
      });
    } finally {
      detachManualDocker();
      await apiCall("DELETE", `/v1/hosts/${manualEdgeHostId}`, { token: adminToken });
      tlsSpy.mockRestore();
      manualEnsureSpy.mockRestore();
      manualTlsSpy.mockRestore();
    }
  });
});
