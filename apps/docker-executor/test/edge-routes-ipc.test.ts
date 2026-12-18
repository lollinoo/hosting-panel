import { X509Certificate } from "node:crypto";
import http from "node:http";
import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  signIpcRequest,
  type AppStackCreateIpcRequest,
  type EdgeRouteUpsertIpcRequest,
  type IpcSigningKey,
  type IpcVerificationKey,
} from "@hosting-panel/contracts";
import {
  createApprovedServiceSpec,
  type ApprovedServiceSpec,
} from "@hosting-panel/executor-contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { issueCert } from "../../api/test/fixtures/tls-certgen.js";
import {
  DockerEngineSocketAdapter,
  DockerExecutorIpcServer,
  ExecutorCodedError,
  ExecutorIpcClientError,
  InMemoryDockerSimulatorAdapter,
  SignedDockerExecutorIpcClient,
  TraefikIngressFileManager,
  buildEdgeMultiUpstreamTraefikYaml,
  buildHardenedContainerCreatePayload,
  isServiceHttpExposed,
  parseNodeRolesFromEnv,
  resolveExecutorBootProfile,
  type IngressCapableDockerExecutor,
  type PanelIngressConfig,
} from "../src/index.js";

const HMAC_SECRET = "0123456789abcdef0123456789abcdef-edge-routes-ipc";
const HMAC_SIGNING_KEY: IpcSigningKey = { keyId: "hmac-v1", algorithm: "hmac-sha256", secret: HMAC_SECRET };
const HMAC_VERIFICATION_KEY: IpcVerificationKey = { keyId: "hmac-v1", algorithm: "hmac-sha256", secret: HMAC_SECRET };

const PANEL_CONFIG: PanelIngressConfig = {
  hostname: "panel.example.it",
  ipv4: "203.0.113.10",
  acmeEmail: "ops@example.it",
  acmeStaging: false,
  acmeCaServer: null,
  acmeCaCertFile: null,
  upstreamPort: 3000,
};

const cleanupDirs: string[] = [];
const cleanupTasks: Array<() => Promise<void>> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  while (cleanupTasks.length > 0) {
    await cleanupTasks.pop()?.();
  }
  for (const dir of cleanupDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

async function makeTempDir(prefix = "hp-edge-ipc-"): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  cleanupDirs.push(dir);
  return dir;
}

function makeEdgeRoute(overrides: Partial<EdgeRouteUpsertIpcRequest> = {}): EdgeRouteUpsertIpcRequest {
  return {
    routeKey: "site_alpha",
    hostnames: ["alpha.example.it"],
    upstreams: [
      { hostId: "worker_1", wireguardIp: "10.200.0.11", port: 18080 },
      { hostId: "worker_2", wireguardIp: "10.200.0.12", port: 18080 },
    ],
    ...overrides,
  };
}

function makeBaseSiteSpec(overrides: Partial<Parameters<typeof createApprovedServiceSpec>[0]> = {}): ApprovedServiceSpec {
  return createApprovedServiceSpec({
    serviceInstanceId: "svc_alpha",
    siteId: "site_alpha",
    organizationId: "org_1",
    image: "nginx:1.27-alpine",
    containerName: "hp_site_alpha_web",
    env: {},
    portBindings: [],
    resourceLimits: null,
    ...overrides,
  });
}

async function startIpc(executor: IngressCapableDockerExecutor) {
  const server = new DockerExecutorIpcServer({
    executor,
    keyring: { "hmac-v1": HMAC_VERIFICATION_KEY },
    transport: "loopback-test",
  });
  cleanupTasks.push(() => server.stop());
  const bound = await server.start();
  const client = new SignedDockerExecutorIpcClient({
    signingKey: HMAC_SIGNING_KEY,
    transport: "loopback-test",
    port: bound.port,
  });
  const rawSigned = async (method: "GET" | "POST" | "DELETE", pathWithQuery: string, body?: unknown) => {
    const text = body !== undefined ? JSON.stringify(body) : "";
    const headers = signIpcRequest({
      method,
      pathWithQuery,
      body: body !== undefined ? text : null,
      key: HMAC_SIGNING_KEY,
    });
    const res = await fetch(`http://127.0.0.1:${String(bound.port)}${pathWithQuery}`, {
      method,
      headers: {
        ...headers,
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      },
      ...(body !== undefined ? { body: text } : {}),
    });
    return { status: res.status, json: (await res.json()) as Record<string, unknown> };
  };
  return { server, client, rawSigned };
}

async function startFakeDockerSocket() {
  const dir = await makeTempDir("hp-fake-docker-");
  const socketPath = path.join(dir, "docker.sock");
  const calls: Array<{ method: string; url: string; body: unknown }> = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      const body = raw.length > 0 ? (JSON.parse(raw) as unknown) : null;
      const url = req.url ?? "/";
      calls.push({ method: req.method ?? "GET", url, body });

      const send = (status: number, payload?: unknown) => {
        res.writeHead(status, { "Content-Type": "application/json" });
        res.end(payload !== undefined ? JSON.stringify(payload) : "");
      };

      if (req.method === "GET" && url.includes("/images/") && url.endsWith("/json")) {
        return send(200, { Id: "sha256:img" });
      }
      if (req.method === "GET" && /\/networks\/[^/?]+$/.test(url.replace(/^\/v\d+\.\d+/, ""))) {
        return send(404, { message: "not found" });
      }
      if (req.method === "GET" && url.includes("/networks")) {
        return send(200, []);
      }
      if (req.method === "POST" && url.endsWith("/networks/create")) {
        return send(201, { Id: "net_1" });
      }
      if (req.method === "POST" && url.includes("/networks/") && url.endsWith("/connect")) {
        return send(200, {});
      }
      if (req.method === "GET" && url.includes("/containers/json")) {
        return send(200, []);
      }
      if (req.method === "GET" && url.includes("/containers/") && url.endsWith("/json")) {
        return send(404, { message: "not found" });
      }
      if (req.method === "POST" && url.includes("/containers/create")) {
        return send(201, { Id: "ctr_1" });
      }
      if (req.method === "POST" && url.includes("/containers/") && url.endsWith("/start")) {
        return send(204);
      }
      return send(200, {});
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, () => resolve());
  });
  cleanupTasks.push(
    () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  );
  return { socketPath, calls };
}

describe("parseNodeRolesFromEnv and resolveExecutorBootProfile", () => {
  it("parses valid comma-separated roles, ignores whitespace/empty entries, and warns on unknown tokens", () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const roles = parseNodeRolesFromEnv({ HP_NODE_ROLES: " edge , ,bogus, worker, edge " });
    expect([...roles].sort()).toEqual(["edge", "worker"]);
    expect(warnSpy).toHaveBeenCalledTimes(1);
    const logged = JSON.parse(String(warnSpy.mock.calls[0]?.[0])) as Record<string, unknown>;
    expect(logged.event).toBe("unknown_node_role_ignored");
    expect(logged.role).toBe("bogus");
  });

  it.each([
    {
      label: "CP with panel configured",
      env: { HP_NODE_ROLES: "control-plane" },
      panel: PANEL_CONFIG,
      expectedIngress: true,
      expectedPureEdge: false,
      expectedExposure: "public-direct",
    },
    {
      label: "legacy single-node without HP_NODE_ROLES and without panel",
      env: {},
      panel: null,
      expectedIngress: false,
      expectedPureEdge: false,
      expectedExposure: "public-direct",
    },
    {
      label: "remote edge+worker without panel",
      env: { HP_NODE_ROLES: "edge,worker" },
      panel: null,
      expectedIngress: true,
      expectedPureEdge: false,
      expectedExposure: "public-direct",
    },
    {
      label: "pure edge without panel",
      env: { HP_NODE_ROLES: "edge" },
      panel: null,
      expectedIngress: true,
      expectedPureEdge: true,
      expectedExposure: "public-direct",
    },
    {
      label: "worker-only without panel",
      env: { HP_NODE_ROLES: "worker" },
      panel: null,
      expectedIngress: false,
      expectedPureEdge: false,
      expectedExposure: "public-direct",
    },
    {
      label: "edge with nat-outbound exposure refused for ingress",
      env: { HP_NODE_ROLES: "edge", HP_NETWORK_EXPOSURE: "nat-outbound" },
      panel: null,
      expectedIngress: false,
      expectedPureEdge: true,
      expectedExposure: "nat-outbound",
    },
    {
      label: "edge+data is not pure edge",
      env: { HP_NODE_ROLES: "edge,data" },
      panel: null,
      expectedIngress: true,
      expectedPureEdge: false,
      expectedExposure: "public-direct",
    },
  ])("$label", ({ env, panel, expectedIngress, expectedPureEdge, expectedExposure }) => {
    const profile = resolveExecutorBootProfile(env, panel);
    expect(profile.shouldEnsureIngressProxy).toBe(expectedIngress);
    expect(profile.isPureEdgeNode).toBe(expectedPureEdge);
    expect(profile.networkExposure).toBe(expectedExposure);
  });
});

describe("site upstreamBind and skipLocalIngress", () => {
  it("binds only the WireGuard IP and publishedPort, preserving existing 127.0.0.1 binding", () => {
    const spec = makeBaseSiteSpec({
      upstreamBind: { wireguardIp: "10.200.0.15", publishedPort: 18421 },
    });
    expect(isServiceHttpExposed(spec)).toBe(true);
    const payload = buildHardenedContainerCreatePayload(spec);
    expect(payload.ExposedPorts).toEqual({ "80/tcp": {} });
    expect(payload.HostConfig.PortBindings).toEqual({
      "80/tcp": [{ HostIp: "10.200.0.15", HostPort: "18421" }],
    });

    const combined = makeBaseSiteSpec({
      internalPort: 8080,
      portBindings: [{ containerPort: 8080, hostPort: 19001 }],
      upstreamBind: { wireguardIp: "100.64.1.7", publishedPort: 27999 },
    });
    const combinedPayload = buildHardenedContainerCreatePayload(combined);
    expect(combinedPayload.ExposedPorts).toEqual({ "8080/tcp": {} });
    expect(combinedPayload.HostConfig.PortBindings).toEqual({
      "8080/tcp": [
        { HostIp: "127.0.0.1", HostPort: "19001" },
        { HostIp: "100.64.1.7", HostPort: "27999" },
      ],
    });
  });

  it("falls back to portBindings[0].containerPort when internalPort is omitted", () => {
    const spec = makeBaseSiteSpec({
      portBindings: [{ containerPort: 3001 }],
      upstreamBind: { wireguardIp: "172.16.0.4", publishedPort: 18000 },
    });
    const payload = buildHardenedContainerCreatePayload(spec);
    expect(payload.ExposedPorts).toEqual({ "3001/tcp": {} });
    expect(payload.HostConfig.PortBindings).toEqual({
      "3001/tcp": [{ HostIp: "172.16.0.4", HostPort: "18000" }],
    });
  });

  it.each([
    ["0.0.0.0", 18080],
    ["127.0.0.1", 18080],
    ["203.0.113.10", 18080],
    ["169.254.169.254", 18080],
    ["10.200.0.15", 17999],
    ["10.200.0.15", 28000],
    ["10.200.0.15", 80],
    ["10.200.0.15", 18080.5],
  ])("rejects invalid upstreamBind %s:%s with HOST_POLICY_DENIED", (wireguardIp, publishedPort) => {
    expect(() =>
      makeBaseSiteSpec({ upstreamBind: { wireguardIp, publishedPort } }),
    ).toThrow(expect.objectContaining({ code: "HOST_POLICY_DENIED" }));

    const forged = {
      ...makeBaseSiteSpec(),
      upstreamBind: { wireguardIp, publishedPort },
    } as ApprovedServiceSpec;
    expect(() => buildHardenedContainerCreatePayload(forged)).toThrowError(ExecutorCodedError);
    expect(() => buildHardenedContainerCreatePayload(forged)).toThrow(
      expect.objectContaining({ code: "HOST_POLICY_DENIED" }),
    );
  });

  it("skipLocalIngress in DockerEngineSocketAdapter publishes non-internal network, binds WG IP, skips proxy, and removes stale route file", async () => {
    const { socketPath, calls } = await startFakeDockerSocket();
    const root = await makeTempDir();
    const ingressRoot = path.join(root, "ingress");
    const dynamicDir = path.join(ingressRoot, "dynamic");
    await mkdir(dynamicDir, { recursive: true });
    const staleRoute = path.join(dynamicDir, "site_site_alpha.yml");
    await writeFile(staleRoute, "# @hp-route {\"serviceInstanceId\":\"svc_alpha\",\"containerName\":\"hp_site_alpha_web\",\"internalPort\":80,\"hosts\":[{\"hostname\":\"alpha.example.it\",\"tls\":false,\"httpsRedirect\":false,\"redirectTo\":null}]}\n");

    const adapter = new DockerEngineSocketAdapter({
      dockerSocketPath: socketPath,
      secretsRootDir: path.join(root, "secrets"),
      ingressRootDir: ingressRoot,
      siteMailDir: path.join(root, "mail"),
      sitePhpDir: path.join(root, "php"),
      pullMissingImages: false,
    });

    const result = await adapter.deployService(
      makeBaseSiteSpec({
        domains: ["alpha.example.it"],
        upstreamBind: { wireguardIp: "10.200.0.15", publishedPort: 18500 },
        skipLocalIngress: true,
      }),
    );

    expect(result.ingressConfigured).toBe(false);
    const createSiteNet = calls.find(
      (c) =>
        c.method === "POST" &&
        c.url.endsWith("/networks/create") &&
        (c.body as { Name?: string } | null)?.Name === "hp_site_site_alpha_net",
    );
    expect((createSiteNet?.body as { Internal?: boolean } | null)?.Internal).toBe(false);
    const createContainer = calls.find(
      (c) => c.method === "POST" && c.url.includes("/containers/create?name=hp_site_alpha_web"),
    );
    expect((createContainer?.body as { HostConfig?: { PortBindings?: unknown } } | null)?.HostConfig?.PortBindings).toEqual({
      "80/tcp": [{ HostIp: "10.200.0.15", HostPort: "18500" }],
    });
    expect(calls.some((c) => c.url.includes("hp_ingress_proxy"))).toBe(false);
    await expect(stat(staleRoute)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("skipLocalIngress in simulator skips ingress proxy and appliedRoutes while tracking siteUpstreamBindings", async () => {
    const root = await makeTempDir();
    const ingressRoot = path.join(root, "ingress");
    const dynamicDir = path.join(ingressRoot, "dynamic");
    await mkdir(dynamicDir, { recursive: true });
    const staleRoute = path.join(dynamicDir, "site_site_alpha.yml");
    await writeFile(staleRoute, "# @hp-route {\"serviceInstanceId\":\"svc_alpha\",\"containerName\":\"hp_site_alpha_web\",\"internalPort\":80,\"hosts\":[{\"hostname\":\"alpha.example.it\",\"tls\":false,\"httpsRedirect\":false,\"redirectTo\":null}]}\n");

    const sim = new InMemoryDockerSimulatorAdapter({ ingressRootDir: ingressRoot });
    const result = await sim.deployService(
      makeBaseSiteSpec({
        hostRoutes: [{ hostname: "alpha.example.it", tls: true, httpsRedirect: true, redirectTo: null }],
        upstreamBind: { wireguardIp: "10.200.0.21", publishedPort: 18501 },
        skipLocalIngress: true,
      }),
    );

    expect(result.ingressConfigured).toBe(false);
    expect(sim.getSimulatedIngressProxyInspect()).toBeNull();
    expect(sim.appliedRoutes.size).toBe(0);
    expect(sim.siteUpstreamBindings.get("svc_alpha")).toEqual({
      wireguardIp: "10.200.0.21",
      publishedPort: 18501,
    });
    await expect(stat(staleRoute)).rejects.toMatchObject({ code: "ENOENT" });
  });
});

describe("listEdgeMultiUpstreamRouteKeys", () => {
  it("returns [] on ENOENT and sorted unique matching edge route keys otherwise", async () => {
    const root = await makeTempDir();
    const manager = new TraefikIngressFileManager(path.join(root, "missing-ingress"));
    await expect(manager.listEdgeMultiUpstreamRouteKeys()).resolves.toEqual([]);

    await mkdir(manager.dynamicDirPath, { recursive: true });
    await writeFile(path.join(manager.dynamicDirPath, "edge_zeta.yml"), "http: {}\n");
    await writeFile(path.join(manager.dynamicDirPath, "edge_alpha-1.yml"), "http: {}\n");
    await writeFile(path.join(manager.dynamicDirPath, "edge_BAD.yml"), "http: {}\n");
    await writeFile(path.join(manager.dynamicDirPath, "edge_a..b.yml"), "http: {}\n");
    await writeFile(path.join(manager.dynamicDirPath, "site_alpha.yml"), "http: {}\n");
    await writeFile(path.join(manager.dynamicDirPath, "app_stack1.yml"), "http: {}\n");
    await writeFile(path.join(manager.dynamicDirPath, "hp-panel.yml"), "http: {}\n");

    await expect(manager.listEdgeMultiUpstreamRouteKeys()).resolves.toEqual(["alpha-1", "zeta"]);
  });

  it("includes edge_*.yml hostnames in listRoutedHostnames and ignores malformed comment JSON", async () => {
    const root = await makeTempDir();
    const manager = new TraefikIngressFileManager(path.join(root, "ingress"));
    await manager.writeEdgeMultiUpstreamRoutes(
      "site_alpha",
      buildEdgeMultiUpstreamTraefikYaml({
        routeKey: "site_alpha",
        hostnames: ["www.alpha.example.it", "alpha.example.it"],
        upstreams: [{ hostId: "worker_1", wireguardIp: "10.200.0.11", port: 18080 }],
      }),
    );
    await writeFile(
      path.join(manager.dynamicDirPath, "edge_corrupt.yml"),
      "# Managed by hp-docker-executor for edge route corrupt — DO NOT EDIT\n# @hp-edge-hosts [not-json\nhttp: {}\n",
    );
    await writeFile(
      path.join(manager.dynamicDirPath, "edge_mixed.yml"),
      '# @hp-edge-hosts ["BETA.EXAMPLE.IT", 42, "*.bad.example.it"]\nhttp: {}\n',
    );

    await expect(manager.listRoutedHostnames()).resolves.toEqual([
      "alpha.example.it",
      "beta.example.it",
      "www.alpha.example.it",
    ]);
  });
});

describe("edge SNI guardHosts and pure edge getPanelContainers", () => {
  const versionId = "ctv_00000000000000000000000000000001";
  const makeWildcardCert = () => {
    const cert = issueCert({ dns: ["*.example.it"] });
    return {
      action: "putVersion" as const,
      versionId,
      fullchainPem: cert.pem,
      keyPem: cert.keyPem,
      fingerprintSha256: new X509Certificate(cert.pem).fingerprint256.replaceAll(":", "").toLowerCase(),
    };
  };

  it("rejects wildcard manual TLS publish attempting to hijack an edge_*.yml hostname on adapter and simulator", async () => {
    const root = await makeTempDir();
    const { socketPath } = await startFakeDockerSocket();
    const adapter = new DockerEngineSocketAdapter({
      dockerSocketPath: socketPath,
      secretsRootDir: path.join(root, "secrets"),
      ingressRootDir: path.join(root, "ingress"),
    });
    await adapter.applyEdgeRoute(makeEdgeRoute({ routeKey: "site_alpha", hostnames: ["alpha.example.it"] }));
    const wildcard = makeWildcardCert();
    await adapter.manualTls(wildcard);
    const adapterRes = await adapter.manualTls({
      action: "publish",
      baseGeneration: 0,
      entries: [{ versionId, assignedHosts: ["assigned.example.it"] }],
      expect: [],
    });
    expect(adapterRes.outcome).toBe("captures_host");
    expect(adapterRes.violations).toEqual(
      expect.arrayContaining([expect.objectContaining({ kind: "captures_host", hostname: "alpha.example.it" })]),
    );

    const sim = new InMemoryDockerSimulatorAdapter({ ingressRootDir: path.join(root, "sim-ingress") });
    await sim.applyEdgeRoute(makeEdgeRoute({ routeKey: "site_alpha", hostnames: ["alpha.example.it"] }));
    await sim.manualTls(wildcard);
    const simRes = await sim.manualTls({
      action: "publish",
      baseGeneration: 0,
      entries: [{ versionId, assignedHosts: ["assigned.example.it"] }],
      expect: [],
    });
    expect(simRes.outcome).toBe("captures_host");
    expect(simRes.violations).toEqual(
      expect.arrayContaining([expect.objectContaining({ kind: "captures_host", hostname: "alpha.example.it" })]),
    );
  });

  it("reports shared_database.expected=false and ingress_proxy.expected=true for a pure edge adapter", async () => {
    const root = await makeTempDir();
    const { socketPath } = await startFakeDockerSocket();
    const profile = resolveExecutorBootProfile({ HP_NODE_ROLES: "edge" }, null);
    const adapter = new DockerEngineSocketAdapter({
      dockerSocketPath: socketPath,
      secretsRootDir: path.join(root, "secrets"),
      ingressRootDir: path.join(root, "ingress"),
      sftpStateDir: path.join(root, "sftp"),
      mailRelaySecretDir: path.join(root, "mail"),
      expectSharedDatabase: !profile.isPureEdgeNode,
      expectIngressProxy: profile.shouldEnsureIngressProxy,
    });
    const rows = await adapter.getPanelContainers();
    expect(rows.find((r) => r.component === "shared_database")?.expected).toBe(false);
    expect(rows.find((r) => r.component === "ingress_proxy")?.expected).toBe(true);
  });
});

describe("signed IPC /v1/ingress/ensure and /v1/edge/routes", () => {
  it("round-trips ensure, upsert (idempotent), list, remove, and deploy upstreamBind on disk", async () => {
    const root = await makeTempDir();
    const sim = new InMemoryDockerSimulatorAdapter({
      ingressRootDir: path.join(root, "ingress"),
      panel: PANEL_CONFIG,
    });
    const { client, rawSigned } = await startIpc(sim);

    const ensured = await client.ensureIngressProxy();
    expect(ensured.component).toBe("ingress_proxy");
    expect(ensured.status).toBe("running");

    const req = makeEdgeRoute();
    expect(await client.applyEdgeRoute(req)).toEqual({ routeKey: "site_alpha", changed: true });
    expect(await client.applyEdgeRoute(req)).toEqual({ routeKey: "site_alpha", changed: false });
    expect(await client.applyEdgeRoute(makeEdgeRoute({ routeKey: "site_beta", hostnames: ["beta.example.it"] }))).toEqual({
      routeKey: "site_beta",
      changed: true,
    });
    expect(await client.listEdgeRoutes()).toEqual({ routeKeys: ["site_alpha", "site_beta"] });
    expect(await client.applyEdgeRoute(makeEdgeRoute({ forceHttps: false }))).toEqual({
      routeKey: "site_alpha",
      changed: true,
    });

    await expect(client.removeEdgeRoute("site_alpha")).resolves.toEqual({ routeKey: "site_alpha", removed: true });
    await expect(client.removeEdgeRoute("site_alpha")).resolves.toEqual({ routeKey: "site_alpha", removed: false });
    await expect(client.listEdgeRoutes()).resolves.toEqual({ routeKeys: ["site_beta"] });
    expect(sim.edgeRouteHistory.map((h) => `${h.action}:${h.routeKey}`)).toEqual([
      "apply:site_alpha",
      "apply:site_alpha",
      "apply:site_beta",
      "apply:site_alpha",
      "remove:site_alpha",
      "remove:site_alpha",
    ]);

    const badEscape = await rawSigned("DELETE", "/v1/edge/routes/%E0%A4%A");
    expect(badEscape.status).toBe(400);
    expect((badEscape.json.error as { code?: string }).code).toBe("VALIDATION_ERROR");

    const badKey = await rawSigned("DELETE", "/v1/edge/routes/UPPER_BAD");
    expect(badKey.status).toBe(403);
    expect((badKey.json.error as { code?: string }).code).toBe("HOST_POLICY_DENIED");

    const reservedName = await rawSigned(
      "POST",
      "/v1/edge/routes",
      makeEdgeRoute({ routeKey: "bad_panel", hostnames: ["PANEL.EXAMPLE.IT"] }),
    );
    expect(reservedName.status).toBe(403);
    expect((reservedName.json.error as { code?: string }).code).toBe("HOST_POLICY_DENIED");

    const reservedIp = await rawSigned(
      "POST",
      "/v1/edge/routes",
      makeEdgeRoute({ routeKey: "bad_ip", hostnames: ["203.0.113.10"] }),
    );
    expect(reservedIp.status).toBe(403);
    expect((reservedIp.json.error as { code?: string }).code).toBe("HOST_POLICY_DENIED");

    const deployRes = await client.deployService(
      makeBaseSiteSpec({
        upstreamBind: { wireguardIp: "10.200.0.30", publishedPort: 18600 },
        skipLocalIngress: true,
      }),
    );
    expect(deployRes.ingressConfigured).toBe(false);
    expect(sim.siteUpstreamBindings.get("svc_alpha")).toEqual({
      wireguardIp: "10.200.0.30",
      publishedPort: 18600,
    });
  });

  it("matches pure in-memory simulator changed/removed semantics without ingressRootDir", async () => {
    const sim = new InMemoryDockerSimulatorAdapter({ panel: PANEL_CONFIG });
    const req = makeEdgeRoute();
    expect(await sim.applyEdgeRoute(req)).toEqual({ routeKey: "site_alpha", changed: true });
    expect(await sim.applyEdgeRoute(req)).toEqual({ routeKey: "site_alpha", changed: false });
    expect(await sim.listEdgeRoutes()).toEqual({ routeKeys: ["site_alpha"] });
    expect(await sim.removeEdgeRoute("site_alpha")).toEqual({ routeKey: "site_alpha", removed: true });
    expect(await sim.removeEdgeRoute("site_alpha")).toEqual({ routeKey: "site_alpha", removed: false });
    expect(await sim.listEdgeRoutes()).toEqual({ routeKeys: [] });
  });

  it("rejects reserved panel hosts in DockerEngineSocketAdapter.applyEdgeRoute and returns NOT_SUPPORTED when unimplemented", async () => {
    const root = await makeTempDir();
    const adapter = new DockerEngineSocketAdapter({
      secretsRootDir: path.join(root, "secrets"),
      ingressRootDir: path.join(root, "ingress"),
      panel: PANEL_CONFIG,
    });
    await expect(
      adapter.applyEdgeRoute(makeEdgeRoute({ hostnames: ["panel.example.it"] })),
    ).rejects.toMatchObject({ code: "HOST_POLICY_DENIED" });
    await expect(
      adapter.applyEdgeRoute(makeEdgeRoute({ hostnames: ["203.0.113.10"] })),
    ).rejects.toMatchObject({ code: "HOST_POLICY_DENIED" });

    const minimal = new InMemoryDockerSimulatorAdapter();
    Object.assign(minimal, {
      applyEdgeRoute: undefined,
      removeEdgeRoute: undefined,
      listEdgeRoutes: undefined,
    });
    const { client } = await startIpc(minimal);
    await expect(client.applyEdgeRoute(makeEdgeRoute())).rejects.toThrow(ExecutorIpcClientError);
    await expect(client.applyEdgeRoute(makeEdgeRoute())).rejects.toMatchObject({ code: "NOT_SUPPORTED" });
    await expect(client.listEdgeRoutes()).rejects.toMatchObject({ code: "NOT_SUPPORTED" });
    await expect(client.removeEdgeRoute("site_alpha")).rejects.toMatchObject({ code: "NOT_SUPPORTED" });
  });

  it("validates and records app stack upstreamBindings in simulator", async () => {
    const sim = new InMemoryDockerSimulatorAdapter({
      appImageAllowlist: [{ repository: "docker.io/library/nginx", runAsUser: null, note: "test fixture" }],
    });
    const baseReq: AppStackCreateIpcRequest = {
      plan: {
        schemaVersion: 1,
        stackId: "app_edge_1",
        organizationId: "org_1",
        templateKey: "custom",
        templateVersion: 1,
        planHash: "b".repeat(64),
        components: [
          {
            componentKey: "web",
            image: `docker.io/library/nginx@sha256:${"a".repeat(64)}`,
            command: null,
            env: {},
            secretEnv: {},
            ports: [8080],
            volumes: [],
            links: [],
            cpuMilli: 250,
            memoryBytes: "268435456",
            pidsLimit: 128,
            user: null,
            healthCheck: null,
            restartPolicy: "unless-stopped",
          },
        ],
        volumes: [],
        networks: [],
        ingress: [{ componentKey: "web", port: 8080 }],
      } as unknown as AppStackCreateIpcRequest["plan"],
    };

    await expect(
      sim.createAppStackComponents({
        ...baseReq,
        upstreamBindings: [
          { componentKey: "web", containerPort: 9999, wireguardIp: "10.200.0.11", publishedPort: 18900 },
        ],
      }),
    ).rejects.toMatchObject({ code: "HOST_POLICY_DENIED" });

    await expect(
      sim.createAppStackComponents({
        ...baseReq,
        upstreamBindings: [
          { componentKey: "web", containerPort: 8080, wireguardIp: "0.0.0.0", publishedPort: 18900 },
        ],
      }),
    ).rejects.toMatchObject({ code: "HOST_POLICY_DENIED" });

    const createSpy = vi
      .spyOn(sim.appStacks, "createAppStackComponents")
      .mockResolvedValue({ stackId: "app_edge_1", components: [] } as never);

    await sim.createAppStackComponents({
      ...baseReq,
      upstreamBindings: [
        { componentKey: "web", containerPort: 8080, wireguardIp: "10.200.0.11", publishedPort: 18900 },
      ],
    });
    expect(createSpy).toHaveBeenCalledTimes(1);
    expect(sim.appStackUpstreamBindings.get("app_edge_1")).toEqual([
      { componentKey: "web", containerPort: 8080, wireguardIp: "10.200.0.11", publishedPort: 18900 },
    ]);
  });
});
