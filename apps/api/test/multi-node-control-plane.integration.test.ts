import { mkdtemp, rm } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import {
  IpcNonceReplayCache,
  NodeTunnelRpcRequestFrameSchema,
  generateEd25519IpcKeyPair,
  signIpcRequest,
  verifyIpcRequest,
  type HostDto,
  type NodeEnrollmentCreatedDto,
  type NodeEnrollmentDto,
  type NodeTunnelRpcRequestFrame,
  type NodeTunnelRpcResponseFrame,
} from "@hosting-panel/contracts";
import {
  auditEvents,
  createDatabaseClient,
  eq,
  hostAgentHeartbeats,
  hosts,
  nodeEnrollments,
  operations,
  outboxEvents,
  sql,
  type DatabaseClient,
} from "@hosting-panel/database";
import { InMemoryDockerSimulatorAdapter } from "@hosting-panel/docker-executor";
import { InMemoryHostSimulatorAdapter } from "@hosting-panel/host-agent";
import { createApprovedHostMaintenanceCommand } from "@hosting-panel/host-agent-contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AuthzContextService } from "../src/auth/authz-context.service.js";
import { LoginService } from "../src/auth/login.service.js";
import { OidcService } from "../src/auth/oidc.service.js";
import { ControlPlaneLeaderService } from "../src/runtime/control-plane-leader.service.js";
import {
  createControlPlaneApp,
  loadOrCreateControlPlaneIdentity,
  type ControlPlaneAppHandle,
} from "../src/index.js";

const MASTER_KEY = Buffer.alloc(32, 9);
const SAMPLE_WG_PUB_1 = Buffer.alloc(32, 17).toString("base64");
const SAMPLE_WG_PUB_2 = Buffer.alloc(32, 18).toString("base64");
const SAMPLE_WG_PUB_3 = Buffer.alloc(32, 19).toString("base64");

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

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

describe("Wave 1.2 — Multi-Node Control Plane, Outbound SSE Tunnel & HA Primitives", () => {
  let dbClient: DatabaseClient;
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

  async function apiCall<T = Json>(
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
    return {
      status: res.status,
      raw,
      body: (raw ? JSON.parse(raw) : {}) as T,
    };
  }

  beforeEach(async () => {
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
    });

    adminToken = await devToken("usr_infra");
    hostingToken = await devToken("usr_hosting");
    customerToken = await devToken("usr_elena");
  });

  afterEach(async () => {
    await app.close();
    await dbClient.close();
  });

  it("enforces admin-only RBAC on cluster, fault domain and enrollment CRUD while hiding raw enrollment secrets", async () => {
    // Non-admins (customer_owner and hosting_admin) are strictly denied on all multi-node admin routes
    for (const deniedToken of [customerToken, hostingToken]) {
      for (const [method, route, body] of [
        ["GET", "/v1/clusters", undefined],
        ["POST", "/v1/clusters", { name: "EU West", slug: "eu-west", wireguardCidr: "10.201.0.0/24" }],
        ["GET", "/v1/fault-domains", undefined],
        ["POST", "/v1/fault-domains", { clusterId: "cluster_default", name: "Hetzner", slug: "hetzner", providerLabel: "hetzner" }],
        ["GET", "/v1/nodes/enrollments", undefined],
        ["POST", "/v1/nodes/enrollments", { clusterId: "cluster_default", faultDomainId: "fd_default", label: "n1", intendedRoles: ["worker"] }],
        ["DELETE", "/v1/nodes/enrollments/enr_missing", undefined],
      ] as const) {
        const res = await apiCall(method, route, { token: deniedToken, body });
        expect(res.status, `${method} ${route}`).toBe(403);
        expect(res.body.error.code).toBe("PERMISSION_DENIED");
      }
    }

    // Default cluster and fault domain are visible to infrastructure_admin
    const clustersBefore = await apiCall<{ data: { id: string; slug: string }[] }>("GET", "/v1/clusters", {
      token: adminToken,
    });
    expect(clustersBefore.status).toBe(200);
    expect(clustersBefore.body.data.some((c) => c.id === "cluster_default")).toBe(true);

    const createdCluster = await apiCall<{ data: { id: string; slug: string; wireguardCidr: string } }>(
      "POST",
      "/v1/clusters",
      {
        token: adminToken,
        body: { name: "EU Production", slug: "eu-prod", wireguardCidr: "10.201.0.0/24" },
      },
    );
    expect(createdCluster.status).toBe(201);
    const clusterId = createdCluster.body.data.id;
    expect(createdCluster.body.data.wireguardCidr).toBe("10.201.0.0/24");

    const createdFd = await apiCall<{ data: { id: string; clusterId: string; name: string } }>(
      "POST",
      "/v1/fault-domains",
      {
        token: adminToken,
        body: {
          clusterId,
          name: "Hetzner FSN1",
          slug: "hetzner-fsn1",
          providerLabel: "hetzner",
        },
      },
    );
    expect(createdFd.status).toBe(201);
    const faultDomainId = createdFd.body.data.id;

    const listedFds = await apiCall<{ data: { id: string; clusterId: string }[] }>(
      "GET",
      `/v1/fault-domains?clusterId=${encodeURIComponent(clusterId)}`,
      { token: adminToken },
    );
    expect(listedFds.status).toBe(200);
    expect(listedFds.body.data.map((f) => f.id)).toEqual([faultDomainId]);

    // Issue single-use enrollment token
    const issued1 = await apiCall<{ data: NodeEnrollmentCreatedDto }>("POST", "/v1/nodes/enrollments", {
      token: adminToken,
      body: {
        clusterId,
        faultDomainId,
        label: "worker-eu-1",
        intendedRoles: ["worker", "data"],
        ttlMinutes: 30,
      },
    });
    expect(issued1.status).toBe(201);
    const token1 = issued1.body.data.enrollmentToken;
    expect(token1.length).toBeGreaterThanOrEqual(32);
    expect(issued1.body.data.enrollment.status).toBe("pending");
    expect(issued1.body.data.enrollment).not.toHaveProperty("tokenHash");

    // GET /v1/nodes/enrollments and audit logs must never leak raw token or tokenHash
    const listEnr = await apiCall<{ data: NodeEnrollmentDto[] }>("GET", `/v1/nodes/enrollments?clusterId=${clusterId}`, {
      token: adminToken,
    });
    expect(listEnr.status).toBe(200);
    expect(listEnr.raw).not.toContain(token1);
    expect(listEnr.raw).not.toContain("tokenHash");

    // Complete enrollment WITHOUT user session -> sequential WireGuard IP (.2)
    const workerKeys1 = generateEd25519IpcKeyPair("worker-1");
    const enroll1 = await apiCall("POST", "/v1/nodes/enroll", {
      body: {
        token: token1,
        hostname: "worker-eu-1.internal",
        ipv4Address: "203.0.113.10",
        wireguardPublicKey: SAMPLE_WG_PUB_1,
        ipcEd25519PublicKey: workerKeys1.publicKeyPem,
        totalCpuMilli: 4000,
        totalMemoryBytes: "8589934592",
        totalStorageBytes: "107374182400",
      },
    });
    expect(enroll1.status, enroll1.raw).toBe(201);
    expect(enroll1.body.data.wireguardIp).toBe("10.201.0.2");
    expect(enroll1.body.data.wireguardCidr).toBe("10.201.0.0/24");
    expect(enroll1.body.data.controlPlaneEd25519PublicKey).toContain("-----BEGIN PUBLIC KEY-----");
    expect(enroll1.body.data.controlPlaneKeyId.length).toBeGreaterThan(0);

    // Replay of consumed token -> 401 NODE_ENROLLMENT_INVALID
    const replay = await apiCall("POST", "/v1/nodes/enroll", {
      body: {
        token: token1,
        hostname: "worker-eu-1-dup.internal",
        ipv4Address: "203.0.113.11",
        wireguardPublicKey: SAMPLE_WG_PUB_2,
        ipcEd25519PublicKey: workerKeys1.publicKeyPem,
        totalCpuMilli: 4000,
        totalMemoryBytes: "8589934592",
        totalStorageBytes: "107374182400",
      },
    });
    expect(replay.status).toBe(401);
    expect(replay.body.error.code).toBe("NODE_ENROLLMENT_INVALID");

    // Second enrollment -> sequential WireGuard IP (.3)
    const issued2 = await apiCall<{ data: NodeEnrollmentCreatedDto }>("POST", "/v1/nodes/enrollments", {
      token: adminToken,
      body: {
        clusterId,
        faultDomainId,
        label: "worker-eu-2",
        intendedRoles: ["worker"],
      },
    });
    expect(issued2.status).toBe(201);
    const workerKeys2 = generateEd25519IpcKeyPair("worker-2");
    const enroll2 = await apiCall("POST", "/v1/nodes/enroll", {
      body: {
        token: issued2.body.data.enrollmentToken,
        hostname: "worker-eu-2.internal",
        ipv4Address: "203.0.113.12",
        wireguardPublicKey: SAMPLE_WG_PUB_2,
        ipcEd25519PublicKey: workerKeys2.publicKeyPem,
        totalCpuMilli: 4000,
        totalMemoryBytes: "8589934592",
        totalStorageBytes: "107374182400",
      },
    });
    expect(enroll2.status).toBe(201);
    expect(enroll2.body.data.wireguardIp).toBe("10.201.0.3");

    // Revocation rejects token with 401 NODE_ENROLLMENT_INVALID
    const issuedRevoke = await apiCall<{ data: NodeEnrollmentCreatedDto }>("POST", "/v1/nodes/enrollments", {
      token: adminToken,
      body: { clusterId, faultDomainId, label: "worker-revoked", intendedRoles: ["edge"] },
    });
    expect(issuedRevoke.status).toBe(201);
    const revoked = await apiCall<{ data: NodeEnrollmentDto }>(
      "DELETE",
      `/v1/nodes/enrollments/${issuedRevoke.body.data.enrollment.id}`,
      { token: adminToken },
    );
    expect(revoked.status).toBe(200);
    expect(revoked.body.data.status).toBe("revoked");

    const enrollRevoked = await apiCall("POST", "/v1/nodes/enroll", {
      body: {
        token: issuedRevoke.body.data.enrollmentToken,
        hostname: "worker-revoked.internal",
        ipv4Address: "203.0.113.13",
        wireguardPublicKey: SAMPLE_WG_PUB_3,
        ipcEd25519PublicKey: workerKeys2.publicKeyPem,
        totalCpuMilli: 2000,
        totalMemoryBytes: "4294967296",
        totalStorageBytes: "53687091200",
      },
    });
    expect(enrollRevoked.status).toBe(401);
    expect(enrollRevoked.body.error.code).toBe("NODE_ENROLLMENT_INVALID");

    // Expired enrollment -> 410 NODE_ENROLLMENT_EXPIRED
    const issuedExpired = await apiCall<{ data: NodeEnrollmentCreatedDto }>("POST", "/v1/nodes/enrollments", {
      token: adminToken,
      body: { clusterId, faultDomainId, label: "worker-expired", intendedRoles: ["worker"] },
    });
    await dbClient.db
      .update(nodeEnrollments)
      .set({ expiresAt: new Date(Date.now() - 60_000) })
      .where(eq(nodeEnrollments.id, issuedExpired.body.data.enrollment.id));

    const enrollExpired = await apiCall("POST", "/v1/nodes/enroll", {
      body: {
        token: issuedExpired.body.data.enrollmentToken,
        hostname: "worker-expired.internal",
        ipv4Address: "203.0.113.14",
        wireguardPublicKey: SAMPLE_WG_PUB_3,
        ipcEd25519PublicKey: workerKeys2.publicKeyPem,
        totalCpuMilli: 2000,
        totalMemoryBytes: "4294967296",
        totalStorageBytes: "53687091200",
      },
    });
    expect(enrollExpired.status).toBe(410);
    expect(enrollExpired.body.error.code).toBe("NODE_ENROLLMENT_EXPIRED");

    // Enriched HostDto fields returned on GET /v1/hosts and GET /v1/hosts/:hostId
    const hostDetail = await apiCall<{ data: HostDto }>("GET", `/v1/hosts/${enroll1.body.data.nodeId}`, {
      token: adminToken,
    });
    expect(hostDetail.status).toBe(200);
    expect(hostDetail.body.data).toMatchObject({
      id: enroll1.body.data.nodeId,
      clusterId,
      faultDomainId,
      faultDomainName: "Hetzner FSN1",
      nodeRoles: ["worker", "data"],
      transportMode: "remote-outbound",
      wireguardIp: "10.201.0.2",
      enrollmentStatus: "enrolled",
      fencingEpoch: 1,
      tunnelConnected: false,
    });

    // Audit trail must never leak any raw enrollment tokens
    const audits = await dbClient.db.select().from(auditEvents);
    const serializedAudits = JSON.stringify(audits);
    expect(serializedAudits).not.toContain(token1);
    expect(serializedAudits).not.toContain(issued2.body.data.enrollmentToken);
    expect(serializedAudits).not.toContain(issuedRevoke.body.data.enrollmentToken);
    expect(serializedAudits).not.toContain(issuedExpired.body.data.enrollmentToken);
  });

  it("coordinates mutual exclusion, renewal and incremented fencingToken failover across 2 ControlPlaneLeaderService instances", async () => {
    // Default All-in-One mode (enabled: false) acquires immediately without DB overhead
    const singleNodeLeader = new ControlPlaneLeaderService(dbClient, { enabled: false });
    expect(await singleNodeLeader.tryAcquire("drift-reconciler")).toMatchObject({
      acquired: true,
      fencingToken: 1,
    });

    // HA mode (enabled: true) across two simulated Control Plane instances sharing the same DB
    const cp1 = new ControlPlaneLeaderService(dbClient, { enabled: true, holderId: "cp-node-1" });
    const cp2 = new ControlPlaneLeaderService(dbClient, { enabled: true, holderId: "cp-node-2" });

    let cp1Ran = 0;
    let cp2Ran = 0;

    const run1 = await cp1.runIfLeader("drift-reconciler", 30_000, async (token) => {
      cp1Ran += 1;
      return token;
    });
    expect(run1).toEqual({ executed: true, result: 1, fencingToken: 1 });
    expect(cp1Ran).toBe(1);

    // cp2 cannot steal the live lease
    const run2 = await cp2.runIfLeader("drift-reconciler", 30_000, async (token) => {
      cp2Ran += 1;
      return token;
    });
    expect(run2).toEqual({ executed: false, fencingToken: 1 });
    expect(cp2Ran).toBe(0);

    // Renewal by cp1 keeps the same fencingToken
    const renew1 = await cp1.tryAcquire("drift-reconciler", 30_000);
    expect(renew1).toMatchObject({ acquired: true, fencingToken: 1, holderId: "cp-node-1" });

    // Graceful release on shutdown lets cp2 take over with incremented fencingToken = 2
    await cp1.releaseAll();
    const run2AfterRelease = await cp2.runIfLeader("drift-reconciler", 30_000, async (token) => {
      cp2Ran += 1;
      return token;
    });
    expect(run2AfterRelease).toEqual({ executed: true, result: 2, fencingToken: 2 });
    expect(cp2Ran).toBe(1);

    // Lease expiry also allows cp1 to take over with incremented fencingToken = 3
    await dbClient.db.execute(
      sql`UPDATE control_plane_leases SET expires_at = NOW() - INTERVAL '10 seconds' WHERE lease_key = 'drift-reconciler'`,
    );
    const failoverToCp1 = await cp1.tryAcquire("drift-reconciler", 30_000);
    expect(failoverToCp1).toMatchObject({
      acquired: true,
      fencingToken: 3,
      holderId: "cp-node-1",
    });

    await cp1.releaseAll();
    await cp2.releaseAll();
  });

  it("shares unknown-email lockouts and denied-audit caps across multiple replicas via PostgreSQL auth_rate_limits", async () => {
    const config = {
      oidcIssuer: "https://auth.hcp.local",
      oidcAudience: "hosting-panel-api",
      enableDevOidc: false,
      runtimeBackend: "local-simulator" as const,
      secretsMasterKey: MASTER_KEY,
      jwtSigningKeyPem: null,
      autoProcessOutbox: false,
    };
    const oidc = app.nestApp.get(OidcService);
    const loginReplica1 = new LoginService(config, dbClient, oidc);
    const loginReplica2 = new LoginService(config, dbClient, oidc);

    const ghostEmail = "shared-ghost@example.test";
    // 3 failures on replica 1 + 2 failures on replica 2 = 5 total -> locked across both
    for (let i = 0; i < 3; i += 1) {
      await expect(
        loginReplica1.login({ email: ghostEmail, password: "wrong-password" }, "127.0.0.1"),
      ).rejects.toMatchObject({ code: "INVALID_CREDENTIALS" });
    }
    for (let i = 0; i < 2; i += 1) {
      await expect(
        loginReplica2.login({ email: ghostEmail, password: "wrong-password" }, "127.0.0.1"),
      ).rejects.toMatchObject({ code: "INVALID_CREDENTIALS" });
    }

    await expect(
      loginReplica1.login({ email: ghostEmail, password: "wrong-password" }, "127.0.0.1"),
    ).rejects.toMatchObject({ code: "ACCOUNT_LOCKED" });
    await expect(
      loginReplica2.login({ email: ghostEmail, password: "wrong-password" }, "127.0.0.1"),
    ).rejects.toMatchObject({ code: "ACCOUNT_LOCKED" });

    // Shared denied audit rate-limit across 2 AuthzContextService instances
    const authzReplica1 = new AuthzContextService(dbClient, oidc);
    const authzReplica2 = new AuthzContextService(dbClient, oidc);
    const fakeAuth = {
      user: { id: "usr_elena", email: "elena@acme.it", name: "Elena", userStatus: "active" },
      claims: {
        subject: "usr_elena",
        email: "elena@acme.it",
        displayName: "Elena",
        issuer: "https://auth.hcp.local",
        audience: "hosting-panel-api",
        jti: "jti_test",
        rawPayload: {},
      },
      principal: {
        userId: "usr_elena",
        email: "elena@acme.it",
        userStatus: "active" as const,
        globalRoles: [],
        hostingAdminOrgIds: [],
        memberships: [],
        supportGrants: [],
      },
      activeMembershipSummaries: [],
    };
    const fakeReq = { headers: { "x-request-id": "req-ha-audit" }, ip: "127.0.0.1" } as never;

    for (let i = 0; i < 70; i += 1) {
      await authzReplica1.recordDeniedAudit(fakeAuth, fakeReq, {
        organizationId: null,
        action: "host.security.manage",
        targetType: "cluster",
        targetId: null,
        reason: "DENIED",
      });
    }
    for (let i = 0; i < 70; i += 1) {
      await authzReplica2.recordDeniedAudit(fakeAuth, fakeReq, {
        organizationId: null,
        action: "host.security.manage",
        targetType: "cluster",
        targetId: null,
        reason: "DENIED",
      });
    }

    const deniedRows = await dbClient.db
      .select()
      .from(auditEvents)
      .where(eq(auditEvents.actorId, "usr_elena"));
    expect(deniedRows).toHaveLength(120);
  });

  it("completes real HTTP outbound SSE tunnel + Ed25519 RPC round-trip, rejects forged signatures & enforces cross-node isolation and TH-08", async () => {
    // 1. Enroll remote Worker Node A and Node B
    const issuedA = await apiCall<{ data: NodeEnrollmentCreatedDto }>("POST", "/v1/nodes/enrollments", {
      token: adminToken,
      body: {
        clusterId: "cluster_default",
        faultDomainId: "fd_default",
        label: "remote-worker-a",
        intendedRoles: ["worker"],
      },
    });
    expect(issuedA.status).toBe(201);
    const workerKeysA = generateEd25519IpcKeyPair("worker-a-key");
    const enrolledA = await apiCall("POST", "/v1/nodes/enroll", {
      body: {
        token: issuedA.body.data.enrollmentToken,
        hostname: "remote-worker-a.internal",
        ipv4Address: "198.51.100.20",
        wireguardPublicKey: SAMPLE_WG_PUB_1,
        ipcEd25519PublicKey: workerKeysA.publicKeyPem,
        totalCpuMilli: 8000,
        totalMemoryBytes: "17179869184",
        totalStorageBytes: "214748364800",
      },
    });
    expect(enrolledA.status).toBe(201);
    const nodeA = enrolledA.body.data.nodeId as string;
    const cpPubPem = enrolledA.body.data.controlPlaneEd25519PublicKey as string;
    const cpKeyId = enrolledA.body.data.controlPlaneKeyId as string;

    const issuedB = await apiCall<{ data: NodeEnrollmentCreatedDto }>("POST", "/v1/nodes/enrollments", {
      token: adminToken,
      body: {
        clusterId: "cluster_default",
        faultDomainId: "fd_default",
        label: "remote-worker-b",
        intendedRoles: ["worker"],
      },
    });
    const workerKeysB = generateEd25519IpcKeyPair("worker-b-key");
    const enrolledB = await apiCall("POST", "/v1/nodes/enroll", {
      body: {
        token: issuedB.body.data.enrollmentToken,
        hostname: "remote-worker-b.internal",
        ipv4Address: "198.51.100.21",
        wireguardPublicKey: SAMPLE_WG_PUB_2,
        ipcEd25519PublicKey: workerKeysB.publicKeyPem,
        totalCpuMilli: 4000,
        totalMemoryBytes: "8589934592",
        totalStorageBytes: "107374182400",
      },
    });
    const nodeB = enrolledB.body.data.nodeId as string;

    // 2. Reject forged/wrong Ed25519 signature on SSE stream connect with 401
    const forgedKeys = generateEd25519IpcKeyPair("forged-key");
    const streamPathA = `/v1/internal/node-tunnel/${nodeA}/stream?component=host-agent`;
    const forgedHeaders = signIpcRequest({
      method: "GET",
      pathWithQuery: streamPathA,
      key: forgedKeys.signingKey,
    });
    const forgedConnect = await fetch(`${app.baseUrl!}${streamPathA}`, {
      headers: forgedHeaders,
    });
    expect(forgedConnect.status).toBe(401);
    expect(((await forgedConnect.json()) as Json).error.code).toBe("UNAUTHENTICATED");

    // 3. Offline remote node read rejects with 503 NODE_TUNNEL_OFFLINE
    const remoteHostAgentBefore = await app.nodeRouter.getHostAgentForHost(nodeA);
    await expect(remoteHostAgentBefore.getHostTelemetry(nodeA)).rejects.toMatchObject({
      code: "NODE_TUNNEL_OFFLINE",
      statusCode: 503,
    });

    // 4. Open real HTTP GET SSE stream for Node A (component=host-agent)
    const cpNonceCache = new IpcNonceReplayCache();
    const cpKeyring = {
      [cpKeyId]: {
        keyId: cpKeyId,
        algorithm: "ed25519" as const,
        publicKey: cpPubPem,
      },
    };
    const verifiedRpcs: NodeTunnelRpcRequestFrame[] = [];
    let holdMutatingReply = false;
    let sseBuffer = "";

    const validStreamHeaders = signIpcRequest({
      method: "GET",
      pathWithQuery: streamPathA,
      key: workerKeysA.signingKey,
    });

    const parsedBase = new URL(app.baseUrl!);
    const streamState = await new Promise<{
      req: http.ClientRequest;
      res: http.IncomingMessage;
      close: () => void;
    }>((resolveReady, rejectReady) => {
      const sseReq = http.request(
        {
          hostname: parsedBase.hostname,
          port: Number(parsedBase.port),
          path: streamPathA,
          method: "GET",
          headers: validStreamHeaders,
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
                  req: sseReq,
                  res,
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
                verifiedRpcs.push(rpcFrame);

                if (rpcFrame.method === "POST" && holdMutatingReply) {
                  // Intentionally hold reply to test disconnect -> OPERATION_AMBIGUOUS
                  continue;
                }

                let responseStatus = 200;
                let responseBody: unknown;
                if (rpcFrame.pathWithQuery === "/v1/health") {
                  responseBody = {
                    component: "host_agent",
                    status: "online",
                    version: "0.2.0",
                    runtimeBackend: "linux-systemd",
                    checkedAt: new Date().toISOString(),
                  };
                } else if (rpcFrame.pathWithQuery.startsWith("/v1/telemetry")) {
                  responseBody = {
                    data: {
                      hostId: nodeA,
                      cpuUsagePercent: 27.5,
                      memoryUsedBytes: "4294967296",
                      memoryTotalBytes: "17179869184",
                      storageUsedBytes: "21474836480",
                      storageTotalBytes: "214748364800",
                      uptimeSeconds: 12345,
                      kernelVersion: "6.8.0-generic",
                      dockerEngineReachable: true,
                      collectedAt: new Date().toISOString(),
                    },
                  };
                } else {
                  responseStatus = 404;
                  responseBody = { error: { code: "NOT_FOUND", message: "Not found", requestId: "r", retryable: false, details: [] } };
                }

                const replyFrame: NodeTunnelRpcResponseFrame = {
                  type: "rpc_response",
                  requestId: rpcFrame.requestId,
                  statusCode: responseStatus,
                  headers: { "content-type": "application/json" },
                  bodyBase64: Buffer.from(JSON.stringify(responseBody), "utf8").toString("base64"),
                };
                const replyBodyStr = JSON.stringify(replyFrame);
                const replyPath = `/v1/internal/node-tunnel/${nodeA}/reply/${rpcFrame.requestId}`;
                const replyHeaders = signIpcRequest({
                  method: "POST",
                  pathWithQuery: replyPath,
                  body: replyBodyStr,
                  key: workerKeysA.signingKey,
                });
                void fetch(`${app.baseUrl!}${replyPath}`, {
                  method: "POST",
                  headers: {
                    "Content-Type": "application/json",
                    ...replyHeaders,
                  },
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
      // 5. GET /v1/hosts/:nodeId now shows tunnelConnected: true
      const liveHost = await apiCall<{ data: HostDto }>("GET", `/v1/hosts/${nodeA}`, {
        token: adminToken,
      });
      expect(liveHost.status).toBe(200);
      expect(liveHost.body.data.tunnelConnected).toBe(true);

      // 6. NodeRouterService.getHostAgentForHost(nodeId).getHostTelemetry(nodeId) round-trips over real HTTP SSE + Ed25519
      const directTelemetry = await remoteHostAgentBefore.getHostTelemetry(nodeA);
      expect(directTelemetry).toMatchObject({
        hostId: nodeA,
        cpuUsagePercent: 27.5,
        kernelVersion: "6.8.0-generic",
      });

      // 7. GET /v1/hosts/:nodeId/telemetry routes through NodeRouterService
      const httpTelemetry = await apiCall<{
        data: { hostId: string; telemetry: { cpuUsagePercent: number; kernelVersion: string } | null };
      }>("GET", `/v1/hosts/${nodeA}/telemetry`, { token: adminToken });
      expect(httpTelemetry.status).toBe(200);
      expect(httpTelemetry.body.data.telemetry).toMatchObject({
        hostId: nodeA,
        cpuUsagePercent: 27.5,
        kernelVersion: "6.8.0-generic",
      });

      // 8. DriftReconcilerService probes the remote node independently
      await app.driftReconciler.reconcileAllOnce();
      const heartbeats = await dbClient.db
        .select()
        .from(hostAgentHeartbeats)
        .where(eq(hostAgentHeartbeats.hostId, nodeA));
      const hostAgentHb = heartbeats.find((h) => h.component === "host_agent");
      expect(hostAgentHb).toBeDefined();
      expect(hostAgentHb!.status).toBe("online");
      expect(hostAgentHb!.telemetrySnapshot).toMatchObject({
        cpuUsagePercent: 27.5,
      });

      expect(verifiedRpcs.length).toBeGreaterThanOrEqual(4);

      // 9. Reject forged signature on /reply/:requestId with 401
      const forgedReplyFrame: NodeTunnelRpcResponseFrame = {
        type: "rpc_response",
        requestId: "rpc_forged",
        statusCode: 200,
        headers: {},
        bodyBase64: "",
      };
      const forgedReplyPath = `/v1/internal/node-tunnel/${nodeA}/reply/rpc_forged`;
      const forgedReplyRes = await fetch(`${app.baseUrl!}${forgedReplyPath}`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...signIpcRequest({
            method: "POST",
            pathWithQuery: forgedReplyPath,
            body: JSON.stringify(forgedReplyFrame),
            key: forgedKeys.signingKey,
          }),
        },
        body: JSON.stringify(forgedReplyFrame),
      });
      expect(forgedReplyRes.status).toBe(401);

      // 10. Cross-node isolation: Node B cannot answer Node A's pending RPC, and disconnecting a mutating RPC yields OPERATION_AMBIGUOUS
      holdMutatingReply = true;
      const inFlightMaint = remoteHostAgentBefore.executeMaintenance(
        createApprovedHostMaintenanceCommand({
          hostId: nodeA,
          action: "collect_diagnostics",
        }),
      );

      // Wait until the RPC frame arrived at Node A's mock SSE stream
      const startWait = Date.now();
      while (
        !verifiedRpcs.some((r) => r.method === "POST" && r.pathWithQuery === "/v1/maintenance") &&
        Date.now() - startWait < 3_000
      ) {
        await new Promise((r) => setTimeout(r, 10));
      }
      const pendingMaintRpc = verifiedRpcs.find(
        (r) => r.method === "POST" && r.pathWithQuery === "/v1/maintenance",
      );
      expect(pendingMaintRpc).toBeDefined();

      // Node B attempts to hijack Node A's pending RPC reply -> 403 PERMISSION_DENIED
      const spoofReplyFrame: NodeTunnelRpcResponseFrame = {
        type: "rpc_response",
        requestId: pendingMaintRpc!.requestId,
        statusCode: 200,
        headers: {},
        bodyBase64: Buffer.from(JSON.stringify({ data: {} }), "utf8").toString("base64"),
      };
      const spoofBody = JSON.stringify(spoofReplyFrame);
      const spoofPath = `/v1/internal/node-tunnel/${nodeB}/reply/${pendingMaintRpc!.requestId}`;
      const spoofRes = await fetch(`${app.baseUrl!}${spoofPath}`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...signIpcRequest({
            method: "POST",
            pathWithQuery: spoofPath,
            body: spoofBody,
            key: workerKeysB.signingKey,
          }),
        },
        body: spoofBody,
      });
      expect(spoofRes.status).toBe(403);
      expect(((await spoofRes.json()) as Json).error.code).toBe("PERMISSION_DENIED");

      // Closing Node A's stream while mutating RPC is in flight -> OPERATION_AMBIGUOUS (TH-08)
      streamState.close();
      await expect(inFlightMaint).rejects.toMatchObject({
        code: "OPERATION_AMBIGUOUS",
      });
    } finally {
      streamState.close();
    }
  });

  it("persists and reloads the Control Plane Ed25519 identity when HP_CP_ED25519_KEY_FILE is set", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "hp-cp-id-"));
    try {
      const keyFile = path.join(tmpDir, "cp-ed25519.pem");
      const first = await loadOrCreateControlPlaneIdentity({ keyFilePath: keyFile });
      const second = await loadOrCreateControlPlaneIdentity({ keyFilePath: keyFile });
      expect(second.keyId).toBe(first.keyId);
      expect(second.publicKeyPem).toBe(first.publicKeyPem);
      expect(second.privateKeyPem).toBe(first.privateKeyPem);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("ensures only the lease holder executes periodic background loop callbacks when HA leader election is enabled on 2 instances", async () => {
    const exec1 = new InMemoryDockerSimulatorAdapter();
    const exec2 = new InMemoryDockerSimulatorAdapter();
    const agent1 = new InMemoryHostSimulatorAdapter();
    const agent2 = new InMemoryHostSimulatorAdapter();
    const telemetrySpy1 = vi.spyOn(agent1, "getHostTelemetry");
    const telemetrySpy2 = vi.spyOn(agent2, "getHostTelemetry");

    const sharedOpts = {
      listen: false,
      databaseClient: dbClient,
      secretsMasterKey: MASTER_KEY,
      seedPhase1: false,
      runtimeBackend: "local-simulator" as const,
      autoProcessOutbox: false,
      outboxPollIntervalMs: null,
      driftReconcileIntervalMs: 30,
      domainReconcileIntervalMs: null,
      mailRelayRetryIntervalMs: null,
      tlsConvergeIntervalMs: null,
      notificationsIntervalMs: null,
      appTaskScheduleIntervalMs: null,
      terminalSweepIntervalMs: null,
      recoverUnknownOnStart: false,
      controlPlaneHa: true,
    };

    const cp1 = await createControlPlaneApp({
      ...sharedOpts,
      dockerExecutor: exec1,
      hostAgent: agent1,
    });
    expect(cp1.controlPlaneLeader.isEnabled()).toBe(true);

    // Wait until cp1 holds loop:drift-reconciler and has ticked at least once
    const start1 = Date.now();
    while (telemetrySpy1.mock.calls.length === 0 && Date.now() - start1 < 2_000) {
      await new Promise((r) => setTimeout(r, 15));
    }
    expect(telemetrySpy1.mock.calls.length).toBeGreaterThanOrEqual(1);

    const cp2 = await createControlPlaneApp({
      ...sharedOpts,
      dockerExecutor: exec2,
      hostAgent: agent2,
    });

    try {
      await new Promise((r) => setTimeout(r, 160));
      const count1BeforeClose = telemetrySpy1.mock.calls.length;
      expect(count1BeforeClose).toBeGreaterThanOrEqual(2);
      expect(telemetrySpy2.mock.calls.length).toBe(0);

      // Closing cp1 releases its leases cleanly so cp2 takes over the periodic loop
      await cp1.close();
      const start2 = Date.now();
      while (telemetrySpy2.mock.calls.length === 0 && Date.now() - start2 < 2_000) {
        await new Promise((r) => setTimeout(r, 15));
      }
      expect(telemetrySpy2.mock.calls.length).toBeGreaterThanOrEqual(1);
    } finally {
      await cp1.close();
      await cp2.close();
    }
  });

  it("persists target_host_id on POST /v1/hosts/:remoteHostId/maintenance and routes execution over the remote outbound tunnel", async () => {
    const issued = await apiCall<{ data: NodeEnrollmentCreatedDto }>("POST", "/v1/nodes/enrollments", {
      token: adminToken,
      body: {
        clusterId: "cluster_default",
        faultDomainId: "fd_default",
        label: "remote-maint-worker",
        intendedRoles: ["worker"],
      },
    });
    expect(issued.status).toBe(201);

    const workerKeys = generateEd25519IpcKeyPair("worker-maint");
    const enrolled = await apiCall("POST", "/v1/nodes/enroll", {
      body: {
        token: issued.body.data.enrollmentToken,
        hostname: "remote-maint.internal",
        ipv4Address: "198.51.100.55",
        wireguardPublicKey: SAMPLE_WG_PUB_1,
        ipcEd25519PublicKey: workerKeys.publicKeyPem,
        totalCpuMilli: 4000,
        totalMemoryBytes: "8589934592",
        totalStorageBytes: "107374182400",
      },
    });
    expect(enrolled.status).toBe(201);
    const remoteHostId = enrolled.body.data.nodeId as string;

    const localSpy = vi.spyOn(app.hostAgent, "executeMaintenance");

    // Offline remote node -> 503 NODE_TUNNEL_OFFLINE
    const offlineRes = await apiCall("POST", `/v1/hosts/${remoteHostId}/maintenance`, {
      token: adminToken,
      headers: { "Idempotency-Key": "maint-offline-1" },
      body: { action: "collect_diagnostics", reason: "offline check" },
    });
    expect(offlineRes.status).toBe(503);
    expect(offlineRes.body.error.code).toBe("NODE_TUNNEL_OFFLINE");
    expect(localSpy).not.toHaveBeenCalled();

    const streamPath = `/v1/internal/node-tunnel/${remoteHostId}/stream?component=host-agent`;
    const streamHeaders = signIpcRequest({
      method: "GET",
      pathWithQuery: streamPath,
      key: workerKeys.signingKey,
    });
    const parsedBase = new URL(app.baseUrl!);
    let sseBuffer = "";
    const receivedMaintRpcs: Array<{ requestId: string; body: Json }> = [];

    const streamState = await new Promise<{ close: () => void }>((resolveReady, rejectReady) => {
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
                const rawBody = Buffer.from(rpcFrame.bodyBase64, "base64").toString("utf8");
                const parsedBody = (rawBody ? JSON.parse(rawBody) : {}) as Json;
                let responseBody: unknown = {};
                if (rpcFrame.pathWithQuery === "/v1/maintenance") {
                  receivedMaintRpcs.push({ requestId: rpcFrame.requestId, body: parsedBody });
                  responseBody = {
                    data: {
                      operationId: parsedBody.operationId ?? "op_remote",
                      hostId: remoteHostId,
                      action: parsedBody.action,
                      status: "succeeded",
                      output: "remote diagnostics ok",
                    },
                  };
                }
                const replyFrame: NodeTunnelRpcResponseFrame = {
                  type: "rpc_response",
                  requestId: rpcFrame.requestId,
                  statusCode: 200,
                  headers: { "content-type": "application/json" },
                  bodyBase64: Buffer.from(JSON.stringify(responseBody), "utf8").toString("base64"),
                };
                const replyBodyStr = JSON.stringify(replyFrame);
                const replyPath = `/v1/internal/node-tunnel/${remoteHostId}/reply/${rpcFrame.requestId}`;
                void fetch(`${app.baseUrl!}${replyPath}`, {
                  method: "POST",
                  headers: {
                    "Content-Type": "application/json",
                    ...signIpcRequest({
                      method: "POST",
                      pathWithQuery: replyPath,
                      body: replyBodyStr,
                      key: workerKeys.signingKey,
                    }),
                  },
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
      const maintRes = await apiCall<{ data: { operationId: string; status: string } }>(
        "POST",
        `/v1/hosts/${remoteHostId}/maintenance`,
        {
          token: adminToken,
          headers: { "Idempotency-Key": "maint-remote-1" },
          body: { action: "collect_diagnostics", reason: "remote check" },
        },
      );
      expect(maintRes.status).toBe(202);
      const opId = maintRes.body.data.operationId;

      const [opRow] = await dbClient.db
        .select()
        .from(operations)
        .where(eq(operations.id, opId))
        .limit(1);
      expect(opRow?.targetHostId).toBe(remoteHostId);

      const [outboxRow] = await dbClient.db
        .select()
        .from(outboxEvents)
        .where(sql`${outboxEvents.payload}->>'operationId' = ${opId}`)
        .limit(1);
      expect(outboxRow?.targetHostId).toBe(remoteHostId);

      const processed = await app.outboxWorker.processPendingOnce();
      expect(processed.succeeded).toBe(1);
      expect(localSpy).not.toHaveBeenCalled();
      expect(receivedMaintRpcs).toHaveLength(1);
      expect(receivedMaintRpcs[0]!.body).toMatchObject({
        hostId: remoteHostId,
        action: "collect_diagnostics",
        reason: "remote check",
      });

      const [completedOp] = await dbClient.db
        .select()
        .from(operations)
        .where(eq(operations.id, opId))
        .limit(1);
      expect(completedOp?.status).toBe("succeeded");
    } finally {
      streamState.close();
    }
  });

  it("enforces dynamic adapter availability, rejects revoked nodes, accepts 900 KiB tunnel replies, and checks enrollment rate limits before parsing", async () => {
    const issued = await apiCall<{ data: NodeEnrollmentCreatedDto }>("POST", "/v1/nodes/enrollments", {
      token: adminToken,
      body: {
        clusterId: "cluster_default",
        faultDomainId: "fd_default",
        label: "remote-hardened",
        intendedRoles: ["worker"],
      },
    });
    const workerKeys = generateEd25519IpcKeyPair("worker-hardened");
    const enrolled = await apiCall("POST", "/v1/nodes/enroll", {
      body: {
        token: issued.body.data.enrollmentToken,
        hostname: "remote-hardened.internal",
        ipv4Address: "198.51.100.77",
        wireguardPublicKey: SAMPLE_WG_PUB_2,
        ipcEd25519PublicKey: workerKeys.publicKeyPem,
        totalCpuMilli: 4000,
        totalMemoryBytes: "8589934592",
        totalStorageBytes: "107374182400",
      },
    });
    expect(enrolled.status).toBe(201);
    const nodeId = enrolled.body.data.nodeId as string;

    // 1. Dynamic isRuntimeAvailable getters reflect live tunnel state
    const hostAgentAdapter = await app.nodeRouter.getHostAgentForHost(nodeId);
    const executorAdapter = await app.nodeRouter.getExecutorForHost(nodeId);
    expect(hostAgentAdapter.isRuntimeAvailable).toBe(false);
    expect(executorAdapter.isRuntimeAvailable).toBe(false);

    const streamPath = `/v1/internal/node-tunnel/${nodeId}/stream?component=host-agent`;
    const parsedBase = new URL(app.baseUrl!);
    let sseBuffer = "";
    const largeJournalLine = "x".repeat(3072);
    const largeJournalCount = 300;
    let replyPromise: Promise<Response> | null = null;

    const streamState = await new Promise<{ close: () => void }>((resolveReady, rejectReady) => {
      const sseReq = http.request(
        {
          hostname: parsedBase.hostname,
          port: Number(parsedBase.port),
          path: streamPath,
          method: "GET",
          headers: signIpcRequest({
            method: "GET",
            pathWithQuery: streamPath,
            key: workerKeys.signingKey,
          }),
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
                const nowIso = new Date().toISOString();
                const largeBody = JSON.stringify({
                  data: Array.from({ length: largeJournalCount }, () => ({
                    at: nowIso,
                    message: largeJournalLine,
                  })),
                });
                const replyFrame: NodeTunnelRpcResponseFrame = {
                  type: "rpc_response",
                  requestId: rpcFrame.requestId,
                  statusCode: 200,
                  headers: { "content-type": "application/json" },
                  bodyBase64: Buffer.from(largeBody, "utf8").toString("base64"),
                };
                const replyBodyStr = JSON.stringify(replyFrame);
                const replyPath = `/v1/internal/node-tunnel/${nodeId}/reply/${rpcFrame.requestId}`;
                replyPromise = fetch(`${app.baseUrl!}${replyPath}`, {
                  method: "POST",
                  headers: {
                    "Content-Type": "application/json",
                    ...signIpcRequest({
                      method: "POST",
                      pathWithQuery: replyPath,
                      body: replyBodyStr,
                      key: workerKeys.signingKey,
                    }),
                  },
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
      expect(hostAgentAdapter.isRuntimeAvailable).toBe(true);
      expect(executorAdapter.isRuntimeAvailable).toBe(false);

      // 2. >900 KiB payload (~1.25 MiB base64 JSON reply) succeeds via route-level 2 MiB bodyLimit
      const lines = await hostAgentAdapter.readHostJournal("hp-host-agent", largeJournalCount);
      const replyRes = await replyPromise!;
      expect(replyRes.status).toBe(204);
      expect(lines).toHaveLength(largeJournalCount);
      expect(lines[0]!.message).toHaveLength(3072);
    } finally {
      streamState.close();
    }

    // Disconnecting flips isRuntimeAvailable back to false
    await new Promise((r) => setTimeout(r, 30));
    expect(hostAgentAdapter.isRuntimeAvailable).toBe(false);

    // 3. Revoked host is rejected by NodeRouterService
    await dbClient.db
      .update(hosts)
      .set({ enrollmentStatus: "revoked" })
      .where(eq(hosts.id, nodeId));
    await expect(app.nodeRouter.getHostAgentForHost(nodeId)).rejects.toMatchObject({
      code: "NODE_ENROLLMENT_INVALID",
    });
    await expect(app.nodeRouter.getExecutorForHost(nodeId)).rejects.toMatchObject({
      code: "NODE_ENROLLMENT_INVALID",
    });

    // 4. completeEnrollment checks IP rate limit BEFORE parsing body/JSON so malformed payloads cannot bypass
    for (let i = 0; i < 20; i += 1) {
      const badRes = await fetch(`${app.baseUrl!}/v1/nodes/enroll`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{malformed json",
      });
      expect(badRes.status).toBe(400);
    }
    const lockedMalformed = await fetch(`${app.baseUrl!}/v1/nodes/enroll`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{malformed json",
    });
    expect(lockedMalformed.status).toBe(429);
    expect(((await lockedMalformed.json()) as Json).error.code).toBe("RATE_LIMITED");
    const lockedSchemaInvalid = await fetch(`${app.baseUrl!}/v1/nodes/enroll`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
    expect(lockedSchemaInvalid.status).toBe(429);
    expect(((await lockedSchemaInvalid.json()) as Json).error.code).toBe("RATE_LIMITED");
  });
});
