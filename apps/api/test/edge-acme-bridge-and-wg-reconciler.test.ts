import { generateKeyPairSync } from "node:crypto";
import {
  EdgeRouteListIpcResultSchema,
  EdgeRouteRemoveIpcResultSchema,
  EdgeRouteUpsertIpcRequestSchema,
  EdgeRouteUpsertIpcResultSchema,
  NodeTunnelRpcRequestFrameSchema,
  WireguardReconcileIpcRequestSchema,
  type EdgeRouteUpsertIpcRequest,
  type NodeTunnelRpcRequestFrame,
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
import { InMemoryHostSimulatorAdapter } from "@hosting-panel/host-agent";
import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ControlPlaneError } from "../src/common/control-plane.error.js";
import { createEphemeralControlPlaneIdentity } from "../src/nodes/control-plane-identity.js";
import {
  ACME_HTTP01_CHALLENGE_PATH_PATTERN,
  isAllowedAcmeChallengeRequest,
  isAllowedNodeBridgeRequest,
  startAcmeChallengeListener,
  type NodeBridgeListenerHandle,
} from "../src/nodes/node-bridge-listener.js";
import {
  NodeRouterService,
  TunnelDockerExecutorAdapter,
} from "../src/nodes/node-router.service.js";
import {
  NodeTunnelHubService,
  TunnelRpcError,
  type InvokeNodeTunnelRpcInput,
  type NodeTunnelRpcReply,
  type NodeTunnelStreamEvent,
} from "../src/nodes/node-tunnel-hub.service.js";
import {
  WireguardReconcilerService,
  buildNodeWireguardReconcileRequest,
  collectClusterEdgeWireguardIps,
  type WireguardClusterConfig,
} from "../src/nodes/wireguard-reconciler.service.js";

function wgPubKey(fillByte: number): string {
  return Buffer.alloc(32, fillByte).toString("base64");
}

function generateEd25519PubPem(): string {
  const { publicKey } = generateKeyPairSync("ed25519");
  return publicKey.export({ type: "spki", format: "pem" }).toString();
}

function jsonReply(statusCode: number, body: unknown): NodeTunnelRpcReply {
  return {
    statusCode,
    headers: { "content-type": "application/json" },
    bodyBuffer: Buffer.from(JSON.stringify(body), "utf8"),
  };
}

function attachSimulatorHostAgentTunnel(
  hub: NodeTunnelHubService,
  hostId: string,
  sim: InMemoryHostSimulatorAdapter,
): () => void {
  return hub.registerStream(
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
        if (frame.method === "POST" && frame.pathWithQuery === "/v1/wireguard/reconcile") {
          const req = WireguardReconcileIpcRequestSchema.parse(JSON.parse(rawBody));
          const result = await sim.reconcileWireguardMesh(req);
          hub.handleReply(hostId, frame.requestId, {
            type: "rpc_response",
            requestId: frame.requestId,
            statusCode: 200,
            headers: { "content-type": "application/json" },
            bodyBase64: Buffer.from(JSON.stringify({ data: result }), "utf8").toString("base64"),
          });
        }
      })();
    },
    () => undefined,
  );
}

describe("Wave 3A — TunnelDockerExecutorAdapter edge route RPCs", () => {
  const sampleRouteReq: EdgeRouteUpsertIpcRequest = EdgeRouteUpsertIpcRequestSchema.parse({
    routeKey: "site_alpha-01",
    hostnames: ["alpha.example.test"],
    upstreams: [{ hostId: "hst_worker_1", wireguardIp: "10.215.0.2", port: 18001 }],
  });

  it("validates ensureIngressProxy strictly against IngressEnsureIpcResultSchema", async () => {
    const identity = createEphemeralControlPlaneIdentity({ wireguardPublicKey: wgPubKey(1) });
    const hub = new NodeTunnelHubService(identity);
    const invokeSpy = vi.spyOn(hub, "invokeRpc");
    const adapter = new TunnelDockerExecutorAdapter("hst_edge_1", hub);

    const ensuredAt = "2026-12-18T20:00:00.000Z";
    invokeSpy.mockResolvedValueOnce(
      jsonReply(200, {
        data: { component: "ingress_proxy", status: "running", ensuredAt },
      }),
    );

    await expect(adapter.ensureIngressProxy()).resolves.toEqual({
      component: "ingress_proxy",
      status: "running",
      ensuredAt,
    });
    expect(invokeSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        hostId: "hst_edge_1",
        component: "docker-executor",
        method: "POST",
        pathWithQuery: "/v1/ingress/ensure",
      }),
    );

    // Unexpected extra field must be rejected by strict IngressEnsureIpcResultSchema.
    invokeSpy.mockResolvedValueOnce(
      jsonReply(200, {
        data: { component: "ingress_proxy", status: "running", ensuredAt, extra: true },
      }),
    );
    await expect(adapter.ensureIngressProxy()).rejects.toThrow();
  });

  it("proxies applyEdgeRoute, listEdgeRoutes, and removeEdgeRoute with expected readOnly flags and schemas", async () => {
    const identity = createEphemeralControlPlaneIdentity({ wireguardPublicKey: wgPubKey(1) });
    const hub = new NodeTunnelHubService(identity);
    const calls: InvokeNodeTunnelRpcInput[] = [];
    vi.spyOn(hub, "invokeRpc").mockImplementation(async (input) => {
      calls.push(input);
      if (input.method === "POST" && input.pathWithQuery === "/v1/edge/routes") {
        return jsonReply(200, {
          data: EdgeRouteUpsertIpcResultSchema.parse({ routeKey: "site_alpha-01", changed: true }),
        });
      }
      if (input.method === "GET" && input.pathWithQuery === "/v1/edge/routes") {
        return jsonReply(200, {
          data: EdgeRouteListIpcResultSchema.parse({ routeKeys: ["site_alpha-01"] }),
        });
      }
      if (input.method === "DELETE" && input.pathWithQuery === "/v1/edge/routes/site_alpha-01") {
        return jsonReply(200, {
          data: EdgeRouteRemoveIpcResultSchema.parse({ routeKey: "site_alpha-01", removed: true }),
        });
      }
      throw new Error(`Unexpected RPC: ${input.method} ${input.pathWithQuery}`);
    });

    const adapter = new TunnelDockerExecutorAdapter("hst_edge_1", hub);

    await expect(adapter.applyEdgeRoute(sampleRouteReq)).resolves.toEqual({
      routeKey: "site_alpha-01",
      changed: true,
    });
    await expect(adapter.listEdgeRoutes()).resolves.toEqual({
      routeKeys: ["site_alpha-01"],
    });
    await expect(adapter.removeEdgeRoute("site_alpha-01")).resolves.toEqual({
      routeKey: "site_alpha-01",
      removed: true,
    });

    expect(calls[0]).toMatchObject({
      hostId: "hst_edge_1",
      component: "docker-executor",
      method: "POST",
      pathWithQuery: "/v1/edge/routes",
      body: sampleRouteReq,
      readOnly: false,
    });
    expect(calls[1]).toMatchObject({
      hostId: "hst_edge_1",
      component: "docker-executor",
      method: "GET",
      pathWithQuery: "/v1/edge/routes",
      readOnly: true,
    });
    expect(calls[2]).toMatchObject({
      hostId: "hst_edge_1",
      component: "docker-executor",
      method: "DELETE",
      pathWithQuery: "/v1/edge/routes/site_alpha-01",
      readOnly: false,
    });
  });

  it("refuses invalid routeKey in removeEdgeRoute before invoking RPC", async () => {
    const identity = createEphemeralControlPlaneIdentity({ wireguardPublicKey: wgPubKey(1) });
    const hub = new NodeTunnelHubService(identity);
    const invokeSpy = vi.spyOn(hub, "invokeRpc");
    const adapter = new TunnelDockerExecutorAdapter("hst_edge_1", hub);

    for (const badKey of ["", "../etc", "a/b", "UPPER", "has space", "-leading", "a..b"]) {
      await expect(adapter.removeEdgeRoute(badKey)).rejects.toSatisfy(
        (err: unknown) => err instanceof ControlPlaneError && err.code === "VALIDATION_ERROR",
      );
    }
    expect(invokeSpy).not.toHaveBeenCalled();
  });

  it("rejects malformed edge route RPC replies and propagates offline errors", async () => {
    const identity = createEphemeralControlPlaneIdentity({ wireguardPublicKey: wgPubKey(1) });
    const hub = new NodeTunnelHubService(identity);
    const adapter = new TunnelDockerExecutorAdapter("hst_edge_offline", hub);

    await expect(adapter.listEdgeRoutes()).rejects.toMatchObject({
      code: "NODE_TUNNEL_OFFLINE",
    });

    vi.spyOn(hub, "invokeRpc").mockResolvedValueOnce(
      jsonReply(200, { data: { routeKey: "site_alpha-01", changed: "yes" } }),
    );
    await expect(adapter.applyEdgeRoute(sampleRouteReq)).rejects.toThrow();

    vi.spyOn(hub, "invokeRpc").mockRejectedValueOnce(
      new TunnelRpcError("OPERATION_AMBIGUOUS", 502, "Timed out", {
        ambiguousOutcome: true,
        retryable: false,
      }),
    );
    await expect(adapter.removeEdgeRoute("site_alpha-01")).rejects.toMatchObject({
      code: "OPERATION_AMBIGUOUS",
      ambiguousOutcome: true,
    });
  });
});

describe("Wave 3A — NodeTunnelHubService.onStreamChange", () => {
  it("emits connect/disconnect, suppresses false disconnect on replacement, and unsubscribes cleanly", () => {
    const identity = createEphemeralControlPlaneIdentity({ wireguardPublicKey: wgPubKey(1) });
    const hub = new NodeTunnelHubService(identity);
    const events: NodeTunnelStreamEvent[] = [];
    const unsubscribe = hub.onStreamChange((event) => {
      events.push(event);
    });

    const unregisterFirst = hub.registerStream(
      "hst_1",
      "docker-executor",
      () => undefined,
      () => undefined,
    );
    // Replace with a second stream on the same host+component.
    const unregisterSecond = hub.registerStream(
      "hst_1",
      "docker-executor",
      () => undefined,
      () => undefined,
    );

    // Calling the replaced stream's unregister MUST NOT remove the active stream or emit disconnect.
    unregisterFirst();
    expect(hub.isConnected("hst_1", "docker-executor")).toBe(true);

    // Now unregister the active stream.
    unregisterSecond();
    expect(hub.isConnected("hst_1", "docker-executor")).toBe(false);

    // Unsubscribe stops further events.
    unsubscribe();
    hub.registerStream("hst_1", "host-agent", () => undefined, () => undefined);
    hub.closeAll();

    expect(events).toEqual([
      { hostId: "hst_1", component: "docker-executor", state: "connected" },
      { hostId: "hst_1", component: "docker-executor", state: "connected" },
      {
        hostId: "hst_1",
        component: "docker-executor",
        state: "disconnected",
        reason: "Outbound tunnel disconnected",
      },
    ]);
  });

  it("emits disconnected when replacing a stream fails ready write and isolates throwing/rejecting listeners", async () => {
    const identity = createEphemeralControlPlaneIdentity({ wireguardPublicKey: wgPubKey(1) });
    const hub = new NodeTunnelHubService(identity);
    const observed: NodeTunnelStreamEvent[] = [];
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);

    try {
      hub.onStreamChange(() => {
        throw new Error("sync listener boom");
      });
      hub.onStreamChange(async () => {
        throw new Error("async listener boom");
      });
      hub.onStreamChange((event) => {
        observed.push(event);
      });

      hub.registerStream("hst_2", "docker-executor", () => undefined, () => undefined);
      // Failing ready write on replacement tears down the new stream and emits disconnected.
      hub.registerStream(
        "hst_2",
        "docker-executor",
        () => {
          throw new Error("broken pipe");
        },
        () => undefined,
      );

      expect(hub.isConnected("hst_2", "docker-executor")).toBe(false);
      await new Promise((resolve) => setTimeout(resolve, 10));

      expect(observed).toEqual([
        { hostId: "hst_2", component: "docker-executor", state: "connected" },
        {
          hostId: "hst_2",
          component: "docker-executor",
          state: "disconnected",
          reason: "Outbound tunnel ready write failed",
        },
      ]);
      expect(unhandled).toHaveLength(0);
    } finally {
      process.off("unhandledRejection", onUnhandled);
      hub.closeAll();
    }
  });
});

describe("Wave 3A — ACME HTTP-01 allowlist and secondary listener", () => {
  const validToken = "AbCdEfGhIjKlMnOpQrStUvWxYz012345_-";
  let handle: NodeBridgeListenerHandle | null = null;
  let fastify: FastifyInstance | null = null;

  afterEach(async () => {
    if (handle) {
      await handle.close();
      handle = null;
    }
    if (fastify) {
      await fastify.close();
      fastify = null;
    }
  });

  it("validates ACME HTTP-01 requests strictly and integrates with isAllowedNodeBridgeRequest", () => {
    expect(ACME_HTTP01_CHALLENGE_PATH_PATTERN.test(`/.well-known/acme-challenge/${validToken}`)).toBe(
      true,
    );
    expect(
      isAllowedAcmeChallengeRequest("GET", `/.well-known/acme-challenge/${validToken}`),
    ).toBe(true);
    expect(
      isAllowedAcmeChallengeRequest("get", `/.well-known/acme-challenge/${"a".repeat(16)}?x=1`),
    ).toBe(true);
    expect(
      isAllowedAcmeChallengeRequest("GET", `/.well-known/acme-challenge/${"Z".repeat(128)}`),
    ).toBe(true);

    // Bridge listener preserves existing node routes and adds ACME GET.
    expect(
      isAllowedNodeBridgeRequest("GET", `/.well-known/acme-challenge/${validToken}`),
    ).toBe(true);
    expect(isAllowedNodeBridgeRequest("POST", "/v1/nodes/enroll")).toBe(true);
    expect(isAllowedNodeBridgeRequest("GET", "/v1/nodes/bootstrap-script")).toBe(true);
    expect(
      isAllowedNodeBridgeRequest("GET", "/v1/internal/node-tunnel/hst_01/stream?component=host-agent"),
    ).toBe(true);
    expect(
      isAllowedNodeBridgeRequest("POST", "/v1/internal/node-tunnel/hst_01/reply/req_01"),
    ).toBe(true);

    const rejected: Array<[string | undefined, string | undefined]> = [
      [undefined, `/.well-known/acme-challenge/${validToken}`],
      ["GET", undefined],
      ["POST", `/.well-known/acme-challenge/${validToken}`],
      ["DELETE", `/.well-known/acme-challenge/${validToken}`],
      ["GET", `/.well-known/acme-challenge/${"a".repeat(15)}`],
      ["GET", `/.well-known/acme-challenge/${"a".repeat(129)}`],
      ["GET", "/.well-known/acme-challenge/invalid.token.with.dots"],
      ["GET", `/.well-known/acme-challenge/${validToken}/extra`],
      ["GET", `/.well-known/acme-challenge/../${validToken}`],
      ["GET", `/.well-known/acme-challenge/%2e%2e/${validToken}`],
      ["GET", `/.well-known/acme-challenge/%2E%2E/${validToken}`],
      ["GET", `/.well-known/acme-challenge/%2f${validToken}`],
      ["GET", `/.well-known/acme-challenge/%5c${validToken}`],
      ["GET", `/.well-known/acme-challenge/${validToken}\\bad`],
      ["GET", `/.well-known/acme-challenge/${validToken}\0bad`],
      ["GET", `//.well-known/acme-challenge/${validToken}`],
      ["GET", `.well-known/acme-challenge/${validToken}`],
      ["GET", "/v1/nodes/enroll"],
      ["POST", "/v1/nodes/enroll"],
      ["GET", "/v1/admin/health"],
      ["GET", "/v1/health"],
    ];

    for (const [method, rawUrl] of rejected) {
      expect(isAllowedAcmeChallengeRequest(method, rawUrl), `${String(method)} ${String(rawUrl)}`).toBe(
        false,
      );
    }

    // Bridge listener must still block invalid ACME and admin routes.
    expect(isAllowedNodeBridgeRequest("POST", `/.well-known/acme-challenge/${validToken}`)).toBe(
      false,
    );
    expect(isAllowedNodeBridgeRequest("GET", `/.well-known/acme-challenge/${"a".repeat(15)}`)).toBe(
      false,
    );
    expect(isAllowedNodeBridgeRequest("GET", "/v1/admin/users")).toBe(false);
    expect(isAllowedNodeBridgeRequest("GET", "/v1/health")).toBe(false);
  });

  it("serves only GET /.well-known/acme-challenge/<token> on startAcmeChallengeListener", async () => {
    const app = Fastify();
    fastify = app;
    app.get<{ Params: { token: string } }>(
      "/.well-known/acme-challenge/:token",
      async (req, reply) => {
        return reply.type("text/plain; charset=utf-8").send(`${req.params.token}.thumbprint`);
      },
    );
    app.post("/v1/nodes/enroll", async () => ({ enrolled: true }));
    app.get("/v1/health", async () => ({ status: "ok" }));
    app.get("/v1/admin/status", async () => ({ secret: true }));
    await app.ready();

    handle = await startAcmeChallengeListener(app, "127.0.0.1", 0);

    const okRes = await fetch(`${handle.baseUrl}/.well-known/acme-challenge/${validToken}`);
    expect(okRes.status).toBe(200);
    expect(okRes.headers.get("content-type")).toContain("text/plain");
    expect(await okRes.text()).toBe(`${validToken}.thumbprint`);

    for (const [method, path] of [
      ["POST", "/v1/nodes/enroll"],
      ["GET", "/v1/health"],
      ["GET", "/v1/admin/status"],
      ["GET", "/v1/internal/node-tunnel/hst_1/stream"],
      ["POST", `/.well-known/acme-challenge/${validToken}`],
    ] as const) {
      const res = await fetch(`${handle.baseUrl}${path}`, { method });
      expect(res.status, `${method} ${path}`).toBe(404);
      expect(await res.json()).toEqual({
        error: {
          code: "NOT_FOUND",
          message: "Not found",
        },
      });
    }
  });
});

describe("Wave 3A — collectClusterEdgeWireguardIps & WireguardReconcilerService forwarding", () => {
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

  it("collects sorted unique private WireGuard IPs for enrolled non-NAT-outbound edge hosts only", () => {
    const ips = collectClusterEdgeWireguardIps(
      [
        // CP local-uds edge with null wireguardIp falls back to derived .1
        {
          enrollmentStatus: "enrolled",
          nodeRoles: ["control-plane", "edge"],
          networkExposure: "public-direct",
          transportMode: "local-uds",
          wireguardIp: null,
        },
        // Remote public-direct edge (included)
        {
          enrollmentStatus: "enrolled",
          nodeRoles: ["edge"],
          networkExposure: "public-direct",
          transportMode: "remote-outbound",
          wireguardIp: "10.215.0.20",
        },
        // Duplicate IP deduplicated
        {
          enrollmentStatus: "enrolled",
          nodeRoles: ["edge", "worker"],
          networkExposure: "nat-port-forwarded",
          transportMode: "remote-outbound",
          wireguardIp: "10.215.0.20",
        },
        // CGNAT private WireGuard IP (included)
        {
          enrollmentStatus: "enrolled",
          nodeRoles: ["edge"],
          networkExposure: "nat-port-forwarded",
          transportMode: "remote-outbound",
          wireguardIp: "100.64.10.5",
        },
        // Excluded: worker-only
        {
          enrollmentStatus: "enrolled",
          nodeRoles: ["worker"],
          networkExposure: "public-direct",
          transportMode: "remote-outbound",
          wireguardIp: "10.215.0.3",
        },
        // Excluded: nat-outbound edge
        {
          enrollmentStatus: "enrolled",
          nodeRoles: ["edge"],
          networkExposure: "nat-outbound",
          transportMode: "remote-outbound",
          wireguardIp: "10.215.0.4",
        },
        // Excluded: not enrolled
        {
          enrollmentStatus: "revoked",
          nodeRoles: ["edge"],
          networkExposure: "public-direct",
          transportMode: "remote-outbound",
          wireguardIp: "10.215.0.5",
        },
        // Excluded: non-private IP
        {
          enrollmentStatus: "enrolled",
          nodeRoles: ["edge"],
          networkExposure: "public-direct",
          transportMode: "remote-outbound",
          wireguardIp: "8.8.8.8",
        },
        // Excluded: remote-outbound edge with null wireguardIp does NOT fall back to .1
        {
          enrollmentStatus: "enrolled",
          nodeRoles: ["edge"],
          networkExposure: "public-direct",
          transportMode: "remote-outbound",
          wireguardIp: null,
        },
      ],
      "10.215.0.0/24",
    );

    expect(ips).toEqual(["10.215.0.1", "10.215.0.20", "100.64.10.5"].sort());
  });

  it("only attaches edgeUpstreamAllowedIps in buildNodeWireguardReconcileRequest when provided", () => {
    const cluster: WireguardClusterConfig = {
      wireguardCidr: "10.215.0.0/24",
      wireguardListenPort: 51920,
      wireguardMtu: 1420,
    };
    const target: ClusterWireguardPeerRecord = {
      id: "hst_worker",
      hostname: "worker.example.test",
      transportMode: "remote-outbound",
      nodeRoles: ["worker"],
      networkExposure: "public-direct",
      ipv4Address: "198.51.100.20",
      privateIpv4: null,
      publicIpv4: null,
      wireguardPublicKey: wgPubKey(2),
      wireguardIp: "10.215.0.2",
      wireguardEndpoint: null,
    };

    const withoutEdge = buildNodeWireguardReconcileRequest({
      cluster,
      target,
      peers: [target],
    });
    expect("edgeUpstreamAllowedIps" in withoutEdge).toBe(false);

    const withEdge = buildNodeWireguardReconcileRequest({
      cluster,
      target,
      peers: [target],
      edgeUpstreamAllowedIps: ["10.215.0.1", "10.215.0.5"],
    });
    expect(withEdge.edgeUpstreamAllowedIps).toEqual(["10.215.0.1", "10.215.0.5"]);
  });

  it("forwards cluster edgeUpstreamAllowedIps to remote workers during reconcileCluster", async () => {
    const identity = createEphemeralControlPlaneIdentity({ wireguardPublicKey: wgPubKey(1) });
    hub = new NodeTunnelHubService(identity);

    const cluster = await createCluster(dbClient.db, {
      name: "Edge Allowlist Cluster",
      slug: "edge-allowlist-cluster",
      wireguardCidr: "10.230.0.0/24",
      wireguardListenPort: 51940,
      wireguardMtu: 1420,
    });
    const fd = await createFaultDomain(dbClient.db, {
      clusterId: cluster.id,
      name: "FD Alpha",
      slug: "fd-alpha",
    });

    // Local CP edge host with null wireguardIp -> derives 10.230.0.1.
    await dbClient.db
      .update(hosts)
      .set({
        clusterId: cluster.id,
        faultDomainId: fd.id,
        nodeRoles: ["control-plane", "edge"],
        networkExposure: "public-direct",
        ipv4Address: "198.51.100.10",
        wireguardIp: null,
        wireguardPublicKey: null,
      })
      .where(eq(hosts.id, DEMO_IDS.hosts.acme));

    const enroll = async (params: {
      readonly label: string;
      readonly hostname: string;
      readonly ipv4Address: string;
      readonly roles: Array<"edge" | "worker">;
      readonly exposure: "public-direct" | "nat-outbound";
      readonly wgKey: string;
    }) => {
      const enr = await createNodeEnrollment(dbClient.db, {
        clusterId: cluster.id,
        faultDomainId: fd.id,
        label: params.label,
        intendedRoles: params.roles,
        createdByUserId: DEMO_IDS.users.infra,
      });
      return consumeNodeEnrollmentTransactional(dbClient.db, {
        token: enr.enrollmentToken,
        hostname: params.hostname,
        ipv4Address: params.ipv4Address,
        networkExposure: params.exposure,
        ...(params.exposure === "nat-outbound" ? { privateIpv4: params.ipv4Address } : {}),
        wireguardPublicKey: params.wgKey,
        ipcEd25519PublicKey: generateEd25519PubPem(),
        totalCpuMilli: 4000,
        totalMemoryBytes: "8589934592",
        totalStorageBytes: "53687091200",
      });
    };

    const publicEdge = await enroll({
      label: "public-edge",
      hostname: "public-edge.example.test",
      ipv4Address: "198.51.100.20",
      roles: ["edge"],
      exposure: "public-direct",
      wgKey: wgPubKey(2),
    });
    const workerOnly = await enroll({
      label: "worker-only",
      hostname: "worker-only.example.test",
      ipv4Address: "198.51.100.30",
      roles: ["worker"],
      exposure: "public-direct",
      wgKey: wgPubKey(3),
    });
    const natEdge = await enroll({
      label: "nat-edge",
      hostname: "nat-edge.example.test",
      ipv4Address: "192.168.10.40",
      roles: ["worker"],
      exposure: "nat-outbound",
      wgKey: wgPubKey(4),
    });
    // Force legacy/drifted DB row with edge + nat-outbound to verify defense-in-depth exclusion.
    await dbClient.db
      .update(hosts)
      .set({ nodeRoles: ["edge"] })
      .where(eq(hosts.id, natEdge.host.id));

    const localSim = new InMemoryHostSimulatorAdapter();
    const publicEdgeSim = new InMemoryHostSimulatorAdapter();
    const workerSim = new InMemoryHostSimulatorAdapter();
    const natEdgeSim = new InMemoryHostSimulatorAdapter();

    const detachPublicEdge = attachSimulatorHostAgentTunnel(hub, publicEdge.host.id, publicEdgeSim);
    const detachWorker = attachSimulatorHostAgentTunnel(hub, workerOnly.host.id, workerSim);
    const detachNatEdge = attachSimulatorHostAgentTunnel(hub, natEdge.host.id, natEdgeSim);

    const router = new NodeRouterService(
      dbClient,
      new InMemoryDockerSimulatorAdapter(),
      localSim,
      hub,
    );

    try {
      const reconciler = new WireguardReconcilerService(dbClient, router, hub);
      const summary = await reconciler.reconcileCluster(cluster.id);

      expect(summary.attempted).toBe(4);
      expect(summary.applied).toBe(4);
      expect(summary.failed).toBe(0);

      const expectedAllowlist = ["10.230.0.1", publicEdge.host.wireguardIp!].sort();

      expect(publicEdgeSim.getLastWireguardReconcileRequest()?.edgeUpstreamAllowedIps).toEqual(
        expectedAllowlist,
      );
      expect(workerSim.getLastWireguardReconcileRequest()?.edgeUpstreamAllowedIps).toEqual(
        expectedAllowlist,
      );
      expect(natEdgeSim.getLastWireguardReconcileRequest()?.edgeUpstreamAllowedIps).toEqual(
        expectedAllowlist,
      );
      expect(localSim.getLastWireguardReconcileRequest()?.edgeUpstreamAllowedIps).toBeUndefined();

      const [updatedCp] = await dbClient.db
        .select({ wireguardIp: hosts.wireguardIp })
        .from(hosts)
        .where(eq(hosts.id, DEMO_IDS.hosts.acme));
      expect(updatedCp?.wireguardIp).toBe("10.230.0.1");
    } finally {
      detachPublicEdge();
      detachWorker();
      detachNatEdge();
    }
  });

  it("leaves single-node local-uds wireguardIp null when no remote peers are enrolled", async () => {
    const identity = createEphemeralControlPlaneIdentity({ wireguardPublicKey: wgPubKey(1) });
    hub = new NodeTunnelHubService(identity);

    const cluster = await createCluster(dbClient.db, {
      name: "Single Node Cluster",
      slug: "single-node-cluster",
      wireguardCidr: "10.231.0.0/24",
      wireguardListenPort: 51941,
      wireguardMtu: 1420,
    });
    const fd = await createFaultDomain(dbClient.db, {
      clusterId: cluster.id,
      name: "FD Solo",
      slug: "fd-solo",
    });

    await dbClient.db
      .update(hosts)
      .set({
        clusterId: cluster.id,
        faultDomainId: fd.id,
        nodeRoles: ["control-plane", "edge"],
        networkExposure: "public-direct",
        ipv4Address: "198.51.100.11",
        wireguardIp: null,
        wireguardPublicKey: null,
      })
      .where(eq(hosts.id, DEMO_IDS.hosts.acme));

    const router = new NodeRouterService(
      dbClient,
      new InMemoryDockerSimulatorAdapter(),
      new InMemoryHostSimulatorAdapter(),
      hub,
    );
    const reconciler = new WireguardReconcilerService(dbClient, router, hub);
    await reconciler.reconcileCluster(cluster.id);

    const [soloCp] = await dbClient.db
      .select({ wireguardIp: hosts.wireguardIp })
      .from(hosts)
      .where(eq(hosts.id, DEMO_IDS.hosts.acme));
    expect(soloCp?.wireguardIp).toBeNull();
  });
});
