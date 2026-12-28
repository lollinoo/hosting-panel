import { createHash, randomBytes } from "node:crypto";
import { copyFile, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import {
  IPC_NONCE_REFUSED_REASON,
  IpcNonceReplayCache,
  RESTIC_IMAGE,
  cloneDefaultAdminBranding,
  generateEd25519IpcKeyPair,
  signIpcRequest,
  type IpcSigningKey,
  type IpcVerificationKey,
  type SiteHostRoute,
} from "@hosting-panel/contracts";
import {
  createApprovedServiceSpec,
  type ApprovedServiceSpec,
} from "@hosting-panel/executor-contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  type DockerContainerInspectPayload,
  BACKUPS_TEST_TIMEOUT_MS,
  BackupRunner,
  BACKUPS_SITE_IDLE_TIMEOUT_MS,
  BACKUPS_TIMEOUT_MS,
  DEFAULT_BACKUP_KEY_FILE,
  DEFAULT_BACKUP_WORK_DIR,
  buildHardenedContainerCreatePayload,
  detectOutOfBandContainerModification,
  siteMailBinds,
  DockerEngineSocketAdapter,
  DockerExecutorIpcServer,
  ExecutorIpcClientError,
  INGRESS_PROXY_CONTAINER_NAME,
  InMemoryDockerSimulatorAdapter,
  MANAGED_DOCKER_LABELS,
  SignedDockerExecutorIpcClient,
  SimulatedBackups,
  bootstrapDockerExecutorDaemon,
  parsePanelIngressConfigFromEnv,
  buildIngressProxyContainerPayload,
  buildPanelDynamicYaml,
  buildTraefikStaticYaml,
  readRestoreNote,
  validateCertifiedCapabilities,
  type PanelIngressConfig,
} from "../src/index.js";
import { issueCert } from "../../api/test/fixtures/tls-certgen.js";
import * as probes from "../src/manual-tls-probe.js";
import { TraefikIngressFileManager } from "../src/traefik-config.js";
import { writeRestoreNote } from "../src/restore-jobs.js";
import {
  DockerSocketHttpClient,
  REMOVAL_IN_PROGRESS_POLL_MS,
  REMOVAL_IN_PROGRESS_WAIT_MS,
} from "../src/docker-engine-adapter.js";
import { type MockDockerDaemon, startMockDockerDaemon } from "./mock-docker-daemon.js";

const HMAC_SECRET = "0123456789abcdef0123456789abcdef-phase2-ipc-key";
const HMAC_SIGNING_KEY: IpcSigningKey = {
  keyId: "hmac-v1",
  algorithm: "hmac-sha256",
  secret: HMAC_SECRET,
};
const HMAC_VERIFICATION_KEY: IpcVerificationKey = {
  keyId: "hmac-v1",
  algorithm: "hmac-sha256",
  secret: HMAC_SECRET,
};

function rawUnixHttpRequest(options: {
  readonly socketPath: string;
  readonly method: string;
  readonly pathWithQuery: string;
  readonly headers?: Record<string, string>;
  readonly body?: string;
}): Promise<{ readonly statusCode: number; readonly json: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const bodyBuf = options.body !== undefined ? Buffer.from(options.body, "utf8") : undefined;
    const req = http.request(
      {
        socketPath: options.socketPath,
        method: options.method,
        path: options.pathWithQuery,
        headers: {
          ...(options.headers ?? {}),
          ...(bodyBuf ? { "Content-Type": "application/json", "Content-Length": String(bodyBuf.length) } : {}),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<
            string,
            unknown
          >;
          resolve({ statusCode: res.statusCode ?? 500, json: parsed });
        });
      },
    );
    req.on("error", reject);
    if (bodyBuf) {
      req.write(bodyBuf);
    }
    req.end();
  });
}

describe("@hosting-panel/docker-executor (Wave 2A — HCP-SPEC-003)", () => {
  const cleanupTasks: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanupTasks.length > 0) {
      const fn = cleanupTasks.pop();
      if (fn) {
        await fn();
      }
    }
  });

  it("AC-F2-01: binds UDS with 0660 permissions, refuses 0.0.0.0 or fixed TCP ports, and executes full IPC lifecycle", async () => {
    const simulator = new InMemoryDockerSimulatorAdapter();

    expect(
      () =>
        new DockerExecutorIpcServer({
          executor: simulator,
          keyring: { "hmac-v1": HMAC_VERIFICATION_KEY },
          transport: "loopback-test",
          host: "0.0.0.0",
        }),
    ).toThrow(/127\.0\.0\.1:0/);

    expect(
      () =>
        new DockerExecutorIpcServer({
          executor: simulator,
          keyring: { "hmac-v1": HMAC_VERIFICATION_KEY },
          transport: "loopback-test",
          port: 9090,
        }),
    ).toThrow(/ephemeral/);

    expect(
      () =>
        new DockerExecutorIpcServer({
          executor: simulator,
          keyring: { "hmac-v1": HMAC_VERIFICATION_KEY },
          transport: "uds",
          host: "127.0.0.1",
        }),
    ).toThrow(/forbidden/);

    const socketPath = `/tmp/hp-exec-test-${randomBytes(5).toString("hex")}.sock`;
    const server = new DockerExecutorIpcServer({
      executor: simulator,
      keyring: { "hmac-v1": HMAC_VERIFICATION_KEY },
      transport: "uds",
      socketPath,
      runtimeBackend: "local-simulator",
    });
    cleanupTasks.push(() => server.stop());

    const endpoint = await server.start();
    expect(endpoint.transport).toBe("uds");
    expect(endpoint.socketPath).toBe(socketPath);

    const sockStat = await stat(socketPath);
    expect(sockStat.isSocket()).toBe(true);
    expect(sockStat.mode & 0o777).toBe(0o660);

    const client = new SignedDockerExecutorIpcClient({
      signingKey: HMAC_SIGNING_KEY,
      transport: "uds",
      socketPath,
    });

    const health = await client.checkHealth();
    expect(health.component).toBe("docker_executor");
    expect(health.status).toBe("online");
    expect(health.dockerEngineReachable).toBe(true);

    const ingressEnsure = await client.ensureIngressProxy();
    expect(ingressEnsure.component).toBe("ingress_proxy");
    expect(ingressEnsure.status).toBe("running");

    const spec = createApprovedServiceSpec({
      serviceInstanceId: "svc_uds_1",
      siteId: "site_uds_1",
      organizationId: "org_1",
      image: "nginx:1.27-alpine",
      containerName: "hp-svc-uds-1",
      env: { APP_ENV: "production" },
      revisionNumber: 3,
      specHash: "sha256_rev3_hash",
      domains: ["uds-site.example.test"],
      exposeHttp: true,
      internalPort: 80,
      resolvedSecrets: {
        APP_DB_PASS: "uds-secret-value-123",
      },
    });

    const deployRes = await client.deployService(spec);
    expect(deployRes.status).toBe("succeeded");
    expect(deployRes.containerStatus).toBe("running");
    expect(deployRes.ingressConfigured).toBe(true);

    const observed = await client.getObservedState("svc_uds_1");
    expect(observed).not.toBeNull();
    expect(observed?.observedStatus).toBe("running");
    expect(observed?.observedRevisionHash).toBe("sha256_rev3_hash");
    expect(observed?.outOfBandModified).toBe(false);

    simulator.simulateOutOfBandModification("svc_uds_1", { image: "nginx:tampered" });
    const driftedObserved = await client.getObservedState("svc_uds_1");
    expect(driftedObserved?.outOfBandModified).toBe(true);

    const restartRes = await client.restartService("svc_uds_1");
    expect(restartRes.containerStatus).toBe("running");

    const stopRes = await client.stopService("svc_uds_1");
    expect(stopRes.containerStatus).toBe("stopped");
    expect(simulator.hasActiveVirtualSecret("svc_uds_1")).toBe(false);

    const deleteRes = await client.deleteService("svc_uds_1");
    expect(deleteRes.status).toBe("succeeded");
    expect(await client.getObservedState("svc_uds_1")).toBeNull();

    await server.stop();
    await expect(stat(socketPath)).rejects.toThrow();
  });

  it("AC-F2-02: enforces HMAC-SHA256 & Ed25519 signatures, rejects missing headers, tampered body, >30s skew (401), and nonce replay (409)", async () => {
    const ed25519Pair = generateEd25519IpcKeyPair("ed25519-hub-v1");
    const simulator = new InMemoryDockerSimulatorAdapter();
    const socketPath = `/tmp/hp-exec-test-${randomBytes(5).toString("hex")}.sock`;
    let fixedNowMs = 1_762_550_000_000;

    const server = new DockerExecutorIpcServer({
      executor: simulator,
      keyring: {
        "hmac-v1": HMAC_VERIFICATION_KEY,
        "ed25519-hub-v1": ed25519Pair.verificationKey,
      },
      transport: "uds",
      socketPath,
      nowMs: () => fixedNowMs,
    });
    cleanupTasks.push(() => server.stop());
    await server.start();

    // 1. Valid Ed25519 signed request succeeds
    const edHeaders = signIpcRequest({
      method: "GET",
      pathWithQuery: "/v1/health",
      key: ed25519Pair.signingKey,
      timestampMs: fixedNowMs,
      nonce: "nonce-ed25519-valid-1",
    });
    const edRes = await rawUnixHttpRequest({
      socketPath,
      method: "GET",
      pathWithQuery: "/v1/health",
      headers: { ...edHeaders },
    });
    expect(edRes.statusCode).toBe(200);

    // 2. Missing headers -> 401
    const unauthRes = await rawUnixHttpRequest({
      socketPath,
      method: "GET",
      pathWithQuery: "/v1/health",
    });
    expect(unauthRes.statusCode).toBe(401);
    expect((unauthRes.json.error as { code: string }).code).toBe("UNAUTHENTICATED");

    // 3. Tampered body -> 401
    const originalBody = JSON.stringify({
      serviceInstanceId: "svc_1",
      action: "restart",
    });
    const tamperedBody = JSON.stringify({
      serviceInstanceId: "svc_1",
      action: "delete",
    });
    const bodyHeaders = signIpcRequest({
      method: "POST",
      pathWithQuery: "/v1/services/action",
      body: originalBody,
      key: HMAC_SIGNING_KEY,
      timestampMs: fixedNowMs,
      nonce: "nonce-body-tamper-1",
    });
    const tamperedRes = await rawUnixHttpRequest({
      socketPath,
      method: "POST",
      pathWithQuery: "/v1/services/action",
      headers: { ...bodyHeaders },
      body: tamperedBody,
    });
    expect(tamperedRes.statusCode).toBe(401);
    expect((tamperedRes.json.error as { code: string }).code).toBe("UNAUTHENTICATED");

    // 4. Clock skew > 30s (past and future) -> 401
    const staleHeaders = signIpcRequest({
      method: "GET",
      pathWithQuery: "/v1/health",
      key: HMAC_SIGNING_KEY,
      timestampMs: fixedNowMs - 31_000,
      nonce: "nonce-skew-past-1",
    });
    const staleRes = await rawUnixHttpRequest({
      socketPath,
      method: "GET",
      pathWithQuery: "/v1/health",
      headers: { ...staleHeaders },
    });
    expect(staleRes.statusCode).toBe(401);

    const futureHeaders = signIpcRequest({
      method: "GET",
      pathWithQuery: "/v1/health",
      key: HMAC_SIGNING_KEY,
      timestampMs: fixedNowMs + 35_000,
      nonce: "nonce-skew-future-1",
    });
    const futureRes = await rawUnixHttpRequest({
      socketPath,
      method: "GET",
      pathWithQuery: "/v1/health",
      headers: { ...futureHeaders },
    });
    expect(futureRes.statusCode).toBe(401);

    // 5. Replayed nonce -> first 200, second 409 CONFLICT
    const replayHeaders = signIpcRequest({
      method: "GET",
      pathWithQuery: "/v1/health",
      key: HMAC_SIGNING_KEY,
      timestampMs: fixedNowMs,
      nonce: "nonce-replay-check-1",
    });
    const firstTry = await rawUnixHttpRequest({
      socketPath,
      method: "GET",
      pathWithQuery: "/v1/health",
      headers: { ...replayHeaders },
    });
    expect(firstTry.statusCode).toBe(200);

    fixedNowMs += 1_000;
    const secondTry = await rawUnixHttpRequest({
      socketPath,
      method: "GET",
      pathWithQuery: "/v1/health",
      headers: { ...replayHeaders },
    });
    expect(secondTry.statusCode).toBe(409);
    expect((secondTry.json.error as { code: string }).code).toBe("IDEMPOTENCY_CONFLICT");
  });

  it("never accepts a signed request twice: a request signed before the daemon started is refused, a full nonce cache refuses and keeps every live nonce", async () => {
    const simulator = new InMemoryDockerSimulatorAdapter();
    const socketPath = `/tmp/hp-exec-test-${randomBytes(5).toString("hex")}.sock`;
    const startedAtMs = 1_762_550_000_000;
    let nowMs = startedAtMs;

    // The cache is created with the server, at the clock of the daemon.
    const server = new DockerExecutorIpcServer({
      executor: simulator,
      keyring: { "hmac-v1": HMAC_VERIFICATION_KEY },
      transport: "uds",
      socketPath,
      nowMs: () => nowMs,
    });
    cleanupTasks.push(() => server.stop());
    await server.start();

    const get = async (nonce: string, timestampMs: number) =>
      rawUnixHttpRequest({
        socketPath,
        method: "GET",
        pathWithQuery: "/v1/health",
        headers: {
          ...signIpcRequest({ method: "GET", pathWithQuery: "/v1/health", key: HMAC_SIGNING_KEY, timestampMs, nonce }),
        },
      });

    // Signed one ms before the start (a request captured before a restart): refused as expired.
    const beforeStart = await get("nonce-before-start-1", startedAtMs - 1);
    expect(beforeStart.statusCode).toBe(401);
    expect((beforeStart.json.error as { code: string }).code).toBe("UNAUTHENTICATED");
    expect((await get("nonce-at-start-0001", startedAtMs)).statusCode).toBe(200);

    // A cache that is full of live nonces refuses the new request and forgets none of them.
    const fullSocketPath = `/tmp/hp-exec-test-${randomBytes(5).toString("hex")}.sock`;
    const fullServer = new DockerExecutorIpcServer({
      executor: simulator,
      keyring: { "hmac-v1": HMAC_VERIFICATION_KEY },
      transport: "uds",
      socketPath: fullSocketPath,
      nowMs: () => nowMs,
      nonceCache: new IpcNonceReplayCache({ maxEntries: 2, createdAtMs: startedAtMs }),
    });
    cleanupTasks.push(() => fullServer.stop());
    await fullServer.start();
    const getFull = async (nonce: string) =>
      rawUnixHttpRequest({
        socketPath: fullSocketPath,
        method: "GET",
        pathWithQuery: "/v1/health",
        headers: {
          ...signIpcRequest({ method: "GET", pathWithQuery: "/v1/health", key: HMAC_SIGNING_KEY, timestampMs: nowMs, nonce }),
        },
      });
    expect((await getFull("nonce-full-first-0001")).statusCode).toBe(200);
    expect((await getFull("nonce-full-second-001")).statusCode).toBe(200);
    const refused = await getFull("nonce-full-third-0001");
    expect(refused.statusCode).toBe(409);
    expect(refused.json.error).toMatchObject({
      code: "IDEMPOTENCY_CONFLICT",
      message: "IPC nonce cache is full, request rejected",
      details: [{ message: "IPC nonce cache is full, request rejected", reason: IPC_NONCE_REFUSED_REASON }],
    });
    // The refused nonce was not recorded, and the first nonce is still refused as a replay.
    const replayHeaders = signIpcRequest({
      method: "GET",
      pathWithQuery: "/v1/health",
      key: HMAC_SIGNING_KEY,
      timestampMs: nowMs,
      nonce: "nonce-full-first-0001",
    });
    const replay = await rawUnixHttpRequest({
      socketPath: fullSocketPath,
      method: "GET",
      pathWithQuery: "/v1/health",
      headers: { ...replayHeaders },
    });
    expect(replay.statusCode).toBe(409);
    expect(replay.json.error).toMatchObject({
      message: "Replayed IPC nonce rejected",
      details: [{ message: "Replayed IPC nonce rejected", reason: IPC_NONCE_REFUSED_REASON }],
    });
    // Any other refusal is not marked as a refused nonce.
    expect(beforeStart.json.error).toMatchObject({ details: [] });

    // Once the nonces are out of their window they make room again.
    nowMs += 61_000;
    expect((await getFull("nonce-full-third-0001")).statusCode).toBe(200);
  });

  it("answers 400 VALIDATION_ERROR to a signed observed-state GET whose path segment is a malformed percent-escape", async () => {
    const simulator = new InMemoryDockerSimulatorAdapter();
    const getObservedState = vi.spyOn(simulator, "getObservedState");
    const socketPath = `/tmp/hp-exec-test-${randomBytes(5).toString("hex")}.sock`;
    const server = new DockerExecutorIpcServer({
      executor: simulator,
      keyring: { "hmac-v1": HMAC_VERIFICATION_KEY },
      transport: "uds",
      socketPath,
    });
    cleanupTasks.push(() => server.stop());
    await server.start();

    for (const bad of ["%E0%A4%A", "%", "svc_1%zz"]) {
      const pathWithQuery = `/v1/services/${bad}/observed-state`;
      const headers = signIpcRequest({
        method: "GET",
        pathWithQuery,
        key: HMAC_SIGNING_KEY,
        nonce: randomBytes(8).toString("hex"),
      });
      const res = await rawUnixHttpRequest({ socketPath, method: "GET", pathWithQuery, headers: { ...headers } });
      expect([res.statusCode, (res.json.error as { code: string } | undefined)?.code], bad).toEqual([
        400,
        "VALIDATION_ERROR",
      ]);
    }
    expect(getObservedState).not.toHaveBeenCalled();
  });

  it("AC-F2-03 & AC-F2-05: DockerEngineSocketAdapter enforces HostConfig hardening, per-site bridge networks, zero-sock Traefik ingress, and 0400 tmpfs secrets", async () => {
    const tmpBaseDir = await mkdtemp(path.join(os.tmpdir(), "hp-exec-dirs-"));
    cleanupTasks.push(() => rm(tmpBaseDir, { recursive: true, force: true }));

    const secretsRootDir = path.join(tmpBaseDir, "secrets");
    const ingressRootDir = path.join(tmpBaseDir, "ingress");

    const mockDaemon = await startMockDockerDaemon();
    cleanupTasks.push(() => mockDaemon.close());

    const adapter = new DockerEngineSocketAdapter({
      dockerSocketPath: mockDaemon.socketPath,
      secretsRootDir,
      ingressRootDir,
      ingressHttpPort: 18080,
      pullMissingImages: false,
    });

    expect(await adapter.pingEngine()).toBe(true);

    const spec = createApprovedServiceSpec({
      serviceInstanceId: "svc_prod_web",
      siteId: "site_alpha",
      organizationId: "org_alpha",
      image: "ghcr.io/example/webapp:1.4.2",
      containerName: "hp-site-alpha-web",
      env: {
        NODE_ENV: "production",
        PORT: "3000",
      },
      resourceLimits: {
        cpuMilli: 500,
        memoryBytes: "536870912",
      },
      pidsLimit: 192,
      revisionNumber: 7,
      specHash: "hash_alpha_rev_7",
      domains: ["alpha.hosting.example", "www.alpha.hosting.example"],
      exposeHttp: true,
      internalPort: 3000,
      volumeMounts: [
        {
          volumeSuffix: "uploads",
          containerPath: "/app/uploads",
          readOnly: false,
        },
      ],
      resolvedSecrets: {
        DATABASE_PASSWORD: "ultra-secret-postgres-pw!",
        JWT_PRIVATE_SECRET: "ultra-secret-jwt-key!",
      },
    });

    const deployRes = await adapter.deployService(spec);
    expect(deployRes.status).toBe("succeeded");
    expect(deployRes.ingressConfigured).toBe(true);
    expect(JSON.stringify(deployRes)).not.toContain("ultra-secret-postgres-pw!");
    expect(JSON.stringify(deployRes)).not.toContain("ultra-secret-jwt-key!");

    // Verify /v1.45 versioned Docker Engine endpoints were used
    expect(mockDaemon.requestedPaths.some((p) => p.startsWith("/v1.45/"))).toBe(true);

    // Verify per-site network isolation
    const siteInternalNet = mockDaemon.createdNetworks.find(
      (n) => n.Name === "hp_site_site_alpha_net",
    );
    expect(siteInternalNet).toBeDefined();
    expect(siteInternalNet?.Driver).toBe("bridge");
    expect(siteInternalNet?.Internal).toBe(true);

    const siteEdgeNet = mockDaemon.createdNetworks.find(
      (n) => n.Name === "hp_edge_site_alpha_net",
    );
    expect(siteEdgeNet).toBeDefined();
    expect(siteEdgeNet?.Driver).toBe("bridge");

    // Verify managed volume creation
    expect(mockDaemon.createdVolumes).toContain("hp_vol_svc_prod_web_uploads");

    // Inspect created tenant container in mock daemon
    const tenantCtr = [...mockDaemon.containers.values()].find(
      (c) => c.name === "hp-site-alpha-web",
    );
    expect(tenantCtr).toBeDefined();
    expect(tenantCtr?.running).toBe(true);
    expect(tenantCtr?.hostConfig.Privileged).toBe(false);
    expect(tenantCtr?.hostConfig.CapDrop).toEqual(["ALL"]);
    expect(tenantCtr?.hostConfig.SecurityOpt).toEqual(["no-new-privileges:true"]);
    expect(tenantCtr?.hostConfig.PidsLimit).toBe(192);
    expect(tenantCtr?.hostConfig.NanoCpus).toBe(500_000_000);
    expect(tenantCtr?.hostConfig.Memory).toBe(536_870_912);
    expect(tenantCtr?.hostConfig.MemorySwap).toBe(536_870_912);
    expect(tenantCtr?.hostConfig.RestartPolicy).toEqual({ Name: "unless-stopped" });
    expect(tenantCtr?.hostConfig.NetworkMode).toBe("hp_site_site_alpha_net");

    // Verify deterministic reconciliation labels
    expect(tenantCtr?.labels).toEqual({
      [MANAGED_DOCKER_LABELS.managed]: "true",
      [MANAGED_DOCKER_LABELS.organizationId]: "org_alpha",
      [MANAGED_DOCKER_LABELS.siteId]: "site_alpha",
      [MANAGED_DOCKER_LABELS.serviceInstanceId]: "svc_prod_web",
      [MANAGED_DOCKER_LABELS.revisionNumber]: "7",
      [MANAGED_DOCKER_LABELS.specHash]: "hash_alpha_rev_7",
    });

    // Verify *_FILE pattern in Env & ZERO plaintext secrets in Env
    expect(tenantCtr?.env).toContain("NODE_ENV=production");
    expect(tenantCtr?.env).toContain("PORT=3000");
    expect(tenantCtr?.env).toContain("DATABASE_PASSWORD_FILE=/run/secrets/DATABASE_PASSWORD");
    expect(tenantCtr?.env).toContain("JWT_PRIVATE_SECRET_FILE=/run/secrets/JWT_PRIVATE_SECRET");
    expect(tenantCtr?.env.join("\n")).not.toContain("ultra-secret-postgres-pw!");
    expect(tenantCtr?.env.join("\n")).not.toContain("ultra-secret-jwt-key!");

    // Verify 0700 root & service secret directories and 0444 :ro secret files for CapDrop=ALL UID readability
    const rootSecretStat = await stat(secretsRootDir);
    expect(rootSecretStat.mode & 0o777).toBe(0o700);
    const serviceSecretDir = path.join(secretsRootDir, "svc_prod_web");
    const dirStat = await stat(serviceSecretDir);
    expect(dirStat.mode & 0o777).toBe(0o700);

    const dbSecretFile = path.join(serviceSecretDir, "DATABASE_PASSWORD");
    const dbSecretStat = await stat(dbSecretFile);
    expect(dbSecretStat.mode & 0o777).toBe(0o444);
    expect(await readFile(dbSecretFile, "utf8")).toBe("ultra-secret-postgres-pw!");

    expect(tenantCtr?.hostConfig.Binds).toContain("hp_vol_svc_prod_web_uploads:/app/uploads");
    expect(tenantCtr?.hostConfig.Binds).toContain(
      `${dbSecretFile}:/run/secrets/DATABASE_PASSWORD:ro`,
    );

    // Verify hp_ingress_proxy container & zero docker.sock mount
    const proxyCtr = [...mockDaemon.containers.values()].find(
      (c) => c.name === INGRESS_PROXY_CONTAINER_NAME,
    );
    expect(proxyCtr).toBeDefined();
    expect(proxyCtr?.image).toBe("traefik:v3.7");
    expect(proxyCtr?.hostConfig.Privileged).toBe(false);
    expect(proxyCtr?.hostConfig.CapDrop).toEqual(["ALL"]);
    expect(proxyCtr?.hostConfig.CapAdd).toEqual(["NET_BIND_SERVICE"]);
    expect(proxyCtr?.hostConfig.SecurityOpt).toEqual(["no-new-privileges:true"]);
    expect(proxyCtr?.hostConfig.RestartPolicy).toEqual({ Name: "unless-stopped" });
    expect(proxyCtr?.hostConfig.Binds?.some((b) => b.includes("docker.sock"))).toBe(false);
    expect(proxyCtr?.hostConfig.Binds).toEqual([
      `${path.join(ingressRootDir, "static", "traefik.yml")}:/etc/traefik/traefik.yml:ro`,
      `${path.join(ingressRootDir, "dynamic")}:/etc/traefik/dynamic:ro`,
      `${path.join(ingressRootDir, "acme")}:/etc/traefik/acme`,
    ]);

    // Verify hp_ingress_proxy connected to hp_edge_site_alpha_net
    expect(
      mockDaemon.networkConnectCalls.some(
        (c) =>
          c.network === "hp_edge_site_alpha_net" &&
          c.container === INGRESS_PROXY_CONTAINER_NAME,
      ),
    ).toBe(true);

    // Verify static traefik.yml and atomic dynamic site_site_alpha.yml
    const staticYaml = await readFile(path.join(ingressRootDir, "static", "traefik.yml"), "utf8");
    expect(staticYaml).toContain('directory: "/etc/traefik/dynamic"');
    expect(staticYaml).toContain("watch: true");
    expect(staticYaml.toLowerCase()).not.toContain("docker.sock");

    const dynamicFiles = await readdir(path.join(ingressRootDir, "dynamic"));
    // manual-certs is the (empty, 0700) store of manual TLS certificates; no manifest exists until one is published.
    expect(dynamicFiles).toEqual(["manual-certs", "site_site_alpha.yml"]);
    const manualCertsDir = path.join(ingressRootDir, "dynamic", "manual-certs");
    expect(await readdir(manualCertsDir)).toEqual([]);
    expect((await stat(manualCertsDir)).mode & 0o777).toBe(0o700);

    const siteDynamicYaml = await readFile(
      path.join(ingressRootDir, "dynamic", "site_site_alpha.yml"),
      "utf8",
    );
    expect(siteDynamicYaml).toContain('rule: "Host(`alpha.hosting.example`)"');
    expect(siteDynamicYaml).toContain('rule: "Host(`www.alpha.hosting.example`)"');
    expect(siteDynamicYaml).toContain('url: "http://hp-site-alpha-web:3000"');

    // Verify getObservedState reports clean in_sync-ready state, then detects out-of-band drift
    const cleanState = await adapter.getObservedState("svc_prod_web");
    expect(cleanState?.observedStatus).toBe("running");
    expect(cleanState?.observedRevisionHash).toBe("hash_alpha_rev_7");
    expect(cleanState?.outOfBandModified).toBe(false);
    expect(cleanState?.restartCount).toBe(0);

    if (tenantCtr) {
      tenantCtr.hostConfig = {
        ...tenantCtr.hostConfig,
        CapAdd: ["SYS_ADMIN"],
      };
    }
    const driftedState = await adapter.getObservedState("svc_prod_web");
    expect(driftedState?.outOfBandModified).toBe(true);

    // Verify stopService overwrites and purges tmpfs secret directory
    await adapter.stopService("svc_prod_web");
    await expect(stat(serviceSecretDir)).rejects.toThrow();

    // Verify deleteService removes container and dynamic site_<siteId>.yml
    await adapter.deleteService("svc_prod_web");
    expect(await adapter.getObservedState("svc_prod_web")).toBeNull();
    expect(await readdir(path.join(ingressRootDir, "dynamic"))).toEqual(["manual-certs"]);
  });

  it("supports automatic unversioned Docker API fallback when daemon rejects /v1.45", async () => {
    const mockDaemon = await startMockDockerDaemon({ rejectVersionedPrefix: true });
    cleanupTasks.push(() => mockDaemon.close());

    const adapter = new DockerEngineSocketAdapter({
      dockerSocketPath: mockDaemon.socketPath,
      pullMissingImages: false,
    });

    expect(await adapter.pingEngine()).toBe(true);
    expect(mockDaemon.requestedPaths).toContain("/v1.45/_ping");
    expect(mockDaemon.requestedPaths).toContain("/_ping");
  });

  it("rejects unsafe mounts, privileged attributes, forbidden capabilities, and plaintext secrets with HOST_POLICY_DENIED", async () => {
    const simulator = new InMemoryDockerSimulatorAdapter();
    const server = new DockerExecutorIpcServer({
      executor: simulator,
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

    expect(() => validateCertifiedCapabilities(["SYS_ADMIN"])).toThrowError(
      expect.objectContaining({ code: "HOST_POLICY_DENIED" }),
    );
    expect(() => validateCertifiedCapabilities(["DAC_READ_SEARCH"])).toThrowError(
      expect.objectContaining({ code: "HOST_POLICY_DENIED" }),
    );
    expect(validateCertifiedCapabilities(["CHOWN", "NET_BIND_SERVICE"])).toEqual([
      "CHOWN",
      "NET_BIND_SERVICE",
    ]);

    const validBaseSpec = createApprovedServiceSpec({
      serviceInstanceId: "svc_sec_1",
      siteId: "site_sec_1",
      organizationId: "org_sec_1",
      image: "nginx:1.27-alpine",
      containerName: "hp-sec-1",
    });

    // Forged spec with forbidden /var/run/docker.sock volume mount
    const forgedMountSpec = {
      ...validBaseSpec,
      volumeMounts: [{ volumeSuffix: "sock", containerPath: "/var/run/docker.sock" }],
    } as unknown as ApprovedServiceSpec;

    await expect(simulator.deployService(forgedMountSpec)).rejects.toMatchObject({
      code: "HOST_POLICY_DENIED",
    });
    await expect(client.deployService(forgedMountSpec)).rejects.toBeInstanceOf(
      ExecutorIpcClientError,
    );
    await expect(client.deployService(forgedMountSpec)).rejects.toMatchObject({
      code: "HOST_POLICY_DENIED",
      statusCode: 403,
    });

    // Forged spec with privileged: true
    const forgedPrivilegedSpec = {
      ...validBaseSpec,
      privileged: true,
    } as unknown as ApprovedServiceSpec;

    await expect(simulator.deployService(forgedPrivilegedSpec)).rejects.toMatchObject({
      code: "HOST_POLICY_DENIED",
    });
    await expect(client.deployService(forgedPrivilegedSpec)).rejects.toMatchObject({
      code: "HOST_POLICY_DENIED",
      statusCode: 403,
    });

    // Forged spec with plaintext secret in env
    const forgedPlaintextSecretSpec = {
      ...validBaseSpec,
      env: { password: "leaked-plaintext-secret" },
    } as unknown as ApprovedServiceSpec;

    await expect(simulator.deployService(forgedPlaintextSecretSpec)).rejects.toMatchObject({
      code: "HOST_POLICY_DENIED",
    });
    await expect(client.deployService(forgedPlaintextSecretSpec)).rejects.toMatchObject({
      code: "HOST_POLICY_DENIED",
      statusCode: 403,
    });

    // Forged spec attempting to hijack hp_ingress_proxy container name
    const forgedProxyHijackSpec = {
      ...validBaseSpec,
      containerName: INGRESS_PROXY_CONTAINER_NAME,
    } as unknown as ApprovedServiceSpec;

    await expect(simulator.deployService(forgedProxyHijackSpec)).rejects.toMatchObject({
      code: "HOST_POLICY_DENIED",
    });
  });

  it("bootstraps standalone daemon from environment over UDS and flags malformed out-of-band label tampering safely", async () => {
    const tmpBaseDir = await mkdtemp(path.join(os.tmpdir(), "hp-daemon-boot-"));
    cleanupTasks.push(() => rm(tmpBaseDir, { recursive: true, force: true }));

    const socketPath = `/tmp/hp-exec-boot-${randomBytes(5).toString("hex")}.sock`;
    const daemon = await bootstrapDockerExecutorDaemon({
      HP_IPC_KEY: HMAC_SECRET,
      HP_IPC_KEY_ID: "hmac-v1",
      HP_IPC_TRANSPORT: "uds",
      HP_EXECUTOR_SOCKET_PATH: socketPath,
      HP_EXECUTOR_BACKEND: "local-simulator",
      HP_SECRETS_ROOT_DIR: path.join(tmpBaseDir, "secrets"),
      HP_INGRESS_ROOT_DIR: path.join(tmpBaseDir, "ingress"),
    });
    cleanupTasks.push(() => daemon.stop());

    const client = new SignedDockerExecutorIpcClient({
      signingKey: HMAC_SIGNING_KEY,
      transport: "uds",
      socketPath,
    });

    const health = await client.checkHealth();
    expect(health.status).toBe("online");
    expect(health.runtimeBackend).toBe("local-simulator");
  });

  it("self-heals ensureStaticConfig directory collision and recreates stale hp_ingress_proxy on bind/port mismatch", async () => {
    const tmpBaseDir = await mkdtemp(path.join(os.tmpdir(), "hp-ingress-heal-"));
    cleanupTasks.push(() => rm(tmpBaseDir, { recursive: true, force: true }));

    const ingressRootDir = path.join(tmpBaseDir, "ingress");
    // Simulate Docker daemon auto-creating traefik.yml as a directory after /tmp reset
    const collidedDir = path.join(ingressRootDir, "static", "traefik.yml");
    await mkdir(collidedDir, { recursive: true });

    const mockDaemon = await startMockDockerDaemon();
    cleanupTasks.push(() => mockDaemon.close());

    // Pre-seed a stale hp_ingress_proxy pointing to an old ingress path and port 80
    mockDaemon.containers.set("ctr_stale_proxy", {
      id: "ctr_stale_proxy",
      name: INGRESS_PROXY_CONTAINER_NAME,
      image: "traefik:v3.7",
      env: [],
      labels: { "io.hostingpanel.managed": "true", "io.hostingpanel.role": "ingress_proxy" },
      hostConfig: {
        Privileged: false,
        CapDrop: ["ALL"],
        CapAdd: ["NET_BIND_SERVICE"],
        SecurityOpt: ["no-new-privileges:true"],
        PidsLimit: 256,
        RestartPolicy: { Name: "unless-stopped" },
        NetworkMode: "hp_ingress_net",
        Binds: [
          "/tmp/old-stale-dir/static/traefik.yml:/etc/traefik/traefik.yml:ro",
          "/tmp/old-stale-dir/dynamic:/etc/traefik/dynamic:ro",
        ],
        PortBindings: { "80/tcp": [{ HostIp: "0.0.0.0", HostPort: "80" }] },
      },
      networks: { hp_ingress_net: {} },
      running: false,
      status: "exited",
      restartCount: 0,
    });

    const adapter = new DockerEngineSocketAdapter({
      dockerSocketPath: mockDaemon.socketPath,
      secretsRootDir: path.join(tmpBaseDir, "secrets"),
      ingressRootDir,
      ingressHttpPort: 18080,
      pullMissingImages: false,
    });

    const ensured = await adapter.ensureIngressProxy();
    expect(ensured.status).toBe("running");

    const healedStat = await stat(collidedDir);
    expect(healedStat.isFile()).toBe(true);

    expect(mockDaemon.containers.has("ctr_stale_proxy")).toBe(false);
    const recreated = [...mockDaemon.containers.values()].find(
      (c) => c.name === INGRESS_PROXY_CONTAINER_NAME,
    );
    expect(recreated).toBeDefined();
    expect(recreated?.running).toBe(true);
    expect(recreated?.hostConfig.Binds).toEqual([
      `${path.join(ingressRootDir, "static", "traefik.yml")}:/etc/traefik/traefik.yml:ro`,
      `${path.join(ingressRootDir, "dynamic")}:/etc/traefik/dynamic:ro`,
      `${path.join(ingressRootDir, "acme")}:/etc/traefik/acme`,
    ]);
  });
});

describe("panel ingress", () => {
  const cleanupTasks: Array<() => Promise<void>> = [];
  afterEach(async () => {
    while (cleanupTasks.length > 0) {
      await cleanupTasks.pop()?.();
    }
  });

  const panel: PanelIngressConfig = {
    hostname: "srv12.example.it",
    ipv4: "203.0.113.10",
    acmeEmail: "ops@example.it",
    acmeStaging: false,
    acmeCaServer: null,
    acmeCaCertFile: null,
    upstreamPort: 3000,
  };

  it("static yaml has websecure and acme resolver only with email", () => {
    const withEmail = buildTraefikStaticYaml(panel);
    expect(withEmail).toContain("websecure:");
    expect(withEmail).toContain('address: ":443"');
    expect(withEmail).toContain("certificatesResolvers:");
    expect(withEmail).toContain("storage: /etc/traefik/acme/acme.json");
    expect(withEmail).toContain("entryPoint: web");
    expect(withEmail).not.toContain("acme-staging-v02");

    const noEmail = buildTraefikStaticYaml({ ...panel, acmeEmail: null });
    expect(noEmail).toContain("websecure:");
    expect(noEmail).not.toContain("certificatesResolvers");

    const disabled = buildTraefikStaticYaml(null);
    expect(disabled).toContain("websecure:");
    expect(disabled).not.toContain("certificatesResolvers");

    expect(buildTraefikStaticYaml({ ...panel, acmeStaging: true })).toContain("acme-staging-v02");
    // The proxy sits on every site's edge network: its API and dashboard stay off.
    for (const yaml of [withEmail, noEmail, disabled]) {
      expect(yaml).toContain("api:\n  dashboard: false\n  insecure: false\n");
    }
  });

  it("panel route matches hostname, server IP, and path-scoped node API endpoints", () => {
    const yaml = buildPanelDynamicYaml(panel);
    expect(yaml).toContain("Host(`srv12.example.it`)");
    expect(yaml).toContain("Host(`203.0.113.10`)");
    expect(yaml).toContain("certResolver: le");
    expect(yaml).toContain("http://host.docker.internal:3000");
    expect(yaml).toContain("hp-panel-branding:");
    expect(yaml).toContain("hp-panel-nodes:");
    expect(yaml).toContain("Path(`/v1/nodes/enroll`)");
    expect(yaml).toContain("Path(`/v1/nodes/bootstrap-script`)");
    expect(yaml).toContain("PathPrefix(`/v1/internal/node-tunnel/`)");
    expect(yaml).toContain("priority: 500");
    expect(yaml).toContain("http://host.docker.internal:4000");
    expect(yaml).toContain('flushInterval: "100ms"');
    expect(yaml).toContain("scheme: https");
    expect(buildPanelDynamicYaml({ ...panel, acmeEmail: null })).not.toContain("certResolver");
    expect(buildPanelDynamicYaml({ ...panel, apiUpstreamPort: 4100 })).toContain(
      "http://host.docker.internal:4100",
    );
  });

  it("panel route rejects unsafe hostname or invalid ipv4", () => {
    expect(() => buildPanelDynamicYaml({ ...panel, hostname: "a`b" })).toThrow();
    expect(() => buildPanelDynamicYaml({ ...panel, hostname: "*.example.it" })).toThrow(
      expect.objectContaining({ code: "VALIDATION_ERROR" }),
    );
    expect(() => buildPanelDynamicYaml({ ...panel, ipv4: "999.1.1.1" })).toThrow(
      expect.objectContaining({ code: "VALIDATION_ERROR" }),
    );
  });

  it("parses panel env: empty hostname disables, invalid values disable, valid values parse", () => {
    expect(parsePanelIngressConfigFromEnv({ HP_PANEL_HOSTNAME: "" })).toBeNull();
    expect(
      parsePanelIngressConfigFromEnv({ HP_PANEL_HOSTNAME: "srv12.example.it", HP_PANEL_IPV4: "" }),
    ).toBeNull();
    expect(
      parsePanelIngressConfigFromEnv({
        HP_PANEL_HOSTNAME: "srv12.example.it",
        HP_PANEL_IPV4: "203.0.113.10",
        HP_ACME_EMAIL: "ops@example.it",
        HP_ACME_STAGING: "false",
        HP_PANEL_UPSTREAM_PORT: "3000",
      }),
    ).toEqual(panel);
  });

  it("proxy payload binds 443, acme dir rw, host-gateway", () => {
    const payload = buildIngressProxyContainerPayload({
      staticConfigHostPath: "/var/lib/hosting-panel/ingress/static/traefik.yml",
      dynamicDirHostPath: "/var/lib/hosting-panel/ingress/dynamic",
      acmeDirHostPath: "/var/lib/hosting-panel/ingress/acme",
    });
    expect(payload.HostConfig.PortBindings["443/tcp"]?.[0]?.HostPort).toBe("443");
    expect(payload.ExposedPorts["443/tcp"]).toEqual({});
    expect(payload.HostConfig.Binds).toContain(
      "/var/lib/hosting-panel/ingress/acme:/etc/traefik/acme",
    );
    expect(payload.HostConfig.ExtraHosts).toEqual(["host.docker.internal:host-gateway"]);
    expect(payload.HostConfig.Binds.some((b) => b.includes("docker.sock"))).toBe(false);
  });

  it("proxy keeps its default route on hp_ingress_net (GwPriority, O2)", () => {
    const payload = buildIngressProxyContainerPayload({
      staticConfigHostPath: "/s/traefik.yml",
      dynamicDirHostPath: "/s/dynamic",
      acmeDirHostPath: "/s/acme",
    });
    expect(payload.NetworkingConfig.EndpointsConfig.hp_ingress_net).toEqual({ GwPriority: 1 });
  });

  it("creates the proxy at API 1.48 and recreates one without the gateway priority", async () => {
    const { adapter, mockDaemon, proxy, recreateCalls } = await setupAdapter(panel);
    await adapter.ensureIngressProxy();
    expect(
      mockDaemon.requestedPaths.some((p) =>
        p.startsWith(`/v1.48/containers/create?name=${INGRESS_PROXY_CONTAINER_NAME}`),
      ),
    ).toBe(true);

    const first = proxy();
    if (first) {
      first.networks = { hp_ingress_net: { GwPriority: 0 } }; // proxy made by an older release
    }
    const mark = mockDaemon.requestedPaths.length;
    await adapter.ensureIngressProxy();
    expect(recreateCalls(mark).length).toBe(2);
    expect(proxy()?.networks).toEqual({ hp_ingress_net: { GwPriority: 1 } });
  });

  it("recreates a proxy without log rotation once, then keeps it", async () => {
    const { adapter, mockDaemon, proxy, recreateCalls } = await setupAdapter(panel);
    await adapter.ensureIngressProxy();
    const first = proxy();
    expect(first?.hostConfig.LogConfig).toEqual({
      Type: "json-file",
      Config: { "max-size": "10m", "max-file": "3" },
    });
    if (first) {
      first.hostConfig = { ...first.hostConfig, LogConfig: { Type: "json-file", Config: {} } };
    }
    let mark = mockDaemon.requestedPaths.length;
    await adapter.ensureIngressProxy();
    expect(recreateCalls(mark).length).toBe(2);
    expect(proxy()?.networks).toEqual({ hp_ingress_net: { GwPriority: 1 } });

    mark = mockDaemon.requestedPaths.length;
    await adapter.ensureIngressProxy();
    expect(recreateCalls(mark)).toEqual([]);
  });

  async function setupAdapter(panelConfig: PanelIngressConfig | null) {
    const tmpBaseDir = await mkdtemp(path.join(os.tmpdir(), "hp-panel-ingress-"));
    cleanupTasks.push(() => rm(tmpBaseDir, { recursive: true, force: true }));
    const mockDaemon = await startMockDockerDaemon();
    cleanupTasks.push(() => mockDaemon.close());
    const ingressRootDir = path.join(tmpBaseDir, "ingress");
    const adapter = new DockerEngineSocketAdapter({
      dockerSocketPath: mockDaemon.socketPath,
      secretsRootDir: path.join(tmpBaseDir, "secrets"),
      ingressRootDir,
      pullMissingImages: false,
      panel: panelConfig,
    });
    const proxy = () =>
      [...mockDaemon.containers.values()].find((c) => c.name === INGRESS_PROXY_CONTAINER_NAME);
    const recreateCalls = (from: number) =>
      mockDaemon.requestedPaths
        .slice(from)
        .filter((p) => p.includes("/containers/create") || /\/containers\/[^/]+\?force/.test(p));
    return { adapter, mockDaemon, ingressRootDir, proxy, recreateCalls };
  }

  it("ensureIngressProxy writes panel files and does not recreate an up-to-date proxy", async () => {
    const { adapter, mockDaemon, ingressRootDir, proxy, recreateCalls } =
      await setupAdapter(panel);
    await adapter.ensureIngressProxy();
    const first = proxy();
    expect(first).toBeDefined();

    expect(await readFile(path.join(ingressRootDir, "dynamic", "hp-panel.yml"), "utf8")).toContain(
      "Host(`srv12.example.it`)",
    );
    const acmeStat = await stat(path.join(ingressRootDir, "acme"));
    expect(acmeStat.mode & 0o777).toBe(0o700);
    const acmeJsonStat = await stat(path.join(ingressRootDir, "acme", "acme.json"));
    expect(acmeJsonStat.mode & 0o777).toBe(0o600);

    // Docker may report arrays in a different order: must not count as a change
    if (first) {
      first.hostConfig = {
        ...first.hostConfig,
        Binds: [...(first.hostConfig.Binds ?? [])].reverse(),
      };
    }
    const mark = mockDaemon.requestedPaths.length;
    await adapter.ensureIngressProxy();
    expect(recreateCalls(mark)).toEqual([]);
    expect(proxy()?.id).toBe(first?.id);
  });

  it("ensureIngressProxy recreates when only PortBindings differ", async () => {
    const { adapter, mockDaemon, proxy, recreateCalls } = await setupAdapter(panel);
    await adapter.ensureIngressProxy();
    const first = proxy();
    if (first) {
      first.hostConfig = {
        ...first.hostConfig,
        PortBindings: { "80/tcp": [{ HostIp: "0.0.0.0", HostPort: "80" }] },
      };
    }
    const mark = mockDaemon.requestedPaths.length;
    await adapter.ensureIngressProxy();
    expect(recreateCalls(mark).length).toBe(2);
    expect(proxy()?.id).not.toBe(first?.id);
  });

  it("ensureIngressProxy recreates when the static config changes", async () => {
    const { adapter, mockDaemon, ingressRootDir, proxy, recreateCalls } =
      await setupAdapter(null);
    await adapter.ensureIngressProxy();
    const first = proxy();

    const panelAdapter = new DockerEngineSocketAdapter({
      dockerSocketPath: mockDaemon.socketPath,
      secretsRootDir: path.join(ingressRootDir, "..", "secrets"),
      ingressRootDir,
      pullMissingImages: false,
      panel,
    });
    const mark = mockDaemon.requestedPaths.length;
    await panelAdapter.ensureIngressProxy();
    expect(recreateCalls(mark).length).toBe(2);
    expect(proxy()?.id).not.toBe(first?.id);
    expect(proxy()?.labels["io.hostingpanel.static_sha256"]).toMatch(/^[0-9a-f]{64}$/);
  });

  it("reattaches site edge networks on every ensure (idempotent)", async () => {
    const { adapter, mockDaemon, proxy } = await setupAdapter(panel);
    for (const name of ["hp_edge_site_a_net", "hp_edge_site_b_net"]) {
      mockDaemon.createdNetworks.push({
        Name: name,
        Labels: { "io.hostingpanel.network_role": "site_edge" },
      });
    }
    mockDaemon.createdNetworks.push({
      Name: "hp_site_site_a_net",
      Labels: { "io.hostingpanel.network_role": "site_internal" },
    });
    const proxyConnects = () =>
      mockDaemon.networkConnectCalls
        .filter((c) => c.container === INGRESS_PROXY_CONTAINER_NAME)
        .map((c) => c.network)
        .sort();

    await adapter.ensureIngressProxy();
    expect(proxyConnects()).toEqual(["hp_edge_site_a_net", "hp_edge_site_b_net"]);

    mockDaemon.networkConnectCalls.length = 0;
    await adapter.ensureIngressProxy(); // up to date: no recreate, still reconnect (CP-01)
    expect(proxyConnects()).toEqual(["hp_edge_site_a_net", "hp_edge_site_b_net"]);

    mockDaemon.networkConnectCalls.length = 0;

    const current = proxy();
    if (current) {
      current.hostConfig = { ...current.hostConfig, ExtraHosts: [] };
    }
    await adapter.ensureIngressProxy(); // drift: recreate + reconnect
    expect(proxyConnects()).toEqual(["hp_edge_site_a_net", "hp_edge_site_b_net"]);
  });

  it("skips a site edge network that vanished (404) and still attaches the others", async () => {
    const { adapter, mockDaemon } = await setupAdapter(panel);
    for (const name of ["hp_edge_site_a_net", "hp_edge_site_b_net", "hp_edge_site_c_net"]) {
      mockDaemon.createdNetworks.push({
        Name: name,
        Labels: { "io.hostingpanel.network_role": "site_edge" },
      });
    }
    mockDaemon.vanishedNetworks.add("hp_edge_site_b_net");
    await expect(adapter.ensureIngressProxy()).resolves.toMatchObject({ status: "running" });
    expect(
      mockDaemon.networkConnectCalls
        .filter((c) => c.container === INGRESS_PROXY_CONTAINER_NAME)
        .map((c) => c.network)
        .sort(),
    ).toEqual(["hp_edge_site_a_net", "hp_edge_site_b_net", "hp_edge_site_c_net"]);
  });

  it("serialises concurrent ensureIngressProxy calls into a single create", async () => {
    const { adapter, mockDaemon } = await setupAdapter(panel);
    await Promise.all([adapter.ensureIngressProxy(), adapter.ensureIngressProxy()]);
    expect(mockDaemon.requestedPaths.filter((p) => p.includes("/containers/create"))).toHaveLength(
      1,
    );
  });

  it("rejects an invalid HP_INGRESS_HTTPS_PORT at startup", async () => {
    await expect(
      bootstrapDockerExecutorDaemon({
        HP_IPC_KEY: HMAC_SECRET,
        HP_IPC_TRANSPORT: "loopback-test",
        HP_INGRESS_HTTPS_PORT: "abc",
      }),
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
  });

  it("removes the panel dynamic file when the panel is disabled", async () => {
    const { adapter, ingressRootDir } = await setupAdapter(null);
    const panelFile = path.join(ingressRootDir, "dynamic", "hp-panel.yml");
    await mkdir(path.dirname(panelFile), { recursive: true });
    await writeFile(panelFile, "stale");
    await adapter.ensureIngressProxy();
    await expect(stat(panelFile)).rejects.toThrow();
  });
});

describe("service logs", () => {
  const cleanupTasks: Array<() => Promise<void>> = [];
  afterEach(async () => {
    while (cleanupTasks.length > 0) {
      await cleanupTasks.pop()?.();
    }
  });

  async function setup(options?: Parameters<typeof startMockDockerDaemon>[0]) {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "hp-logs-"));
    cleanupTasks.push(() => rm(tmp, { recursive: true, force: true }));
    const mockDaemon = await startMockDockerDaemon(options);
    cleanupTasks.push(() => mockDaemon.close());
    const adapter = new DockerEngineSocketAdapter({
      dockerSocketPath: mockDaemon.socketPath,
      secretsRootDir: path.join(tmp, "secrets"),
      ingressRootDir: path.join(tmp, "ingress"),
    });
    return { adapter, mockDaemon };
  }

  const spec = () =>
    createApprovedServiceSpec({
      serviceInstanceId: "svc_logs",
      siteId: "site_logs",
      organizationId: "org_logs",
      image: "ghcr.io/example/webapp:1.0.0",
      containerName: "hp-site-logs",
      env: {},
      resourceLimits: { cpuMilli: 500, memoryBytes: "536870912" },
      pidsLimit: 128,
      revisionNumber: 1,
      specHash: "hash_logs",
      domains: [],
      exposeHttp: false,
      internalPort: 3000,
      volumeMounts: [],
      resolvedSecrets: {},
    });

  it("getServiceLogs clamps tail and returns demuxed lines", async () => {
    const frame = Buffer.alloc(8);
    const text = Buffer.from("2026-01-02T03:04:05.123456789Z hello\n");
    frame[0] = 1;
    frame.writeUInt32BE(text.length, 4);
    const { adapter, mockDaemon } = await setup({
      pullBody: "",
      logsBody: Buffer.concat([frame, text]),
    });
    await adapter.deployService(spec());
    const lines = await adapter.getServiceLogs("svc_logs", 9999);
    expect(lines).toEqual([
      { at: "2026-01-02T03:04:05.123456789Z", stream: "stdout", text: "hello" },
    ]);
    expect(mockDaemon.requestedPaths.some((p) => p.includes("/logs?") && p.includes("tail=500"))).toBe(
      true,
    );
    await expect(adapter.getServiceLogs("svc_missing", 5)).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
  });

  it("a pull that streams an error is reported as a failure", async () => {
    const { adapter, mockDaemon } = await setup({
      pullBody: '{"status":"Pulling"}\n{"error":"manifest unknown"}\n',
    });
    await expect(adapter.deployService(spec())).rejects.toMatchObject({
      code: "DOCKER_ENGINE_UNAVAILABLE",
      message: "Could not download the site software",
    });
    expect(mockDaemon.requestedPaths.some((p) => p.includes("/containers/create"))).toBe(false);
  });
});

describe("purge site", () => {
  const cleanupTasks: Array<() => Promise<void>> = [];
  afterEach(async () => {
    while (cleanupTasks.length > 0) {
      await cleanupTasks.pop()?.();
    }
  });

  async function setup() {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "hp-purge-"));
    cleanupTasks.push(() => rm(tmp, { recursive: true, force: true }));
    const mockDaemon = await startMockDockerDaemon();
    cleanupTasks.push(() => mockDaemon.close());
    const ingressRootDir = path.join(tmp, "ingress");
    const adapter = new DockerEngineSocketAdapter({
      dockerSocketPath: mockDaemon.socketPath,
      secretsRootDir: path.join(tmp, "secrets"),
      ingressRootDir,
      // purgeSite reads restore notes: never the host's real backup folder.
      backupWorkDir: path.join(tmp, "backups"),
    });
    const dynamic = path.join(ingressRootDir, "dynamic");
    await mkdir(dynamic, { recursive: true });
    for (const id of ["A", "B"]) {
      await writeFile(path.join(dynamic, `site_${id}.yml`), "x");
      mockDaemon.volumeLabels.set(`hp_vol_${id}`, { "io.hostingpanel.site_id": id });
      for (const net of [`hp_site_${id}_net`, `hp_edge_${id}_net`]) {
        await fetchNetwork(mockDaemon.socketPath, net);
      }
    }
    return { adapter, mockDaemon, dynamic };
  }

  function fetchNetwork(socketPath: string, Name: string): Promise<void> {
    return new Promise((resolve, reject) => {
      const req = http.request(
        { socketPath, path: "/networks/create", method: "POST" },
        (res) => {
          res.resume();
          res.on("end", resolve);
        },
      );
      req.on("error", reject);
      req.end(JSON.stringify({ Name }));
    });
  }

  it("purgeSite removes only volumes and networks labelled with that site", async () => {
    const { adapter, mockDaemon, dynamic } = await setup();
    await adapter.purgeSite("A");
    expect(mockDaemon.deletedVolumes).toEqual(["hp_vol_A"]);
    expect([...mockDaemon.deletedNetworks].sort()).toEqual(["hp_edge_A_net", "hp_site_A_net"]);
    await expect(stat(path.join(dynamic, "site_A.yml"))).rejects.toThrow();
    await expect(stat(path.join(dynamic, "site_B.yml"))).resolves.toBeTruthy();
  });

  it("purgeSite refuses while a site container exists", async () => {
    const { adapter, mockDaemon } = await setup();
    mockDaemon.containers.set("c1", {
      id: "c1",
      name: "hp-site-a",
      image: "x",
      env: [],
      labels: { "io.hostingpanel.site_id": "A" },
      running: true,
      status: "running",
      restartCount: 0,
      hostConfig: {},
      networks: {},
    });
    await expect(adapter.purgeSite("A")).rejects.toMatchObject({ code: "RESOURCE_LOCKED" });
    expect(mockDaemon.deletedVolumes).toEqual([]);
  });

  it("purgeSite removes leftover job containers and is idempotent", async () => {
    const { adapter, mockDaemon } = await setup();
    mockDaemon.containers.set("j1", {
      id: "j1",
      name: "job",
      image: "x",
      env: [],
      labels: { "io.hostingpanel.site_id": "A", "io.hostingpanel.role": "site_job" },
      running: false,
      status: "exited",
      restartCount: 0,
      hostConfig: {},
      networks: {},
    });
    await adapter.purgeSite("A");
    await adapter.purgeSite("A");
    expect(mockDaemon.containers.size).toBe(0);
    expect(mockDaemon.deletedVolumes).toEqual(["hp_vol_A"]);
  });

  it("stopAndRemoveContainer treats HTTP 409 followed by 404 inspect as already removed", async () => {
    const { adapter, mockDaemon } = await setup();
    mockDaemon.containers.set("f1", {
      id: "f1",
      name: "hp_files_svc_a",
      image: "x",
      env: [],
      labels: { "io.hostingpanel.site_id": "A", "io.hostingpanel.role": "site_files" },
      running: true,
      status: "running",
      restartCount: 0,
      hostConfig: {},
      networks: {},
    });
    mockDaemon.deleteConflicts.remaining = 1;
    mockDaemon.deleteConflicts.removeFromMap = true;

    await expect(adapter.purgeSite("A")).resolves.toBeUndefined();
    expect(mockDaemon.containers.size).toBe(0);
    expect(mockDaemon.deletedVolumes).toEqual(["hp_vol_A"]);
    expect(mockDaemon.requestedPaths).toContain("/v1.45/containers/f1/json");
  });

  // Skips the poll pause; the container leaves the mock after `goneAfter` looks (never when null).
  function removalInProgress(mockDaemon: MockDockerDaemon, id: string, goneAfter: number | null) {
    const realSetTimeout = globalThis.setTimeout;
    const pauses: number[] = [];
    vi.spyOn(globalThis, "setTimeout").mockImplementation(((fn: () => void, ms?: number) => {
      if (ms === REMOVAL_IN_PROGRESS_POLL_MS) {
        pauses.push(ms);
        return realSetTimeout(fn, 0);
      }
      return realSetTimeout(fn, ms);
    }) as typeof setTimeout);
    cleanupTasks.push(async () => {
      vi.restoreAllMocks();
    });
    let looks = 0;
    const push = mockDaemon.requestedPaths.push.bind(mockDaemon.requestedPaths);
    mockDaemon.requestedPaths.push = (...paths: string[]) => {
      for (const p of paths) {
        if (p === `/v1.45/containers/${id}/json` && ++looks > (goneAfter ?? Infinity)) {
          mockDaemon.containers.delete(id);
        }
      }
      return push(...paths);
    };
    return { pauses, looks: () => looks };
  }

  it("stopAndRemoveContainer waits after HTTP 409 until the concurrent removal is done", async () => {
    const { adapter, mockDaemon } = await setup();
    mockDaemon.containers.set("f3", {
      id: "f3",
      name: "hp_files_svc_a",
      image: "x",
      env: [],
      labels: { "io.hostingpanel.site_id": "A", "io.hostingpanel.role": "site_files" },
      running: true,
      status: "running",
      restartCount: 0,
      hostConfig: {},
      networks: {},
    });
    mockDaemon.deleteConflicts.remaining = 1;
    mockDaemon.deleteConflicts.removeFromMap = false;
    const probe = removalInProgress(mockDaemon, "f3", 2);

    await expect(adapter.purgeSite("A")).resolves.toBeUndefined();
    expect(probe.looks()).toBe(3);
    expect(probe.pauses).toHaveLength(2);
    expect(mockDaemon.containers.size).toBe(0);
    expect(mockDaemon.deletedVolumes).toEqual(["hp_vol_A"]);
  });

  it("stopAndRemoveContainer still fails when HTTP 409 is followed by 200 inspect", async () => {
    const { adapter, mockDaemon } = await setup();
    const probe = removalInProgress(mockDaemon, "f2", null);
    mockDaemon.containers.set("f2", {
      id: "f2",
      name: "hp_files_svc_a",
      image: "x",
      env: [],
      labels: { "io.hostingpanel.site_id": "A", "io.hostingpanel.role": "site_files" },
      running: true,
      status: "running",
      restartCount: 0,
      hostConfig: {},
      networks: {},
    });
    mockDaemon.deleteConflicts.remaining = 1;
    mockDaemon.deleteConflicts.removeFromMap = false;

    await expect(adapter.purgeSite("A")).rejects.toMatchObject({
      code: "DOCKER_ENGINE_UNAVAILABLE",
    });
    expect(probe.pauses).toHaveLength(REMOVAL_IN_PROGRESS_WAIT_MS / REMOVAL_IN_PROGRESS_POLL_MS);
    expect(probe.looks()).toBe(REMOVAL_IN_PROGRESS_WAIT_MS / REMOVAL_IN_PROGRESS_POLL_MS + 1);
    expect(mockDaemon.deletedVolumes).toEqual([]);
  });

  it("purgeSite blocks on unsettled restore notes before touching site resources and clears ended notes and staging volumes once settled", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "hp-purge-restore-"));
    cleanupTasks.push(() => rm(tmp, { recursive: true, force: true }));
    const mockDaemon = await startMockDockerDaemon();
    cleanupTasks.push(() => mockDaemon.close());
    const ingressRootDir = path.join(tmp, "ingress");
    const backupWorkDir = path.join(tmp, "backups");
    const restoresDir = path.join(backupWorkDir, "restores");
    const adapter = new DockerEngineSocketAdapter({
      dockerSocketPath: mockDaemon.socketPath,
      secretsRootDir: path.join(tmp, "secrets"),
      ingressRootDir,
      backupWorkDir,
      // A key file that does not exist, whatever the host holds: the drop of a leftover's schemas fails, as the test expects.
      sharedDbRootKeyFile: path.join(tmp, "no-shared-db-root.key"),
    });
    const dynamic = path.join(ingressRootDir, "dynamic");
    await mkdir(dynamic, { recursive: true });
    for (const id of ["A", "B"]) {
      await writeFile(path.join(dynamic, `site_${id}.yml`), "x");
      mockDaemon.volumeLabels.set(`hp_vol_${id}`, { "io.hostingpanel.site_id": id });
      for (const net of [`hp_site_${id}_net`, `hp_edge_${id}_net`]) {
        await fetchNetwork(mockDaemon.socketPath, net);
      }
    }

    const jobAPending = `op_${"1".repeat(32)}`;
    const jobAUndo = `op_${"2".repeat(32)}`;
    const jobBUndo = `op_${"3".repeat(32)}`;
    await writeRestoreNote(restoresDir, {
      v: 1,
      jobId: jobAPending,
      siteId: "A",
      serviceInstanceId: "svc_A",
      stage: "switched",
    });
    await writeRestoreNote(restoresDir, {
      v: 1,
      jobId: jobAUndo,
      siteId: "A",
      serviceInstanceId: "svc_A",
      stage: "ended",
      state: "failed",
      failure: "undo_incomplete",
      endedAt: "2026-11-15T01:00:00.000Z",
    });
    await writeRestoreNote(restoresDir, {
      v: 1,
      jobId: jobBUndo,
      siteId: "B",
      serviceInstanceId: "svc_B",
      stage: "ended",
      state: "failed",
      failure: "undo_incomplete",
      endedAt: "2026-11-15T01:00:00.000Z",
    });
    mockDaemon.volumeLabels.set(`hp_bk_${jobAUndo}`, { "io.hostingpanel.role": "backup_staging" });
    mockDaemon.volumeLabels.set(`hp_bk_${jobBUndo}`, { "io.hostingpanel.role": "backup_staging" });

    await expect(adapter.purgeSite("A")).rejects.toMatchObject({
      code: "RESOURCE_LOCKED",
    });
    expect(mockDaemon.deletedVolumes).toEqual([]);
    expect(await readdir(dynamic)).toContain("site_A.yml");

    await writeRestoreNote(restoresDir, {
      v: 1,
      jobId: jobAPending,
      siteId: "A",
      serviceInstanceId: "svc_A",
      stage: "ended",
      state: "succeeded",
      failure: null,
      endedAt: "2026-11-15T02:00:00.000Z",
    });

    await expect(adapter.purgeSite("A")).resolves.toBeUndefined();
    expect(mockDaemon.deletedVolumes).toContain(`hp_bk_${jobAUndo}`);
    expect(mockDaemon.deletedVolumes).toContain("hp_vol_A");
    expect(mockDaemon.deletedVolumes).not.toContain(`hp_bk_${jobBUndo}`);
    expect(mockDaemon.deletedVolumes).not.toContain("hp_vol_B");
    expect(await readRestoreNote(restoresDir, jobAPending)).toBeNull();
    // An undo_incomplete leftover keeps the site's schemas in the shared database: its note goes only once they are dropped
    // (#261, #264). The shared database's root key file does not exist here, so the drop fails and the note stays, marked for the next start.
    // restore-runner.test.ts covers a drop that succeeds.
    expect(await readRestoreNote(restoresDir, jobAUndo)).toMatchObject({ jobId: jobAUndo, siteDeleted: true });
    expect(await readRestoreNote(restoresDir, jobBUndo)).not.toBeNull();
    expect((await readRestoreNote(restoresDir, jobBUndo))?.siteDeleted).toBeUndefined();
    expect(await readdir(dynamic)).toEqual(["site_B.yml"]);
  });
});

describe("site IPC", () => {
  const cleanupTasks: Array<() => Promise<void>> = [];
  afterEach(async () => {
    vi.restoreAllMocks();
    while (cleanupTasks.length > 0) {
      await cleanupTasks.pop()?.();
    }
  });

  async function setup() {
    const simulator = new InMemoryDockerSimulatorAdapter();
    const server = new DockerExecutorIpcServer({
      executor: simulator,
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
    return { simulator, client };
  }

  // db.provision only accepts a 64-char hex password, so the canary must be one.
  const CANARY = "ca7a".repeat(16);
  const provisionJob = {
    jobId: "job_site_ipc_1",
    kind: "db.provision" as const,
    siteId: "site_1",
    organizationId: "org_1",
    params: { dbName: "wp_site_1", dbUser: "wp_site_1" },
    resolvedSecrets: { HP_DB_PASSWORD: CANARY },
  };

  it("round-trips a job and never logs the secret", async () => {
    const { client } = await setup();
    const captured: string[] = [];
    const grab = (chunk: unknown): boolean => {
      captured.push(String(chunk));
      return true;
    };
    vi.spyOn(process.stdout, "write").mockImplementation(grab);
    vi.spyOn(process.stderr, "write").mockImplementation(grab);

    const result = await client.runSiteJob(provisionJob);
    expect(result).toMatchObject({ jobId: "job_site_ipc_1", exitCode: 0 });
    expect(captured.join("")).not.toContain(CANARY);
    expect(JSON.stringify(result)).not.toContain(CANARY);
  });

  it("rejects an unknown job kind with VALIDATION_ERROR", async () => {
    const { client } = await setup();
    await expect(
      client.runSiteJob({ ...provisionJob, kind: "rm.rf" as never }),
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
  });

  it("serves purge and logs", async () => {
    const { client, simulator } = await setup();
    simulator.setServiceLogs("svc_1", [{ at: null, stream: "stdout", text: "hi" }]);
    expect(await client.getServiceLogs("svc_1", 10)).toEqual([
      { at: null, stream: "stdout", text: "hi" },
    ]);
    await expect(client.purgeSite("site_1")).resolves.toBeUndefined();
  });

  it("client uses 300 s for deploy and 510 s for job requests", async () => {
    const { client } = await setup();
    const timeouts: Array<number | undefined> = [];
    vi.spyOn(http, "request").mockImplementation(((opts: http.RequestOptions) => {
      timeouts.push(opts.timeout);
      throw new Error("stop");
    }) as never);
    const spec = createApprovedServiceSpec({
      serviceInstanceId: "svc_t",
      siteId: "site_t",
      organizationId: "org_t",
      image: "nginx:1.27-alpine",
      containerName: "hp-t",
    });
    await client.deployService(spec).catch(() => undefined);
    await client.runSiteJob(provisionJob).catch(() => undefined);
    await client.purgeSite("site_t").catch(() => undefined);
    await client.getServiceLogs("svc_t", 5).catch(() => undefined);
    expect(timeouts).toEqual([300_000, 510_000, 120_000, 35_000]);
  });
});

describe("site routes and certificates", () => {
  const cleanupTasks: Array<() => Promise<void>> = [];
  afterEach(async () => {
    while (cleanupTasks.length > 0) {
      await cleanupTasks.pop()?.();
    }
  });

  const PANEL: PanelIngressConfig = {
    hostname: "srv12.example.it",
    ipv4: "203.0.113.10",
    acmeEmail: "ops@example.it",
    acmeStaging: false,
    acmeCaServer: null,
    acmeCaCertFile: null,
    upstreamPort: 3000,
  };
  const hostsOf = (...names: string[]): SiteHostRoute[] =>
    names.map((hostname) => ({ hostname, tls: true, httpsRedirect: true, redirectTo: null }));
  const failureLine = JSON.stringify({
    level: "error",
    domains: ["hotel.it"],
    error: "urn:ietf:params:acme:error:rateLimited :: too many",
    time: "2026-11-09T10:00:00Z",
    message: "Unable to obtain ACME certificate for domains",
  });

  async function setup(logsBody?: Buffer) {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "hp-routes-"));
    cleanupTasks.push(() => rm(tmp, { recursive: true, force: true }));
    const mockDaemon = await startMockDockerDaemon({
      pullBody: "",
      ...(logsBody ? { logsBody } : {}),
    });
    cleanupTasks.push(() => mockDaemon.close());
    const ingressRootDir = path.join(tmp, "ingress");
    const adapter = new DockerEngineSocketAdapter({
      dockerSocketPath: mockDaemon.socketPath,
      secretsRootDir: path.join(tmp, "secrets"),
      ingressRootDir,
      panel: PANEL,
    });
    return { adapter, mockDaemon, ingressRootDir };
  }

  const input = (hostRoutes?: SiteHostRoute[]) => ({
    serviceInstanceId: "svc_r",
    siteId: "site_r",
    organizationId: "org_r",
    image: "ghcr.io/example/webapp:1.0.0",
    containerName: "hp-site-r",
    env: {},
    resourceLimits: { cpuMilli: 500, memoryBytes: "536870912" },
    pidsLimit: 128,
    revisionNumber: 1,
    specHash: "hash_r",
    exposeHttp: false,
    internalPort: 3000,
    volumeMounts: [],
    resolvedSecrets: {},
    ...(hostRoutes ? { hostRoutes } : {}),
  });
  const routeReq = (hosts: SiteHostRoute[]) => ({
    siteId: "site_r",
    serviceInstanceId: "svc_r",
    containerName: "hp-site-r",
    internalPort: 3000,
    hosts,
  });
  const routeFile = (root: string) => path.join(root, "dynamic", "site_site_r.yml");

  it("applySiteRoutes writes the plan without touching the container", async () => {
    const { adapter, mockDaemon, ingressRootDir } = await setup();
    await adapter.deployService(createApprovedServiceSpec(input()));
    const before = mockDaemon.requestedPaths.length;
    await adapter.applySiteRoutes(routeReq(hostsOf("hotel.it")));
    const after = mockDaemon.requestedPaths.slice(before);
    const serviceId = [...mockDaemon.containers.values()].find((c) => c.name === "hp-site-r")!.id;
    expect(after.some((p) => p.includes(serviceId) && !p.endsWith("/json"))).toBe(false);
    expect(after.some((p) => p.includes("name=hp-site-r"))).toBe(false);
    const hash = createHash("sha256").update("hotel.it").digest("hex").slice(0, 8);
    const yaml = await readFile(routeFile(ingressRootDir), "utf8");
    expect(yaml).toContain(`router_svc_r_${hash}:`);
    expect(yaml).toContain(`router_svc_r_${hash}_tls:`);
  });

  it("applySiteRoutes refuses a service of another site", async () => {
    const { adapter, ingressRootDir } = await setup();
    await adapter.deployService(createApprovedServiceSpec(input()));
    await expect(
      adapter.applySiteRoutes({ ...routeReq(hostsOf("hotel.it")), siteId: "site_other" }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(
      adapter.applySiteRoutes({ ...routeReq(hostsOf("hotel.it")), containerName: "hp-other" }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(stat(routeFile(ingressRootDir))).rejects.toThrow();
  });

  it("applySiteRoutes refuses the panel hostname", async () => {
    const { adapter, ingressRootDir } = await setup();
    await adapter.deployService(createApprovedServiceSpec(input()));
    await expect(
      adapter.applySiteRoutes(routeReq(hostsOf(PANEL.hostname))),
    ).rejects.toMatchObject({ code: "HOST_POLICY_DENIED" });
    await expect(stat(routeFile(ingressRootDir))).rejects.toThrow();
  });

  it("refuses redirects to itself, to an unknown host or through another redirect", async () => {
    const { adapter, ingressRootDir } = await setup();
    await adapter.deployService(createApprovedServiceSpec(input()));
    const plain = hostsOf("hotel.it", "www.hotel.it");
    const withRedirect = (a: string | null, b: string | null) => [
      { ...plain[0]!, redirectTo: a },
      { ...plain[1]!, redirectTo: b },
    ];
    for (const hosts of [
      withRedirect("https://hotel.it", null), // itself
      withRedirect("https://other.it", null), // not in the set
      withRedirect("https://www.hotel.it", "https://hotel.it"), // loop and chain
    ]) {
      await expect(adapter.applySiteRoutes(routeReq(hosts))).rejects.toMatchObject({
        code: "HOST_POLICY_DENIED",
      });
    }
    await expect(stat(routeFile(ingressRootDir))).rejects.toThrow();
    await expect(
      adapter.applySiteRoutes(routeReq(withRedirect(null, "https://hotel.it"))),
    ).resolves.toBeUndefined();
  });

  it("a deploy with a bad hostRoute is refused before any container is created", async () => {
    const { adapter, mockDaemon, ingressRootDir } = await setup();
    for (const bad of [
      hostsOf(PANEL.hostname),
      hostsOf("Hotel.IT"),
      [{ ...hostsOf("hotel.it")[0]!, redirectTo: "https://hotel.it" }],
    ]) {
      await expect(
        adapter.deployService(createApprovedServiceSpec(input(bad))),
      ).rejects.toMatchObject({ code: "HOST_POLICY_DENIED" });
    }
    expect(mockDaemon.requestedPaths.some((p) => p.includes("/containers/create"))).toBe(false);
    await expect(stat(routeFile(ingressRootDir))).rejects.toThrow();
  });

  it("certificate status without panel ingress is disabled, trusted and a missing acme.json is unreadable", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "hp-nopanel-"));
    cleanupTasks.push(() => rm(tmp, { recursive: true, force: true }));
    const mockDaemon = await startMockDockerDaemon();
    cleanupTasks.push(() => mockDaemon.close());
    const adapter = new DockerEngineSocketAdapter({
      dockerSocketPath: mockDaemon.socketPath,
      ingressRootDir: path.join(tmp, "ingress"),
    });
    expect(await adapter.getCertificateStatus({ failuresSince: "2026-11-09T00:00:00Z" })).toEqual({
      acmeEnabled: false,
      trusted: true,
      readable: false,
      certificates: [],
      dnsChallenge: false,
      failures: [],
    });
  });

  it("a missing custom CA file is a coded error, not a raw ENOENT", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "hp-ca-"));
    cleanupTasks.push(() => rm(tmp, { recursive: true, force: true }));
    const mockDaemon = await startMockDockerDaemon();
    cleanupTasks.push(() => mockDaemon.close());
    const adapter = new DockerEngineSocketAdapter({
      dockerSocketPath: mockDaemon.socketPath,
      ingressRootDir: path.join(tmp, "ingress"),
      panel: {
        ...PANEL,
        acmeCaServer: "https://ca.test/dir",
        acmeCaCertFile: path.join(tmp, "missing.pem"),
      },
    });
    await expect(adapter.ensureIngressProxy()).rejects.toMatchObject({
      code: "VALIDATION_ERROR",
      message: expect.stringContaining("HP_ACME_CA_CERT_FILE"),
    });
  });

  it("deploy with hostRoutes writes the same plan as applySiteRoutes", async () => {
    const hosts = hostsOf("hotel.it", "www.hotel.it");
    const a = await setup();
    await a.adapter.deployService(createApprovedServiceSpec(input(hosts)));
    const b = await setup();
    await b.adapter.deployService(createApprovedServiceSpec(input()));
    await b.adapter.applySiteRoutes(routeReq(hosts));
    expect(await readFile(routeFile(a.ingressRootDir))).toEqual(
      await readFile(routeFile(b.ingressRootDir)),
    );
  });

  it("applySiteRoutes with no hosts removes the route file", async () => {
    const { adapter, ingressRootDir } = await setup();
    await adapter.deployService(createApprovedServiceSpec(input()));
    await adapter.applySiteRoutes(routeReq(hostsOf("hotel.it")));
    await adapter.applySiteRoutes(routeReq([]));
    await expect(stat(routeFile(ingressRootDir))).rejects.toThrow();
  });

  async function certClient(adapter: DockerEngineSocketAdapter, timeoutMs?: number) {
    const server = new DockerExecutorIpcServer({
      executor: adapter,
      keyring: { "hmac-v1": HMAC_VERIFICATION_KEY },
      transport: "loopback-test",
    });
    cleanupTasks.push(() => server.stop());
    const bound = await server.start();
    return new SignedDockerExecutorIpcClient({
      signingKey: HMAC_SIGNING_KEY,
      transport: "loopback-test",
      port: bound.port,
      timeoutMs,
    });
  }

  it("accepts only canonical panel hosts over signed IPC and withdraws stale customer routes", async () => {
    const { adapter, ingressRootDir } = await setup();
    const client = await certClient(adapter);
    const file = path.join(ingressRootDir, "dynamic", "hp-panel-branding.yml");
    const target = PANEL.ipv4;
    await expect(client.syncBrandingRoutes({ target, hostnames: ["https://bad.test"] })).rejects.toThrow();
    expect(await client.syncBrandingRoutes({ target, hostnames: [PANEL.hostname, "customer.test"] })).toEqual([]);
    expect(await readFile(file, "utf8")).toContain("customer.test");
    expect(await readFile(file, "utf8")).not.toContain(PANEL.hostname);
    expect(await client.syncBrandingRoutes({ target: "192.0.2.22", hostnames: ["customer.test"] })).toEqual([]);
    await expect(stat(file)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("selects the served serial across le and le-dns, including a shorter-lived wildcard", async () => {
    const { adapter, ingressRootDir } = await setup();
    const hostname = "portal.brand.test";
    const http = issueCert({ dns: [hostname] });
    const dns = issueCert({ dns: ["*.brand.test"], notAfter: new Date(Date.now() + 86_400_000) });
    const resolver = (main: string, pem: string) => ({
      Certificates: [{ domain: { main }, certificate: Buffer.from(pem).toString("base64") }],
    });
    await mkdir(path.join(ingressRootDir, "acme"), { recursive: true });
    await writeFile(path.join(ingressRootDir, "acme/acme.json"), JSON.stringify({
      le: resolver(hostname, http.pem), "le-dns": resolver("*.brand.test", dns.pem),
    }));
    const probe = vi.spyOn(probes, "probeTrustedSerial");
    try {
      const client = await certClient(adapter);
      const sync = () => client.syncBrandingRoutes({ target: PANEL.ipv4, hostnames: [hostname] });
      for (const leaf of [dns.x509, http.x509]) {
        probe.mockResolvedValue(leaf.serialNumber);
        expect(await sync()).toEqual([{ hostname, expiresAt: leaf.validToDate.toISOString() }]);
      }
      probe.mockResolvedValue("NOT-IN-STORE");
      expect(await sync()).toEqual([]);
      expect(await readFile(path.join(ingressRootDir, "dynamic/hp-panel-branding.yml"), "utf8")).toContain("noop@internal");
    } finally {
      probe.mockRestore();
    }
  });

  it("withdraws after a timed-out TLS probe finishes even if the caller has disconnected", async () => {
    const { adapter, ingressRootDir } = await setup();
    await mkdir(path.join(ingressRootDir, "acme"), { recursive: true });
    await copyFile(path.join(import.meta.dirname, "fixtures/acme.json"), path.join(ingressRootDir, "acme/acme.json"));
    const target = PANEL.ipv4;
    const client = await certClient(adapter, 250);
    let release!: () => void;
    const pending = new Promise<null>((resolve) => { release = () => resolve(null); });
    const probe = vi.spyOn(probes, "probeTrustedSerial").mockReturnValue(pending);
    const write = vi.spyOn(TraefikIngressFileManager.prototype, "writeBrandingRoutes");
    try {
      await expect(client.syncBrandingRoutes({ target, hostnames: ["hotel.it"] })).rejects.toMatchObject({ code: "OPERATION_AMBIGUOUS" });
      await vi.waitFor(() => expect(probe).toHaveBeenCalled());
      const withdrawal = adapter.syncBrandingRoutes({ target, hostnames: [] });
      release();
      await withdrawal;
      expect(write.mock.calls.map(([hosts]) => hosts)).toEqual([["hotel.it"], []]);
      await expect(stat(path.join(ingressRootDir, "dynamic/hp-panel-branding.yml"))).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      release();
      probe.mockRestore();
      write.mockRestore();
    }
  });

  it("certificate IPC returns hostnames and expiry but never a private key", async () => {
    const { adapter, ingressRootDir } = await setup();
    await mkdir(path.join(ingressRootDir, "acme"), { recursive: true });
    const store = path.join(ingressRootDir, "acme", "acme.json");
    await copyFile(path.join(import.meta.dirname, "fixtures", "acme.json"), store);
    const key = (
      JSON.parse(await readFile(store, "utf8")) as { le: { Certificates: { key: string }[] } }
    ).le.Certificates[0]!.key;
    const client = await certClient(adapter);
    const report = await client.getCertificateStatus({ failuresSince: "2026-11-09T00:00:00Z" });
    expect(report).toMatchObject({
      acmeEnabled: true,
      trusted: true,
      readable: true,
      failures: [],
      // One entry per SAN of the stored certificate.
      certificates: [
        { hostname: "hotel.it", notAfter: "2036-11-06T04:46:29.000Z" },
        { hostname: "www.hotel.it", notAfter: "2036-11-06T04:46:29.000Z" },
      ],
    });
    const body = JSON.stringify(report);
    expect(body).not.toContain('"key"');
    expect(body).not.toContain(key);
  });

  it("certificate IPC reports ACME failures from the proxy log", async () => {
    const text = Buffer.from(`${failureLine}\n`);
    const frame = Buffer.alloc(8);
    frame[0] = 1;
    frame.writeUInt32BE(text.length, 4);
    const { adapter, mockDaemon } = await setup(Buffer.concat([frame, text]));
    const client = await certClient(adapter);
    const report = await client.getCertificateStatus({ failuresSince: "2026-11-09T09:00:00Z" });
    expect(report.failures).toMatchObject([
      { hostname: "hotel.it", kind: "obtain", problem: "rate_limited" },
    ]);
    expect(
      mockDaemon.requestedPaths.some(
        (p) => p.includes("hp_ingress_proxy/logs?") && p.includes(`since=${String(Date.parse("2026-11-09T09:00:00Z") / 1000)}`),
      ),
    ).toBe(true);
  });

  it("the simulator records route plans and certificates", async () => {
    const sim = new InMemoryDockerSimulatorAdapter();
    await sim.deployService(createApprovedServiceSpec(input(hostsOf("hotel.it"))));
    await sim.applySiteRoutes(routeReq(hostsOf("hotel.it", "www.hotel.it")));
    expect(sim.routeHistory).toHaveLength(2);
    expect(sim.appliedRoutes.get("site_r")?.hosts).toHaveLength(2);
    await expect(
      sim.applySiteRoutes({ ...routeReq([]), siteId: "site_x" }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    sim.issueCertificate("hotel.it", "2030-01-01T00:00:00.000Z");
    sim.failCertificate("www.hotel.it", "port_80_blocked", "2026-11-09T10:00:00.000Z");
    const report = await sim.getCertificateStatus({ failuresSince: "2026-11-09T00:00:00Z" });
    expect(report.certificates.map((c) => c.hostname)).toEqual(["hotel.it"]);
    expect(report.failures).toMatchObject([{ hostname: "www.hotel.it", problem: "port_80_blocked" }]);
    sim.setCertificateStoreReadable(false);
    expect(await sim.getCertificateStatus({ failuresSince: "2026-11-09T00:00:00Z" })).toMatchObject({
      readable: false,
      certificates: [],
    });
  });
});

describe("site mail wiring", () => {
  const cleanupTasks: Array<() => Promise<void>> = [];
  afterEach(async () => {
    while (cleanupTasks.length > 0) {
      await cleanupTasks.pop()?.();
    }
  });

  const MAIL_DIR = "/srv/test-site-mail";
  const specInput = (siteMail?: boolean) => ({
    serviceInstanceId: "svc_mail",
    siteId: "site_mail",
    organizationId: "org_mail",
    image: "wordpress:6-php8.3-apache",
    containerName: "hp-site-mail",
    env: {},
    resourceLimits: { cpuMilli: 500, memoryBytes: "536870912" },
    pidsLimit: 128,
    revisionNumber: 1,
    specHash: "hash_mail",
    exposeHttp: false,
    internalPort: 80,
    volumeMounts: [{ volumeSuffix: "html", containerPath: "/var/www/html" }],
    ...(siteMail !== undefined ? { siteMail } : {}),
  });

  async function setup() {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "hp-mail-wire-"));
    cleanupTasks.push(() => rm(tmp, { recursive: true, force: true }));
    const mockDaemon = await startMockDockerDaemon();
    cleanupTasks.push(() => mockDaemon.close());
    const siteMailDir = path.join(tmp, "site-mail");
    const adapter = new DockerEngineSocketAdapter({
      dockerSocketPath: mockDaemon.socketPath,
      secretsRootDir: path.join(tmp, "secrets"),
      ingressRootDir: path.join(tmp, "ingress"),
      siteMailDir,
      pullMissingImages: false,
      // purgeSite reads restore notes: never the host's real backup folder.
      backupWorkDir: path.join(tmp, "backups"),
    });
    return { adapter, mockDaemon, siteMailDir, tmp };
  }

  const createdBinds = (d: Awaited<ReturnType<typeof setup>>["mockDaemon"]) =>
    [...d.containers.values()].find((c) => c.name === "hp-site-mail")?.hostConfig.Binds ?? [];

  it("deploy with siteMail adds exactly the three read-only binds", async () => {
    const { adapter, mockDaemon, siteMailDir } = await setup();
    await adapter.deployService(createApprovedServiceSpec(specInput(true)));
    const binds = createdBinds(mockDaemon);
    expect(binds).toHaveLength(4);
    expect(binds.slice(1)).toEqual(siteMailBinds(siteMailDir));
    expect((await stat(path.join(siteMailDir, "hp-mail.php"))).mode & 0o777).toBe(0o644);

    const plain = await setup();
    await plain.adapter.deployService(createApprovedServiceSpec(specInput()));
    expect(createdBinds(plain.mockDaemon)).toHaveLength(1);
    await expect(stat(plain.siteMailDir)).rejects.toThrow();
  });

  it("deploy over signed IPC keeps siteMail and adds the binds", async () => {
    const { adapter, mockDaemon, siteMailDir, tmp } = await setup();
    const socketPath = `/tmp/hp-exec-test-${randomBytes(5).toString("hex")}.sock`;
    const server = new DockerExecutorIpcServer({
      executor: adapter,
      keyring: { "hmac-v1": HMAC_VERIFICATION_KEY },
      transport: "uds",
      socketPath,
    });
    cleanupTasks.push(() => server.stop());
    await server.start();
    const client = new SignedDockerExecutorIpcClient({
      signingKey: HMAC_SIGNING_KEY,
      transport: "uds",
      socketPath,
    });
    await client.deployService(createApprovedServiceSpec(specInput(true)));
    expect(createdBinds(mockDaemon).slice(1)).toEqual(siteMailBinds(siteMailDir));
    expect(tmp).toBeTruthy();
  });

  it("mail binds are not drift, a fourth host bind is", () => {
    const base = {
      Config: {
        Labels: {
          [MANAGED_DOCKER_LABELS.managed]: "true",
          [MANAGED_DOCKER_LABELS.serviceInstanceId]: "svc_mail",
          [MANAGED_DOCKER_LABELS.organizationId]: "org_mail",
          [MANAGED_DOCKER_LABELS.siteId]: "site_mail",
        },
        Env: [],
      },
    };
    const inspectWith = (binds: readonly string[]): DockerContainerInspectPayload => ({
      Id: "ctr_mail",
      ...base,
      HostConfig: {
        Privileged: false,
        CapDrop: ["ALL"],
        SecurityOpt: ["no-new-privileges:true"],
        PidsLimit: 128,
        RestartPolicy: { Name: "unless-stopped" },
        NetworkMode: "hp_site_site_mail_net",
        Binds: binds,
      },
    });
    const drift = (binds: readonly string[], dir?: string) =>
      detectOutOfBandContainerModification(
        inspectWith(binds),
        "svc_mail",
        "/run/hosting-panel/secrets",
        undefined,
        dir,
      );
    expect(drift(siteMailBinds(MAIL_DIR), MAIL_DIR)).toBe(false);
    expect(drift(siteMailBinds("/var/lib/hosting-panel/site-mail"))).toBe(false);
    expect(drift([...siteMailBinds(MAIL_DIR), "/etc/passwd:/x:ro"], MAIL_DIR)).toBe(true);
    expect(drift(siteMailBinds("/elsewhere"), MAIL_DIR)).toBe(true);
  });

  it("a foreign siteMailBinds entry is refused", () => {
    const spec = createApprovedServiceSpec(specInput(true));
    expect(() =>
      buildHardenedContainerCreatePayload(spec, { siteMailBinds: ["/etc/passwd:/x:ro"] }),
    ).toThrow(expect.objectContaining({ code: "HOST_POLICY_DENIED" }));
    expect(() =>
      buildHardenedContainerCreatePayload(spec, { siteMailBinds: siteMailBinds(MAIL_DIR) }),
    ).not.toThrow();
  });

  it("deployService connects the mail relay to the site network with alias hp-mail", async () => {
    const { adapter, mockDaemon } = await setup();
    await adapter.deployService(createApprovedServiceSpec(specInput(true)));
    expect(mockDaemon.networkConnectCalls).toContainEqual({
      network: "hp_site_site_mail_net",
      container: "hp_mail_relay",
      aliases: ["hp-mail"],
    });
  });

  it("a missing relay (404) does not fail the deploy", async () => {
    const { adapter, mockDaemon } = await setup();
    mockDaemon.missingContainers.add("hp_mail_relay");
    const res = await adapter.deployService(createApprovedServiceSpec(specInput(true)));
    expect(res.status).toBe("succeeded");
  });

  it("purgeSite disconnects the mail relay", async () => {
    const { adapter, mockDaemon } = await setup();
    await adapter.purgeSite("site_mail");
    expect(mockDaemon.networkDisconnectCalls).toContainEqual({
      network: "hp_site_site_mail_net",
      container: "hp_mail_relay",
    });
  });
});

describe("mail relay IPC", () => {
  const cleanupTasks: Array<() => Promise<void>> = [];
  afterEach(async () => {
    vi.restoreAllMocks();
    while (cleanupTasks.length > 0) {
      await cleanupTasks.pop()?.();
    }
  });

  const config = {
    host: "smtp.provider.example",
    port: 587 as const,
    username: "user@provider.example",
    password: "Pa:ss#w0rd inner",
    senderDomain: "mail.hostingco.it",
  };

  async function serve(executor: ConstructorParameters<typeof DockerExecutorIpcServer>[0]["executor"]) {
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
    const raw = async (pathname: string, body: unknown) => {
      const text = JSON.stringify(body);
      const headers = signIpcRequest({
        method: "POST",
        pathWithQuery: pathname,
        body: text,
        key: HMAC_SIGNING_KEY,
        nonce: randomBytes(8).toString("hex"),
      });
      const res = await fetch(`http://127.0.0.1:${String(bound.port)}${pathname}`, {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: text,
      });
      return { status: res.status, text: await res.text() };
    };
    return { client, raw };
  }

  it("mail relay apply goes through the signed IPC and reaches the adapter", async () => {
    const simulator = new InMemoryDockerSimulatorAdapter();
    const { client } = await serve(simulator);
    await client.applyMailRelay(config);
    expect(simulator.mailRelay).toEqual({ ...config });
    await client.applyMailRelay(null);
    expect(simulator.mailRelay).toBeNull();
    expect(simulator.mailRelayApplies).toEqual([{ ...config }, null]);
  });

  it("apply IPC rejects a password with a newline before the adapter runs", async () => {
    const simulator = new InMemoryDockerSimulatorAdapter();
    const { raw } = await serve(simulator);
    const res = await raw("/v1/mail-relay/apply", { config: { ...config, password: "canary\nline" } });
    expect(res.status).toBe(400);
    expect(JSON.parse(res.text).error.code).toBe("VALIDATION_ERROR");
    expect(res.text).not.toContain("canary");
    expect(simulator.mailRelayApplies).toEqual([]);
  });

  it("status rejects a bad since with a 400", async () => {
    const { raw } = await serve(new InMemoryDockerSimulatorAdapter());
    const res = await raw("/v1/mail-relay/status", { since: "not-a-date" });
    expect(res.status).toBe(400);
  });

  it("a failed apply never leaks the password in the IPC error or on the console", async () => {
    const canary = "canary-ipc-pw";
    const tmp = await mkdtemp(path.join(os.tmpdir(), "hp-mail-ipc-"));
    cleanupTasks.push(() => rm(tmp, { recursive: true, force: true }));
    const daemon = await startMockDockerDaemon();
    cleanupTasks.push(() => daemon.close());
    daemon.failCreates.remaining = 5;
    const secretDir = path.join(tmp, "mail-relay");
    await mkdir(secretDir);
    const adapter = new DockerEngineSocketAdapter({
      dockerSocketPath: daemon.socketPath,
      secretsRootDir: path.join(tmp, "secrets"),
      ingressRootDir: path.join(tmp, "ingress"),
      pullMissingImages: false,
      mailRelaySecretDir: secretDir,
      mailRelayFlushWaitMs: 50,
    });
    const { client, raw } = await serve(adapter);
    const captured: string[] = [];
    const grab = (...args: unknown[]): boolean => {
      captured.push(args.map(String).join(" "));
      return true;
    };
    vi.spyOn(console, "log").mockImplementation(grab);
    vi.spyOn(console, "error").mockImplementation(grab);
    vi.spyOn(console, "warn").mockImplementation(grab);
    vi.spyOn(process.stdout, "write").mockImplementation(grab);

    const body = { config: { ...config, password: canary } };
    const err = await client.applyMailRelay(body.config).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect(String((err as Error).message) + JSON.stringify(err)).not.toContain(canary);
    const res = await raw("/v1/mail-relay/apply", body);
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(res.text).not.toContain(canary);
    expect(captured.join("\n")).not.toContain(canary);
  });

  it("status and test round-trip their wire schemas", async () => {
    const simulator = new InMemoryDockerSimulatorAdapter();
    const { client } = await serve(simulator);
    expect(await client.getMailRelayStatus({ since: "2026-11-09T00:00:00Z" })).toEqual({
      present: false,
      running: false,
      sentCount: 0,
      failures: [],
    });
    await client.applyMailRelay(config);
    await client.sendTestMail({ to: "guest@example.it", from: "noreply@mail.hostingco.it" });
    expect(await client.getMailRelayStatus({ since: "2026-11-09T00:00:00Z" })).toMatchObject({
      present: true,
      running: true,
      sentCount: 1,
    });
    simulator.nextTestMailResult = { outcome: "deferred", problem: "auth_failed", detail: "535" };
    expect(await client.sendTestMail({ to: "guest@example.it", from: "noreply@mail.hostingco.it" })).toEqual({
      outcome: "deferred",
      problem: "auth_failed",
      detail: "535",
    });
  });

  it("panel mail round-trips unchanged into the simulator and the server refuses an http link", async () => {
    const simulator = new InMemoryDockerSimulatorAdapter();
    const { client, raw } = await serve(simulator);
    const req = {
      kind: "password_reset" as const,
      to: "customer@example.test",
      from: "noreply@mail.example.test",
      locale: "it" as const,
      link: "https://panel.example.test/reset-password#sentinel-token",
    };
    expect(await client.sendPanelMail(req)).toEqual({ outcome: "failed" });
    await client.applyMailRelay(config);
    expect(await client.sendPanelMail(req)).toEqual({ outcome: "queued" });
    const change = { ...req, kind: "email_confirmation" as const, link: "https://panel.example.test/confirm-email#token" };
    expect(await client.sendPanelMail(change)).toEqual({ outcome: "queued" });
    expect(simulator.emailChangeMails).toEqual([change]);
    const notice = {
      ...req, kind: "account_notice" as const, notice: "review" as const, link: "https://panel.example.test/admin/users?tab=requests",
    };
    expect(await client.sendPanelMail(notice)).toEqual({ outcome: "queued" });
    expect(simulator.accountNotices).toEqual([notice]);
    expect(simulator.panelMails).toEqual([req, req]);
    const res = await raw("/v1/mail-relay/panel", { ...req, link: "http://panel.example.test/reset-password#x" });
    expect(res.status).toBe(400);
    expect(simulator.panelMails).toHaveLength(2);
  });

  it("a notification mail round-trips into the simulator apart from the resets, and free text is refused", async () => {
    const simulator = new InMemoryDockerSimulatorAdapter();
    const { client, raw } = await serve(simulator);
    await client.applyMailRelay(config);
    const req = {
      kind: "notification" as const,
      to: "owner@example.test",
      from: "noreply@mail.example.test",
      locale: "en" as const,
      audience: "customer" as const,
      events: [
        {
          id: "0".repeat(24),
          kind: "site_container_down" as const,
          state: "opened" as const,
          severity: "critical" as const,
          site: "Shop",
          host: null,
          name: null,
          component: null,
          disks: null,
          percent: null,
          date: null,
          operation: null,
        },
      ],
      omitted: 0,
      test: false,
      link: "https://panel.example.test/",
    };
    expect(await client.sendPanelMail(req)).toEqual({ outcome: "queued" });
    expect(simulator.notificationMails).toEqual([req]);
    expect(simulator.panelMails).toEqual([]);
    for (const bad of [{ ...req, text: "Hello" }, { ...req, events: [] }, { ...req, events: [{ ...req.events[0], site: "Shop\nBcc: x@example.test" }] }]) {
      expect((await raw("/v1/mail-relay/panel", bad)).status).toBe(400);
    }
    expect(simulator.notificationMails).toHaveLength(1);
  });

  it("sends the original branding shape for legacy mail and preserves new templates for address changes", async () => {
    const { client } = await serve(new InMemoryDockerSimulatorAdapter());
    await client.applyMailRelay(config);
    const { name, accent, email, links, footerText } = cloneDefaultAdminBranding();
    email.templates.emailChanged.subject.en = "Address changed";
    const req = {
      to: "user@example.test",
      from: "noreply@example.test",
      locale: "en" as const,
      branding: { name, accent, email, links, footerText },
    };
    const writes = vi.spyOn(http.ClientRequest.prototype, "write");
    await client.sendTestMail({ ...req, kind: "notification" });
    await client.sendPanelMail({ ...req, kind: "password_reset", link: "https://panel.example.test/reset-password#token" });
    await client.sendPanelMail({ ...req, kind: "email_changed", link: "https://panel.example.test/login" });
    const templates = writes.mock.calls.map(([body]) => JSON.parse(String(body)).branding.email.templates);
    const { passwordReset, notification } = email.templates;
    expect(templates).toEqual([{ passwordReset, notification }, { passwordReset, notification }, email.templates]);
  });

  it("client uses 300 s for mail apply and 35 s for status and test", async () => {
    const { client } = await serve(new InMemoryDockerSimulatorAdapter());
    const timeouts: Array<number | undefined> = [];
    vi.spyOn(http, "request").mockImplementation(((opts: http.RequestOptions) => {
      timeouts.push(opts.timeout);
      throw new Error("stop");
    }) as never);
    await client.applyMailRelay(null).catch(() => undefined);
    await client.getMailRelayStatus({ since: "2026-11-09T00:00:00Z" }).catch(() => undefined);
    await client.sendTestMail({ to: "a@b.it", from: "c@d.it" }).catch(() => undefined);
    expect(timeouts).toEqual([300_000, 35_000, 35_000]);
  });

  it("simulator keeps siteMail on deployed specs", async () => {
    const simulator = new InMemoryDockerSimulatorAdapter();
    await simulator.deployService(
      createApprovedServiceSpec({
        serviceInstanceId: "svc_m",
        siteId: "site_m",
        organizationId: "org_m",
        image: "nginx:1.27-alpine",
        containerName: "hp-m",
        siteMail: true,
      }),
    );
    expect(simulator.deployedSpecs[0]?.siteMail).toBe(true);
  });
});

describe("backups shared base and IPC", () => {
  const cleanupTasks: Array<() => Promise<void>> = [];
  afterEach(async () => {
    vi.restoreAllMocks();
    while (cleanupTasks.length > 0) {
      await cleanupTasks.pop()?.();
    }
  });

  const validJobId = `op_${"a".repeat(32)}`;
  const validForgetJobId = `${validJobId}-forget`;
  const validSnapshotId = "b".repeat(64);
  const validTarget = {
    endpoint: "https://s3.example.com:9000",
    region: "us-east-1",
    bucket: "panel-backups",
    prefix: "prod",
    accessKeyId: "AKIAEXAMPLE123",
    secretAccessKey: "sentinel-s3-secret-value-999",
  };

  async function serve(executor: ConstructorParameters<typeof DockerExecutorIpcServer>[0]["executor"]) {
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
    const raw = async (pathname: string, body: unknown) => {
      const text = JSON.stringify(body);
      const headers = signIpcRequest({
        method: "POST",
        pathWithQuery: pathname,
        body: text,
        key: HMAC_SIGNING_KEY,
        nonce: randomBytes(8).toString("hex"),
      });
      const res = await fetch(`http://127.0.0.1:${String(bound.port)}${pathname}`, {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: text,
      });
      return { status: res.status, text: await res.text() };
    };
    return { client, raw, port: bound.port };
  }

  it("POST /v1/backups never logs or echoes sentinel secrets when validation fails", async () => {
    const simulator = new InMemoryDockerSimulatorAdapter();
    const { raw } = await serve(simulator);
    const sentinel = "sentinel-s3-secret-do-not-leak";

    const captured: string[] = [];
    const grab = (...args: unknown[]): boolean => {
      captured.push(args.map(String).join(" "));
      return true;
    };
    vi.spyOn(console, "log").mockImplementation(grab);
    vi.spyOn(console, "error").mockImplementation(grab);
    vi.spyOn(console, "warn").mockImplementation(grab);
    vi.spyOn(process.stdout, "write").mockImplementation(grab);
    vi.spyOn(process.stderr, "write").mockImplementation(grab);

    const invalidCases = [
      {
        action: "test",
        target: { ...validTarget, endpoint: "http://127.0.0.1:9000", secretAccessKey: sentinel },
      },
      {
        action: "test",
        target: { ...validTarget, region: "US-EAST-1", secretAccessKey: sentinel },
      },
      {
        action: "start",
        siteId: "site_1",
        serviceInstanceId: "svc_1",
        jobId: "bad job",
        target: { ...validTarget, secretAccessKey: sentinel },
        extraUnknownField: sentinel,
      },
    ];

    for (const body of invalidCases) {
      const res = await raw("/v1/backups", body);
      expect(res.status).toBe(400);
      expect(JSON.parse(res.text).error.code).toBe("VALIDATION_ERROR");
      expect(res.text).not.toContain(sentinel);
    }
    expect(captured.join("\n")).not.toContain(sentinel);
  });

  it("SignedDockerExecutorIpcClient uses 40s for test, 30s for other actions, parses results, and never replays dropped POST", async () => {
    expect(BACKUPS_TEST_TIMEOUT_MS).toBe(40_000);
    expect(BACKUPS_TIMEOUT_MS).toBe(30_000);

    const simulator = new InMemoryDockerSimulatorAdapter();
    vi.spyOn(simulator, "backups").mockImplementation(async (req) => {
      if (req.action === "test") {
        return { outcome: "ok", problem: null } as never;
      }
      if (req.action === "start") {
        return { jobId: req.jobId, state: "running", failure: null, snapshot: null } as never;
      }
      if (req.action === "status") {
        return { jobId: req.jobId, state: "succeeded", failure: null, snapshot: null } as never;
      }
      if (req.action === "siteState") {
        return { filesVolume: false, container: false } as never;
      }
      if (req.action === "siteIdle") {
        return { busy: null } as never;
      }
      if (req.action === "recoveryKit") throw new Error("Unexpected recovery kit");
      if (req.action === "localInit") {
        return { outcome: "ok", problem: null } as never;
      }
      if (req.action === "archiveUpload") throw new Error("Unexpected age challenge");
      if (req.action === "ageChallenge") throw new Error("Unexpected age challenge");
      return { jobId: req.jobId, state: "running", failure: null, snapshot: null } as never;
    });

    const { client } = await serve(simulator);
    await expect(client.backups({ action: "test", target: validTarget })).resolves.toEqual({
      outcome: "ok",
      problem: null,
    });
    await expect(
      client.backups({
        action: "start",
        siteId: "site_1",
        serviceInstanceId: "svc_1",
        jobId: validJobId,
        target: validTarget,
      }),
    ).resolves.toEqual({ jobId: validJobId, state: "running", failure: null, snapshot: null });
    await expect(client.backups({ action: "status", jobId: validJobId })).resolves.toEqual({
      jobId: validJobId,
      state: "succeeded",
      failure: null,
      snapshot: null,
    });
    await expect(
      client.backups({
        action: "forget",
        siteId: "site_1",
        jobId: validForgetJobId,
        snapshotIds: [validSnapshotId],
        target: validTarget,
      }),
    ).resolves.toEqual({ jobId: validForgetJobId, state: "running", failure: null, snapshot: null });

    // Verify per-action socket timeouts.
    const timeouts: Array<number | undefined> = [];
    vi.spyOn(http, "request").mockImplementation(((opts: http.RequestOptions) => {
      timeouts.push(opts.timeout);
      throw new Error("stop");
    }) as never);
    await client.backups({ action: "test", target: validTarget }).catch(() => undefined);
    await client
      .backups({
        action: "start",
        siteId: "site_1",
        serviceInstanceId: "svc_1",
        jobId: validJobId,
        target: validTarget,
      })
      .catch(() => undefined);
    await client.backups({ action: "status", jobId: validJobId }).catch(() => undefined);
    await client
      .backups({
        action: "forget",
        siteId: "site_1",
        jobId: validForgetJobId,
        snapshotIds: [validSnapshotId],
        target: validTarget,
      })
      .catch(() => undefined);
    expect(timeouts).toEqual([40_000, 30_000, 30_000, 30_000]);

    vi.restoreAllMocks();

    // Verify POST /v1/backups is never replayed when the server drops the connection mid-flight.
    let hits = 0;
    const dropServer = http.createServer((_req, res) => {
      hits += 1;
      res.socket?.destroy();
    });
    await new Promise<void>((resolve) => dropServer.listen(0, "127.0.0.1", () => resolve()));
    cleanupTasks.push(() => new Promise<void>((resolve) => dropServer.close(() => resolve())));
    const addr = dropServer.address();
    if (!addr || typeof addr === "string") {
      throw new Error("Expected TCP address");
    }
    const dropClient = new SignedDockerExecutorIpcClient({
      signingKey: HMAC_SIGNING_KEY,
      transport: "loopback-test",
      port: addr.port,
    });
    const dropErr = await dropClient
      .backups({
        action: "start",
        siteId: "site_1",
        serviceInstanceId: "svc_1",
        jobId: validJobId,
        target: validTarget,
      })
      .catch((e: unknown) => e);
    expect(dropErr).toBeInstanceOf(ExecutorIpcClientError);
    expect((dropErr as ExecutorIpcClientError).code).toBe("OPERATION_AMBIGUOUS");
    expect(hits).toBe(1);
  });

  // Issue #250: the web tier answers a site delete after 8 s. A site-idle check that waits the shared 30 s budget
  // outlives it: the browser sees a gateway error while the API still waits on the executor.
  it("SignedDockerExecutorIpcClient bounds the site-idle check below the 8 s the web tier waits, and no other action", async () => {
    const WEB_TIER_WAIT_MS = 8_000;
    const { client } = await serve(new InMemoryDockerSimulatorAdapter());
    const timeouts: Array<number | undefined> = [];
    vi.spyOn(http, "request").mockImplementation(((opts: http.RequestOptions) => {
      timeouts.push(opts.timeout);
      throw new Error("stop");
    }) as never);
    await client.backups({ action: "siteIdle", siteId: "site_1" }).catch(() => undefined);
    await client.backups({ action: "status", jobId: validJobId }).catch(() => undefined);

    expect(timeouts).toHaveLength(2);
    expect(timeouts[0]).toBeLessThan(WEB_TIER_WAIT_MS);
    expect(timeouts[0]).toBe(BACKUPS_SITE_IDLE_TIMEOUT_MS);
    expect(timeouts[1]).toBe(BACKUPS_TIMEOUT_MS);
    expect(BACKUPS_SITE_IDLE_TIMEOUT_MS).toBe(5_000);
  });

  it("wires default backup key file, simulator adapter state, unknown status, and RESTIC_IMAGE prewarm", async () => {
    expect(DEFAULT_BACKUP_KEY_FILE).toBe("/etc/hosting-panel/backup.key");

    const simAdapter = new InMemoryDockerSimulatorAdapter();
    expect(simAdapter.backupState).toBeInstanceOf(SimulatedBackups);
    await expect(
      simAdapter.backups({ action: "status", jobId: validJobId }),
    ).resolves.toEqual({
      jobId: validJobId,
      state: "unknown",
      failure: null,
      snapshot: null,
    });
    simAdapter.setEngineReachable(false);
    await expect(
      simAdapter.backups({ action: "status", jobId: validJobId }),
    ).rejects.toMatchObject({ code: "DOCKER_ENGINE_UNAVAILABLE" });

    const tmp = await mkdtemp(path.join(os.tmpdir(), "hp-backup-adapter-"));
    cleanupTasks.push(() => rm(tmp, { recursive: true, force: true }));
    const daemon = await startMockDockerDaemon({ pullBody: '{"status":"Pulling"}\n' });
    cleanupTasks.push(() => daemon.close());
    const adapter = new DockerEngineSocketAdapter({
      dockerSocketPath: daemon.socketPath,
      secretsRootDir: path.join(tmp, "secrets"),
      ingressRootDir: path.join(tmp, "ingress"),
      // status and cleanupOrphanJobs read restore notes: never the host's real backup folder.
      backupWorkDir: path.join(tmp, "backups"),
    });
    await expect(
      adapter.backups({ action: "status", jobId: validJobId }),
    ).resolves.toEqual({
      jobId: validJobId,
      state: "unknown",
      failure: null,
      snapshot: null,
    });
    await adapter.cleanupOrphanJobs();
    await adapter.prewarmSiteImages();
    expect(
      daemon.requestedPaths.some(
        (p) => p.includes("/images/create") && p.includes(encodeURIComponent(RESTIC_IMAGE)),
      ),
    ).toBe(true);
  });

  it("wires backupWorkDir, settleRestores, and emptyArchives through DockerEngineSocketAdapter", async () => {
    expect(DEFAULT_BACKUP_WORK_DIR).toBe("/var/lib/hosting-panel/backups");

    const tmp = await mkdtemp(path.join(os.tmpdir(), "hp-adapter-m3b-"));
    cleanupTasks.push(() => rm(tmp, { recursive: true, force: true }));
    const daemon = await startMockDockerDaemon();
    cleanupTasks.push(() => daemon.close());
    const backupWorkDir = path.join(tmp, "custom-backups");
    const restoresDir = path.join(backupWorkDir, "restores");
    const archivesDir = path.join(backupWorkDir, "archives");
    const jobPrepare = `op_${"4".repeat(32)}`;

    await writeRestoreNote(restoresDir, {
      v: 1,
      jobId: jobPrepare,
      siteId: "site_a",
      serviceInstanceId: "svc_a",
      stage: "prepare",
    });
    daemon.volumeLabels.set(`hp_bk_${jobPrepare}`, { "io.hostingpanel.role": "backup_staging" });
    await mkdir(archivesDir, { recursive: true });
    await writeFile(path.join(archivesDir, `op_${"5".repeat(32)}.zip`), "PK");

    const adapter = new DockerEngineSocketAdapter({
      dockerSocketPath: daemon.socketPath,
      secretsRootDir: path.join(tmp, "secrets"),
      ingressRootDir: path.join(tmp, "ingress"),
      backupWorkDir,
      sharedDbDataDir: path.join(tmp, "mariadb"),
    });

    await adapter.settleRestores();
    expect(daemon.deletedVolumes).toContain(`hp_bk_${jobPrepare}`);
    expect(await readRestoreNote(restoresDir, jobPrepare)).toMatchObject({
      stage: "ended",
      state: "failed",
      failure: "interrupted",
    });
    await expect(adapter.backups({ action: "status", jobId: jobPrepare })).resolves.toEqual({
      jobId: jobPrepare,
      state: "failed",
      failure: "interrupted",
      snapshot: null,
    });

    await adapter.emptyArchives();
    expect(await readdir(archivesDir)).toEqual([]);
    await expect(
      adapter.backups({ action: "readArchive", jobId: jobPrepare, offset: 0, length: 16 }),
    ).rejects.toMatchObject({ code: "NOT_FOUND", message: "archive_gone" });
  });

  it("hands the panel-fetch stop signal on to the runner", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "hp-adapter-fetch-"));
    cleanupTasks.push(() => rm(tmp, { recursive: true, force: true }));
    const spy = vi
      .spyOn(BackupRunner.prototype, "fetchPanelCopy")
      .mockResolvedValue({ ok: false, problem: "other" });
    cleanupTasks.push(async () => spy.mockRestore());
    const adapter = new DockerEngineSocketAdapter({
      dockerSocketPath: path.join(tmp, "docker.sock"),
      secretsRootDir: path.join(tmp, "secrets"),
      ingressRootDir: path.join(tmp, "ingress"),
    });
    const target = { endpoint: "https://s3.example.test" } as unknown as Parameters<typeof adapter.fetchPanelCopy>[0];
    const signal = new AbortController().signal;
    await adapter.fetchPanelCopy(target, path.join(tmp, "dump"), signal);
    expect(spy).toHaveBeenCalledWith(target, path.join(tmp, "dump"), signal);
  });

  it("bootstrapDockerExecutorDaemon reads HP_BACKUP_WORK_DIR and runs cleanupOrphanJobs -> settleRestores -> emptyArchives before listening, surviving settle failures", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "hp-boot-r82-"));
    cleanupTasks.push(() => rm(tmp, { recursive: true, force: true }));
    const daemon = await startMockDockerDaemon();
    cleanupTasks.push(() => daemon.close());

    vi.spyOn(DockerEngineSocketAdapter.prototype, "ensureSharedDatabase").mockResolvedValue({
      component: "shared_database",
      status: "running",
    });
    vi.spyOn(DockerEngineSocketAdapter.prototype, "ensureSftpFromState").mockResolvedValue(null);
    vi.spyOn(DockerEngineSocketAdapter.prototype, "ensurePhpMyAdmin").mockResolvedValue(undefined);
    vi.spyOn(DockerEngineSocketAdapter.prototype, "prewarmSiteImages").mockResolvedValue();

    const backupWorkDir = path.join(tmp, "backups");
    const restoresDir = path.join(backupWorkDir, "restores");
    const archivesDir = path.join(backupWorkDir, "archives");
    const orphanJob = `op_${"6".repeat(32)}`;
    const prepareJob = `op_${"7".repeat(32)}`;

    await writeRestoreNote(restoresDir, {
      v: 1,
      jobId: prepareJob,
      siteId: "site_r82",
      serviceInstanceId: "svc_r82",
      stage: "prepare",
    });
    daemon.volumeLabels.set(`hp_bk_${orphanJob}`, { "io.hostingpanel.role": "backup_staging" });
    daemon.volumeLabels.set(`hp_bk_${prepareJob}`, { "io.hostingpanel.role": "backup_staging" });
    await mkdir(archivesDir, { recursive: true });
    await writeFile(path.join(archivesDir, `op_${"8".repeat(32)}.zip`), "PK");

    const order: string[] = [];
    let orphanExistsAtStart = true;
    let prepareVolExistsAtStart = true;
    let prepareNoteAtStart: unknown = null;
    let archivesAtStart: string[] = ["not-checked"];

    const origCleanup = DockerEngineSocketAdapter.prototype.cleanupOrphanJobs;
    vi.spyOn(DockerEngineSocketAdapter.prototype, "cleanupOrphanJobs").mockImplementation(
      async function (this: DockerEngineSocketAdapter) {
        order.push("cleanupOrphanJobs");
        return origCleanup.call(this);
      },
    );
    const origSettle = DockerEngineSocketAdapter.prototype.settleRestores;
    vi.spyOn(DockerEngineSocketAdapter.prototype, "settleRestores").mockImplementation(
      async function (this: DockerEngineSocketAdapter) {
        order.push("settleRestores");
        return origSettle.call(this);
      },
    );
    const origEmptyArchives = DockerEngineSocketAdapter.prototype.emptyArchives;
    vi.spyOn(DockerEngineSocketAdapter.prototype, "emptyArchives").mockImplementation(
      async function (this: DockerEngineSocketAdapter) {
        order.push("emptyArchives");
        return origEmptyArchives.call(this);
      },
    );
    const origRerender = DockerEngineSocketAdapter.prototype.rerenderAppStackRoutes;
    vi.spyOn(DockerEngineSocketAdapter.prototype, "rerenderAppStackRoutes").mockImplementation(
      async function (this: DockerEngineSocketAdapter) {
        order.push("rerenderAppStackRoutes");
        return origRerender.call(this);
      },
    );
    const origStart = DockerExecutorIpcServer.prototype.start;
    vi.spyOn(DockerExecutorIpcServer.prototype, "start").mockImplementation(
      async function (this: DockerExecutorIpcServer) {
        order.push("server.start");
        orphanExistsAtStart = daemon.volumeLabels.has(`hp_bk_${orphanJob}`);
        prepareVolExistsAtStart = daemon.volumeLabels.has(`hp_bk_${prepareJob}`);
        prepareNoteAtStart = await readRestoreNote(restoresDir, prepareJob);
        archivesAtStart = await readdir(archivesDir);
        return origStart.call(this);
      },
    );

    const baseEnv = {
      HP_IPC_KEY: HMAC_SECRET,
      HP_IPC_KEY_ID: "hmac-v1",
      HP_IPC_TRANSPORT: "loopback-test",
      HP_EXECUTOR_BACKEND: "linux-systemd",
      HP_DOCKER_SOCKET_PATH: daemon.socketPath,
      HP_SECRETS_ROOT_DIR: path.join(tmp, "secrets"),
      HP_INGRESS_ROOT_DIR: path.join(tmp, "ingress"),
      HP_SITE_MAIL_DIR: path.join(tmp, "mail"),
      HP_SITE_FILES_DIR: path.join(tmp, "site-files"),
      HP_SFTP_STATE_DIR: path.join(tmp, "sftp"),
      HP_PHPMYADMIN_CONFIG_DIR: path.join(tmp, "pma"),
      HP_BACKUP_KEY_FILE: path.join(tmp, "backup.key"),
      HP_BACKUP_WORK_DIR: backupWorkDir,
    };

    const booted = await bootstrapDockerExecutorDaemon(baseEnv);
    cleanupTasks.push(() => booted.stop());

    // The address files take the rules added since they were written (ADR-0037 R13) before any request is served.
    expect(order).toEqual(["cleanupOrphanJobs", "settleRestores", "emptyArchives", "rerenderAppStackRoutes", "server.start"]);
    expect(orphanExistsAtStart).toBe(false);
    expect(prepareVolExistsAtStart).toBe(false);
    expect(prepareNoteAtStart).toMatchObject({
      stage: "ended",
      state: "failed",
      failure: "interrupted",
    });
    expect(archivesAtStart).toEqual([]);

    // Startup still succeeds if settleRestores throws: logs event and still empties archives.
    await writeFile(path.join(archivesDir, `op_${"9".repeat(32)}.zip`), "PK");
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(DockerEngineSocketAdapter.prototype, "settleRestores").mockRejectedValueOnce(
      new Error("boom"),
    );

    const booted2 = await bootstrapDockerExecutorDaemon(baseEnv);
    cleanupTasks.push(() => booted2.stop());
    expect(await readdir(archivesDir)).toEqual([]);
    expect(
      errSpy.mock.calls.some((call) => String(call[0]).includes('"event":"restore_settle_failed"')),
    ).toBe(true);

    // A re-render that fails is logged and does not keep the executor from starting.
    vi.spyOn(DockerEngineSocketAdapter.prototype, "rerenderAppStackRoutes").mockRejectedValueOnce(
      Object.assign(new Error("boom"), { code: "INTERNAL_ERROR" }),
    );
    const booted3 = await bootstrapDockerExecutorDaemon(baseEnv);
    cleanupTasks.push(() => booted3.stop());
    expect(
      errSpy.mock.calls.some((call) => String(call[0]).includes('"event":"app_routes_rerender_failed"')),
    ).toBe(true);
  });
});

describe("a Docker Engine request with a total time limit (issue #97)", () => {
  const cleanupTasks: Array<() => Promise<void>> = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    while (cleanupTasks.length > 0) await cleanupTasks.pop()?.();
  });

  /** A fake Engine on a Unix socket. `/slow` sends a progress line every 25 ms and never ends; `/short` ends after two. */
  async function fakeEngine(): Promise<{ readonly socketPath: string; readonly closedByClient: Promise<void> }> {
    const dir = await mkdtemp(path.join(os.tmpdir(), "hp-total-limit-"));
    const socketPath = path.join(dir, "docker.sock");
    let markClosed: () => void = () => undefined;
    const closedByClient = new Promise<void>((resolve) => {
      markClosed = resolve;
    });
    const server = http.createServer((req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      const slow = (req.url ?? "").includes("/slow");
      let lines = 0;
      const timer = setInterval(() => {
        lines += 1;
        res.write('{"status":"Downloading"}\n');
        if (!slow && lines === 2) res.end();
      }, 25);
      res.on("close", () => {
        clearInterval(timer);
        markClosed();
      });
    });
    await new Promise<void>((resolve) => server.listen(socketPath, resolve));
    cleanupTasks.push(async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(dir, { recursive: true, force: true });
    });
    return { socketPath, closedByClient };
  }

  const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

  it("ends an answer that keeps sending data when the total limit passes, though the idle limit never does", async () => {
    const engine = await fakeEngine();
    const client = new DockerSocketHttpClient({ socketPath: engine.socketPath, apiPrefix: "" });
    const started = Date.now();
    const outcome = await Promise.race([
      client
        .request("POST", "/images/create/slow", undefined, { timeoutMs: 1_000, totalTimeoutMs: 200 })
        .then(() => "answered" as const, (err: unknown) => err),
      pause(900).then(() => "still streaming" as const),
    ]);
    // The same error as an idle timeout, so every caller handles it as it did.
    expect(outcome).toMatchObject({ code: "DOCKER_ENGINE_UNAVAILABLE", message: "Docker Engine socket request timed out" });
    expect(Date.now() - started).toBeLessThan(900);
    // The request was destroyed: the Engine's side of the connection ended.
    await engine.closedByClient;
  });

  it("answers normally when the answer ends before the total limit", async () => {
    const engine = await fakeEngine();
    const client = new DockerSocketHttpClient({ socketPath: engine.socketPath, apiPrefix: "" });
    const res = await client.request("POST", "/images/create/short", undefined, { timeoutMs: 1_000, totalTimeoutMs: 2_000 });
    expect(res.statusCode).toBe(200);
    expect(res.body.toString("utf8")).toBe('{"status":"Downloading"}\n{"status":"Downloading"}\n');
  });

  it("gives the pull of an image the Engine does not have its 240 s as a total limit as well as an idle one", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "hp-pull-limit-"));
    cleanupTasks.push(() => rm(tmp, { recursive: true, force: true }));
    const daemon = await startMockDockerDaemon({ pullBody: '{"status":"Pulling"}\n' });
    cleanupTasks.push(() => daemon.close());
    const adapter = new DockerEngineSocketAdapter({
      dockerSocketPath: daemon.socketPath,
      secretsRootDir: path.join(tmp, "secrets"),
      ingressRootDir: path.join(tmp, "ingress"),
      backupWorkDir: path.join(tmp, "backups"),
    });
    const request = vi.spyOn(DockerSocketHttpClient.prototype, "request");
    await adapter.prewarmSiteImages();
    const pulls = request.mock.calls.filter(([, endpointPath]) => endpointPath.includes("/images/create"));
    expect(pulls.length).toBeGreaterThan(0);
    for (const [, , , options] of pulls) expect(options).toEqual({ timeoutMs: 240_000, totalTimeoutMs: 240_000 });
  });

  it("clears its timer at every end: an answer, a failed connection and an idle timeout", async () => {
    const engine = await fakeEngine();
    const client = new DockerSocketHttpClient({ socketPath: engine.socketPath, apiPrefix: "" });
    const limit = 59_999;
    const armed: unknown[] = [];
    const cleared: unknown[] = [];
    const realSet = globalThis.setTimeout;
    const realClear = globalThis.clearTimeout;
    vi.spyOn(globalThis, "setTimeout").mockImplementation(((fn: () => void, ms?: number, ...rest: unknown[]) => {
      const handle = realSet(fn, ms, ...rest);
      if (ms === limit) armed.push(handle);
      return handle;
    }) as typeof setTimeout);
    vi.spyOn(globalThis, "clearTimeout").mockImplementation(((handle?: Parameters<typeof clearTimeout>[0]) => {
      cleared.push(handle);
      return realClear(handle);
    }) as typeof clearTimeout);

    await client.request("POST", "/images/create/short", undefined, { timeoutMs: 1_000, totalTimeoutMs: limit });
    const gone = new DockerSocketHttpClient({ socketPath: `${engine.socketPath}.missing`, apiPrefix: "" });
    await expect(gone.request("POST", "/images/create/short", undefined, { totalTimeoutMs: limit })).rejects.toMatchObject({
      code: "DOCKER_ENGINE_UNAVAILABLE",
    });
    await expect(
      client.request("POST", "/images/create/slow", undefined, { timeoutMs: 1, totalTimeoutMs: limit }),
    ).rejects.toMatchObject({ code: "DOCKER_ENGINE_UNAVAILABLE" });

    expect(armed).toHaveLength(3);
    for (const handle of armed) expect(cleared).toContain(handle);
  });
});
