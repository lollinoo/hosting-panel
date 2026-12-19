import { randomUUID } from "node:crypto";
import { WORDPRESS_SITE_TYPE } from "@hosting-panel/contracts";
import {
  DEFAULT_CLUSTER_ID,
  DEFAULT_FAULT_DOMAIN_ID,
  allocateHostTransactional,
  auditEvents,
  createDatabaseClient,
  createServiceWithRevisionTransactional,
  createSiteTransactional,
  eq,
  faultDomains,
  hostAllocations,
  hosts,
  insertS3Target,
  insertSiteDatabase,
  listSiteReplicas,
  memberships,
  operations,
  siteBackupCopies,
  sites,
  upsertEncryptedSecretTransactional,
  type DatabaseClient,
  type HostingPanelDatabase,
} from "@hosting-panel/database";
import {
  InMemoryDockerSimulatorAdapter,
  SimulatedSharedS3Store,
} from "@hosting-panel/docker-executor";
import type { ApprovedServiceSpec, DockerExecutorPort } from "@hosting-panel/executor-contracts";
import type { HostAgentPort } from "@hosting-panel/host-agent-contracts";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { totpCodeAt } from "../src/auth/totp.js";
import { SiteBackupsApplier } from "../src/backups/site-backups-applier.js";
import { SiteBackupsService } from "../src/backups/site-backups.service.js";
import { createServerAdmin, setupInstallation } from "../src/cli/accounts.js";
import { ControlPlaneError } from "../src/common/control-plane.error.js";
import { buildSiteEdgeRouteKey } from "../src/edge/edge-route-reconciler.service.js";
import { AdminHealthService } from "../src/health/admin-health.service.js";
import {
  SiteFailoverRestoreApplier,
  createControlPlaneApp,
  type ControlPlaneAppHandle,
} from "../src/index.js";
import { buildApprovedServiceSpec, recordDeployedState } from "../src/runtime/service-spec.js";
import { skipPasswordChange } from "./fixtures/password-change.js";

const KEY = Buffer.alloc(32, 23);
const PW = "sentinel-m3b-pass-0001";
const DB_PASSWORD = "c4".repeat(32);
const S3_CANARY_SECRET = "canary-m3b-s3-secret-DO-NOT-LEAK";
const EXT_DB_SECRET = "canary-m3b-ext-db-secret-DO-NOT-LEAK";
const EXT_DB_SECRET_ROTATED = "canary-m3b-ext-db-rotated-DO-NOT-LEAK";
const EXT_S3_ACCESS_KEY = "AKIAM3BEXTERNALS3KEY";
const EXT_S3_SECRET = "canary-m3b-ext-s3-secret-DO-NOT-LEAK";
const EXT_VALKEY_SECRET = "canary-m3b-ext-valkey-secret-DO-NOT-LEAK";

const WG_PUB_CP = Buffer.alloc(32, 1).toString("base64");
const WG_PUB_A = Buffer.alloc(32, 2).toString("base64");
const WG_PUB_B = Buffer.alloc(32, 3).toString("base64");

const SETUP = {
  installationName: "M3B E2E Test",
  hostHostname: "witness.m3b.example.test",
  hostIpv4: "10.0.0.1",
};

interface JsonRecord {
  [key: string]: unknown;
  data?: unknown;
  error?: { code?: string };
}

function createCountingExecutorProxy(
  target: InMemoryDockerSimulatorAdapter,
  onCall: (method: string) => void,
  onDeploy?: (spec: ApprovedServiceSpec) => void,
): DockerExecutorPort {
  return new Proxy<DockerExecutorPort>(target, {
    get(t, prop) {
      if (prop === "deployService") {
        return async (spec: ApprovedServiceSpec) => {
          onCall("deployService");
          onDeploy?.(spec);
          return t.deployService(spec);
        };
      }
      const value = Reflect.get(t, prop, t);
      if (typeof value === "function") {
        return (...args: unknown[]) => {
          onCall(String(prop));
          return (value as (...fnArgs: unknown[]) => unknown).apply(t, args);
        };
      }
      return value;
    },
  });
}

describe("M3-B E2E: self-fencing, automated quorum failover, external managed services & active-active WordPress", () => {
  let dbClient: DatabaseClient;
  let app: ControlPlaneAppHandle;
  let sharedS3: SimulatedSharedS3Store;
  let simWitness: InMemoryDockerSimulatorAdapter;
  let simA: InMemoryDockerSimulatorAdapter;
  let simB: InMemoryDockerSimulatorAdapter;

  let clockA: number;
  let simACalls: string[];
  let simADeployedSpecs: ApprovedServiceSpec[];
  let simBDeployedSpecs: ApprovedServiceSpec[];
  let connectedDockerHosts: Set<string>;
  let connectedAgentHosts: Set<string>;
  let peerBSeesAHealthy: boolean;
  let currentProbeEpochSec: number;

  let adminUserId: string;
  let adminToken: string;
  let customerToken: string;
  let orgId: string;
  let witnessHostId: string;
  let hostAId: string;
  let hostBId: string;
  let s3DistinctFdTargetId: string;

  async function login(email: string, password: string, totpSecret?: string): Promise<string> {
    const res = await fetch(`${app.baseUrl!}/v1/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        email,
        password,
        ...(totpSecret ? { totpCode: totpCodeAt(totpSecret, Math.floor(Date.now() / 30_000)) } : {}),
      }),
    });
    const body = (await res.json()) as JsonRecord;
    expect(res.status, JSON.stringify(body)).toBe(200);
    return (body.data as { accessToken: string }).accessToken;
  }

  async function call(
    method: string,
    path: string,
    as: string,
    options?: { body?: unknown; idempotencyKey?: string },
  ): Promise<{ status: number; raw: string; body: JsonRecord }> {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${as}`,
    };
    if (method !== "GET" && method !== "DELETE") {
      headers["Content-Type"] = "application/json";
    }
    if (options?.idempotencyKey) {
      headers["Idempotency-Key"] = options.idempotencyKey;
    }
    const res = await fetch(`${app.baseUrl!}${path}`, {
      method,
      headers,
      body:
        method === "GET" || method === "DELETE"
          ? undefined
          : JSON.stringify(options?.body ?? {}),
    });
    const raw = await res.text();
    const isJson = (res.headers.get("content-type") ?? "").includes("application/json");
    return { status: res.status, raw, body: raw && isJson ? (JSON.parse(raw) as JsonRecord) : {} };
  }

  async function waitForOperation(operationId: string): Promise<typeof operations.$inferSelect> {
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      const [op] = await dbClient.db
        .select()
        .from(operations)
        .where(eq(operations.id, operationId))
        .limit(1);
      if (op && (op.status === "succeeded" || op.status === "failed" || op.status === "cancelled")) {
        return op;
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    throw new Error(`Timed out waiting for operation ${operationId}`);
  }

  async function seedWordpressSiteOnHostA(
    name: string,
    slug: string,
    domain: string,
  ): Promise<{ siteId: string; serviceId: string }> {
    const db = dbClient.db;
    const { allocation: allocA } = await allocateHostTransactional(
      db as unknown as HostingPanelDatabase,
      {
        hostId: hostAId,
        organizationId: orgId,
        hostingMode: "dedicated",
        actorId: adminUserId,
      },
    );

    const createdSite = await createSiteTransactional(
      db as unknown as HostingPanelDatabase,
      {
        organizationId: orgId,
        hostAllocationId: allocA.id,
        name,
        slug,
        initialDomain: domain,
        initialDomainStatus: "active",
        status: "ready",
        phpVersion: "8.3",
        siteType: WORDPRESS_SITE_TYPE.key,
        actorId: adminUserId,
      },
    );
    const siteId = createdSite.site.id;

    const dbSecret = await upsertEncryptedSecretTransactional(
      db as unknown as HostingPanelDatabase,
      {
        organizationId: orgId,
        siteId,
        secretKey: "SITE_DB_PASSWORD",
        value: DB_PASSWORD,
        masterKey: KEY,
        actorId: adminUserId,
      },
    );

    await insertSiteDatabase(db, {
      id: `sdb_${randomUUID().replace(/-/g, "")}`,
      organizationId: orgId,
      siteId,
      dbName: `db_${slug.replaceAll("-", "_")}`,
      dbUser: `usr_${slug.replaceAll("-", "_")}`,
      passwordSecretId: dbSecret.id,
    });

    const svc = await createServiceWithRevisionTransactional(
      db as unknown as HostingPanelDatabase,
      {
        organizationId: orgId,
        siteId,
        serviceTemplateId: WORDPRESS_SITE_TYPE.templateId,
        name: "web",
        configuration: {
          image: "wordpress:6.7-php8.3-apache",
          phpVersion: "8.3",
        },
        secretRefs: {
          HP_DB_PASSWORD: "SITE_DB_PASSWORD",
        },
        actorId: adminUserId,
      },
    );

    const spec = await buildApprovedServiceSpec(
      db as unknown as HostingPanelDatabase,
      { secretsMasterKey: KEY },
      {
        organizationId: orgId,
        serviceInstanceId: svc.service.id,
        targetHostId: hostAId,
      },
    );
    const deployResult = await simA.deployService(spec);
    await recordDeployedState(db as unknown as HostingPanelDatabase, simA, spec, deployResult);

    return { siteId, serviceId: svc.service.id };
  }

  beforeAll(async () => {
    clockA = Date.parse("2026-12-19T12:00:00.000Z");
    currentProbeEpochSec = Math.floor(clockA / 1000);
    simACalls = [];
    simADeployedSpecs = [];
    simBDeployedSpecs = [];
    connectedDockerHosts = new Set();
    connectedAgentHosts = new Set();
    peerBSeesAHealthy = true;

    dbClient = createDatabaseClient({ mode: "pglite" });
    await dbClient.migrate();
    await setupInstallation(dbClient.db, SETUP);
    const admin = await createServerAdmin(dbClient.db, KEY, {
      email: "m3b-admin@example.test",
      name: "M3B Admin",
      password: PW,
    });
    adminUserId = admin.userId;

    sharedS3 = new SimulatedSharedS3Store();
    simWitness = new InMemoryDockerSimulatorAdapter({ sharedS3Store: sharedS3 });
    simA = new InMemoryDockerSimulatorAdapter({
      sharedS3Store: sharedS3,
      nowMs: () => clockA,
    });
    simB = new InMemoryDockerSimulatorAdapter({ sharedS3Store: sharedS3 });

    const proxyA = createCountingExecutorProxy(
      simA,
      (method) => {
        simACalls.push(method);
      },
      (spec) => {
        simADeployedSpecs.push(spec);
      },
    );
    const proxyB = createCountingExecutorProxy(
      simB,
      () => undefined,
      (spec) => {
        simBDeployedSpecs.push(spec);
      },
    );

    app = await createControlPlaneApp({
      listen: true,
      host: "127.0.0.1",
      port: 0,
      databaseClient: dbClient,
      secretsMasterKey: KEY,
      runtimeBackend: "local-simulator",
      dockerExecutor: simWitness,
      autoProcessOutbox: true,
      outboxPollIntervalMs: 50,
      driftReconcileIntervalMs: null,
      domainReconcileIntervalMs: null,
      mailRelayRetryIntervalMs: null,
      sftpRetryIntervalMs: null,
      backupScheduleIntervalMs: null,
      warmFailoverSyncIntervalMs: null,
      fencingLeaseIntervalMs: null,
      quorumObserverIntervalMs: null,
      tlsConvergeIntervalMs: null,
      edgeRouteReconcileIntervalMs: null,
      edgeDnsReconcileIntervalMs: null,
      notificationsIntervalMs: null,
      appTaskScheduleIntervalMs: null,
      terminalSweepIntervalMs: null,
      recoverUnknownOnStart: false,
    });

    const backupsApplier = app.nestApp.get(SiteBackupsApplier);
    backupsApplier.pollMs = 10;
    const failoverApplier = app.nestApp.get(SiteFailoverRestoreApplier);
    failoverApplier.pollMs = 10;

    adminToken = await login("m3b-admin@example.test", PW, admin.totpSecretBase32);

    const created = await call("POST", "/v1/admin/customer-account", adminToken, {
      body: {
        organizationName: "M3B Customer",
        ownerEmail: "m3b-owner@example.test",
        ownerName: "M3B Owner",
      },
      idempotencyKey: `idem-m3b-cust-${randomUUID()}`,
    });
    expect(created.status, created.raw).toBe(201);
    const createdData = created.body.data as { organizationId: string; temporaryPassword: string };
    orgId = createdData.organizationId;
    await skipPasswordChange(dbClient.db, "m3b-owner@example.test");
    customerToken = await login("m3b-owner@example.test", createdData.temporaryPassword);

    const db = dbClient.db;
    const [existingHost] = await db.select().from(hosts).limit(1);
    expect(existingHost).toBeDefined();
    witnessHostId = existingHost!.id;
    hostAId = `host_${randomUUID().replace(/-/g, "")}`;
    hostBId = `host_${randomUUID().replace(/-/g, "")}`;
    const fdAId = `fd_${randomUUID().replace(/-/g, "")}`;
    const fdBId = `fd_${randomUUID().replace(/-/g, "")}`;
    const fdS3Id = `fd_${randomUUID().replace(/-/g, "")}`;

    await db.insert(faultDomains).values([
      { id: fdAId, clusterId: DEFAULT_CLUSTER_ID, name: "Zone A", slug: "m3b-zone-a" },
      { id: fdBId, clusterId: DEFAULT_CLUSTER_ID, name: "Zone B", slug: "m3b-zone-b" },
      { id: fdS3Id, clusterId: DEFAULT_CLUSTER_ID, name: "Zone S3", slug: "m3b-zone-s3" },
    ]);

    await db
      .update(hosts)
      .set({
        clusterId: DEFAULT_CLUSTER_ID,
        faultDomainId: DEFAULT_FAULT_DOMAIN_ID,
        nodeRoles: ["control-plane", "edge"],
        status: "ready",
        enrollmentStatus: "enrolled",
        transportMode: "local-uds",
        networkExposure: "public-direct",
        wireguardIp: "10.100.0.1",
        wireguardPublicKey: WG_PUB_CP,
        hostingMode: "dedicated",
        securityReviewed: true,
      })
      .where(eq(hosts.id, witnessHostId));

    await db.insert(hosts).values([
      {
        id: hostAId,
        platformInstallationId: existingHost!.platformInstallationId,
        clusterId: DEFAULT_CLUSTER_ID,
        faultDomainId: fdAId,
        nodeRoles: ["worker"],
        name: "VPS-A",
        hostname: "vps-a.m3b.example.test",
        ipv4Address: "203.0.113.11",
        status: "ready",
        enrollmentStatus: "enrolled",
        transportMode: "remote-outbound",
        networkExposure: "public-direct",
        wireguardIp: "10.100.0.2",
        wireguardPublicKey: WG_PUB_A,
        hostingMode: "dedicated",
        totalCpuMilli: 8000,
        totalMemoryBytes: String(16 * 1024 * 1024 * 1024),
        totalStorageBytes: String(200 * 1024 * 1024 * 1024),
        securityReviewed: true,
        sharedApproved: false,
        metadata: {},
      },
      {
        id: hostBId,
        platformInstallationId: existingHost!.platformInstallationId,
        clusterId: DEFAULT_CLUSTER_ID,
        faultDomainId: fdBId,
        nodeRoles: ["worker"],
        name: "VPS-B",
        hostname: "vps-b.m3b.example.test",
        ipv4Address: "203.0.113.12",
        status: "ready",
        enrollmentStatus: "enrolled",
        transportMode: "remote-outbound",
        networkExposure: "public-direct",
        wireguardIp: "10.100.0.3",
        wireguardPublicKey: WG_PUB_B,
        hostingMode: "dedicated",
        totalCpuMilli: 8000,
        totalMemoryBytes: String(16 * 1024 * 1024 * 1024),
        totalStorageBytes: String(200 * 1024 * 1024 * 1024),
        securityReviewed: true,
        sharedApproved: false,
        metadata: {},
      },
    ]);

    connectedDockerHosts = new Set([hostAId, hostBId]);
    connectedAgentHosts = new Set([hostAId, hostBId]);

    vi.spyOn(app.nodeRouter, "isTunnelConnected").mockImplementation((hostId, component) => {
      if (component === "docker-executor") return connectedDockerHosts.has(hostId);
      if (component === "host-agent") return connectedAgentHosts.has(hostId);
      return connectedDockerHosts.has(hostId) || connectedAgentHosts.has(hostId);
    });

    vi.spyOn(app.nodeRouter, "resolveHostExecutor").mockImplementation(async (hostId) => {
      if (hostId === witnessHostId) {
        return {
          hostId: witnessHostId,
          transportMode: "local-uds",
          isRemote: false,
          executor: simWitness,
        };
      }
      if (hostId === hostAId) {
        if (!connectedDockerHosts.has(hostAId)) {
          throw new ControlPlaneError("NODE_TUNNEL_OFFLINE", "VPS-A tunnel offline.");
        }
        return {
          hostId: hostAId,
          transportMode: "remote-outbound",
          isRemote: true,
          executor: proxyA,
        };
      }
      if (hostId === hostBId) {
        if (!connectedDockerHosts.has(hostBId)) {
          throw new ControlPlaneError("NODE_TUNNEL_OFFLINE", "VPS-B tunnel offline.");
        }
        return {
          hostId: hostBId,
          transportMode: "remote-outbound",
          isRemote: true,
          executor: proxyB,
        };
      }
      throw new Error(`Unexpected hostId ${String(hostId)}`);
    });

    vi.spyOn(app.nodeRouter, "getExecutorForHost").mockImplementation(async (hostId) => {
      return (await app.nodeRouter.resolveHostExecutor(hostId)).executor;
    });

    vi.spyOn(app.nodeRouter, "getHostAgentForHost").mockImplementation(async (hostId) => {
      return {
        isRuntimeAvailable: true,
        async probeWireguardPeers() {
          if (hostId === hostBId) {
            return {
              available: true,
              peers: [
                {
                  publicKey: WG_PUB_A,
                  latestHandshakeEpoch: peerBSeesAHealthy ? currentProbeEpochSec : 0,
                  endpoint: "203.0.113.11:51820",
                  rxBytes: "100",
                  txBytes: "100",
                },
                {
                  publicKey: WG_PUB_CP,
                  latestHandshakeEpoch: currentProbeEpochSec,
                  endpoint: "10.0.0.1:51820",
                  rxBytes: "100",
                  txBytes: "100",
                },
              ],
            };
          }
          return { available: false, peers: [] };
        },
      } as unknown as HostAgentPort;
    });

    const distinctFdTarget = await insertS3Target(db, KEY, {
      name: "M3B Off-Node S3",
      endpoint: "https://s3.m3b.example.test",
      region: "eu-central-1",
      bucket: "m3b-backups",
      prefix: "sites",
      accessKeyId: "AKIAM3BTEST1",
      secretAccessKey: S3_CANARY_SECRET,
      customerSelectable: true,
      faultDomainId: fdS3Id,
      actorId: adminUserId,
    });
    s3DistinctFdTargetId = distinctFdTarget.id;
  });

  afterAll(async () => {
    vi.restoreAllMocks();
    await app.close();
    await dbClient.close();
  });

  it("1. self-fences partitioned VPS-A, confirms quorum failure across 2 fault domains, restores site onto VPS-B from S3 without touching VPS-A, reconciles Edge/DNS, and emits node_failover_triggered", async () => {
    const dnsSpy = vi.spyOn(app.edgeDnsReconciler, "reconcileHost");

    const { siteId, serviceId } = await seedWordpressSiteOnHostA(
      "Warm HA Site",
      "warm-ha-site",
      "warm-ha.m3b.example.test",
    );

    const cfgRes = await call("PUT", `/v1/admin/sites/${siteId}/availability`, adminToken, {
      body: {
        haTier: "warm-failover",
        warmFailoverTargetId: s3DistinctFdTargetId,
        warmFailoverIntervalMinutes: 15,
      },
    });
    expect(cfgRes.status, cfgRes.raw).toBe(200);

    // Run warm_sync S3 backup encrypted with per-tenant backup key.
    const enqueuedSync = await dbClient.db.transaction((tx) =>
      SiteBackupsService.enqueueBackupTx(
        tx,
        { id: siteId, organizationId: orgId, status: "ready" },
        {
          kind: "warm_sync",
          idempotencyKey: `warm-sync-e2e-${randomUUID()}`,
          explicitTargetIds: [s3DistinctFdTargetId],
          targetHostId: hostAId,
        },
      ),
    );
    app.outboxWorker.triggerAsync();
    const completedSync = await waitForOperation(enqueuedSync.operationId);
    expect(completedSync.status).toBe("succeeded");

    const [copyRow] = await dbClient.db
      .select()
      .from(siteBackupCopies)
      .where(eq(siteBackupCopies.targetId, s3DistinctFdTargetId))
      .limit(1);
    expect(copyRow?.status).toBe("succeeded");
    expect(copyRow?.backupKeyVersion).toBe(1);
    expect(copyRow?.backupKeyOrganizationId).toBe(orgId);

    // Register initial 45s fencing lease on VPS-A.
    const leaseTick = await app.fencingLeaseReconciler.tick();
    expect(leaseTick.registered).toBe(1);
    const { leases: activeLeases } = await simA.listFencingLeases();
    expect(activeLeases).toHaveLength(1);
    expect(activeLeases[0]).toMatchObject({
      workloadId: `site:${siteId}`,
      fencingEpoch: 1,
      status: "active",
    });

    // Simulate network partition on VPS-A: drop tunnels, break WireGuard handshake, advance clock past 45s TTL.
    connectedDockerHosts.delete(hostAId);
    connectedAgentHosts.delete(hostAId);
    peerBSeesAHealthy = false;
    clockA += 46_000;
    const fencedRecords = await simA.sweepExpiredFencingLeases();
    expect(fencedRecords).toHaveLength(1);
    expect(fencedRecords[0]?.status).toBe("fenced");
    const fencedObs = await simA.getObservedState(serviceId);
    expect(fencedObs?.observedStatus).toBe("stopped");

    // Reset call tracker so we prove failover & restore NEVER contact dead VPS-A.
    simACalls.length = 0;

    // t0: 2 distinct fault domains (Witness + VPS-B) observe VPS-A unreachable; grace window not elapsed yet.
    const t0 = new Date(clockA);
    currentProbeEpochSec = Math.floor(t0.getTime() / 1000);
    const firstTick = await app.quorumObserverLoop.tick(t0);
    expect(firstTick.reportsRecorded).toBeGreaterThanOrEqual(2);
    expect(firstTick.failoversExecuted).toBe(0);

    // t0 + 40s: grace window elapsed -> mark VPS-A offline and enqueue site.failover_restore on VPS-B.
    const t1 = new Date(t0.getTime() + 40_000);
    currentProbeEpochSec = Math.floor(t1.getTime() / 1000);
    const secondTick = await app.quorumObserverLoop.tick(t1);
    expect(secondTick.failoversExecuted).toBe(1);

    const allSiteOps = await dbClient.db
      .select()
      .from(operations)
      .where(eq(operations.resourceId, siteId));
    const restoreOp = allSiteOps.find((op) => op.kind === "site.failover_restore");
    expect(restoreOp).toBeDefined();
    expect(restoreOp?.targetHostId).toBe(hostBId);

    const completedRestore = await waitForOperation(restoreOp!.id);
    expect(completedRestore.status).toBe("succeeded");

    // Zero IPC calls touched partitioned VPS-A.
    expect(simACalls).toEqual([]);

    // VPS-A is offline with bumped fencingEpoch.
    const [hostARow] = await dbClient.db.select().from(hosts).where(eq(hosts.id, hostAId)).limit(1);
    expect(hostARow?.status).toBe("offline");
    expect(Number(hostARow?.fencingEpoch)).toBeGreaterThan(1);

    // Site now lives on VPS-B, ready, with bumped fencingEpoch and running container.
    const [siteRow] = await dbClient.db.select().from(sites).where(eq(sites.id, siteId)).limit(1);
    expect(siteRow?.status).toBe("ready");
    expect(Number(siteRow?.fencingEpoch)).toBeGreaterThan(1);
    const [allocRow] = await dbClient.db
      .select()
      .from(hostAllocations)
      .where(eq(hostAllocations.id, siteRow!.hostAllocationId))
      .limit(1);
    expect(allocRow?.hostId).toBe(hostBId);
    const obsB = await simB.getObservedState(serviceId);
    expect(obsB?.observedStatus).toBe("running");

    // Edge routes on Witness point to VPS-B, and DNS reconciler was triggered for dead VPS-A.
    const routeKey = buildSiteEdgeRouteKey(siteId);
    const edgeRoute = simWitness.edgeRoutes.get(routeKey);
    expect(edgeRoute).toBeDefined();
    expect(edgeRoute!.upstreams.every((u) => u.hostId === hostBId)).toBe(true);
    expect(edgeRoute!.upstreams[0]?.wireguardIp).toBe("10.100.0.3");
    expect(dnsSpy).toHaveBeenCalledWith(hostAId);

    // Operation steps sort canonically with cleanup_ports last (rank 5).
    const opRes = await call(
      "GET",
      `/v1/organizations/${orgId}/operations/${restoreOp!.id}`,
      customerToken,
    );
    expect(opRes.status, opRes.raw).toBe(200);
    const opSteps = (opRes.body.data as { steps: Array<{ key: string }> }).steps;
    expect(opSteps.map((step) => step.key)).toEqual([
      "validate_spec",
      "restore_target",
      "start_target",
      "switch_routing",
      "cleanup_ports",
    ]);

    // AdminHealthService reports critical node_failover_triggered alert for VPS-A.
    const health = app.nestApp.get(AdminHealthService);
    const { alerts } = await health.observe();
    const failoverAlert = alerts.find(
      (alert) => alert.kind === "node_failover_triggered" && alert.subject === hostAId,
    );
    expect(failoverAlert).toBeDefined();
    expect(failoverAlert?.severity).toBe("critical");

    // Zero canary secrets leaked in audit rows.
    const audits = await dbClient.db.select().from(auditEvents);
    expect(JSON.stringify(audits)).not.toContain(S3_CANARY_SECRET);
  }, 30_000);

  it("2. registers external HA managed services, binds to WordPress via admin API, deploys active-active dual replicas, and keeps VPS-B routed when VPS-A goes offline", async () => {
    // Restore VPS-A online for the second scenario.
    await dbClient.db
      .update(hosts)
      .set({ status: "ready" })
      .where(eq(hosts.id, hostAId));
    connectedDockerHosts.add(hostAId);
    connectedAgentHosts.add(hostAId);
    peerBSeesAHealthy = true;

    const createExternal = async (payload: Record<string, unknown>) => {
      const res = await call("POST", `/v1/organizations/${orgId}/managed-services`, customerToken, {
        body: payload,
      });
      expect(res.status, res.raw).toBe(201);
      expect(res.raw).not.toContain(EXT_DB_SECRET);
      expect(res.raw).not.toContain(EXT_S3_SECRET);
      expect(res.raw).not.toContain(EXT_VALKEY_SECRET);
      return res.body.data as { id: string; mode: string; credentialVersion: number };
    };

    const extDb = await createExternal({
      clusterId: DEFAULT_CLUSTER_ID,
      kind: "mariadb-ha",
      mode: "external",
      name: "ext-mariadb",
      haTier: "active-active",
      external: {
        endpointHost: "db-ha.external.example.test",
        endpointPort: 3306,
        databaseName: "wp_prod",
        tlsRequired: true,
        username: "wp_app",
        password: EXT_DB_SECRET,
      },
    });
    expect(extDb.mode).toBe("external");

    const extS3 = await createExternal({
      clusterId: DEFAULT_CLUSTER_ID,
      kind: "s3-ha",
      mode: "external",
      name: "ext-s3",
      haTier: "active-active",
      external: {
        endpointHost: "s3-ha.external.example.test",
        endpointPort: 443,
        bucket: "wp-media",
        region: "eu-central-1",
        endpointUrl: "https://s3-ha.external.example.test",
        forcePathStyle: true,
        accessKeyId: EXT_S3_ACCESS_KEY,
        secretKey: EXT_S3_SECRET,
      },
    });

    const extValkey = await createExternal({
      clusterId: DEFAULT_CLUSTER_ID,
      kind: "valkey-ha",
      mode: "external",
      name: "ext-valkey",
      haTier: "active-active",
      external: {
        endpointHost: "valkey-ha.external.example.test",
        endpointPort: 6379,
        password: EXT_VALKEY_SECRET,
      },
    });

    // Rotate external DB credentials with explicit caller-supplied password.
    const rotateRes = await call(
      "POST",
      `/v1/organizations/${orgId}/managed-services/${extDb.id}/rotate-credentials`,
      customerToken,
      {
        body: { password: EXT_DB_SECRET_ROTATED },
      },
    );
    expect(rotateRes.status, rotateRes.raw).toBe(200);
    expect((rotateRes.body.data as { credentialVersion: number }).credentialVersion).toBe(2);
    expect(rotateRes.raw).not.toContain(EXT_DB_SECRET_ROTATED);

    const { siteId } = await seedWordpressSiteOnHostA(
      "Active-Active WP",
      "active-active-wp",
      "aa-wp.m3b.example.test",
    );

    // Non-admin customer is denied on all 4 admin site managed-service endpoints.
    for (const [method, path, body] of [
      ["GET", `/v1/admin/sites/${siteId}/managed-services`, undefined],
      [
        "POST",
        `/v1/admin/sites/${siteId}/managed-services`,
        { managedServiceId: extDb.id },
      ],
      [
        "POST",
        `/v1/admin/sites/${siteId}/external-managed-services`,
        {
          clusterId: DEFAULT_CLUSTER_ID,
          kind: "valkey-ha",
          mode: "external",
          name: "ext-valkey-denied",
          external: {
            endpointHost: "valkey-denied.external.example.test",
            endpointPort: 6379,
            password: EXT_VALKEY_SECRET,
          },
        },
      ],
      ["DELETE", `/v1/admin/sites/${siteId}/managed-services/${extDb.id}`, undefined],
    ] as const) {
      const denied = await call(method, path, customerToken, body ? { body } : undefined);
      expect(denied.status, `${method} ${path}: ${denied.raw}`).toBe(403);
      expect(denied.body.error?.code).toBe("PERMISSION_DENIED");
    }

    // infrastructure_admin has zero org memberships and can register external services for the site's org, while managed mode is rejected.
    const adminMemberships = await dbClient.db
      .select()
      .from(memberships)
      .where(eq(memberships.userId, adminUserId));
    expect(adminMemberships).toEqual([]);

    const managedRejected = await call(
      "POST",
      `/v1/admin/sites/${siteId}/external-managed-services`,
      adminToken,
      {
        body: {
          clusterId: DEFAULT_CLUSTER_ID,
          kind: "valkey-ha",
          mode: "managed",
          name: "managed-rejected",
        },
      },
    );
    expect(managedRejected.status, managedRejected.raw).toBe(400);
    expect(managedRejected.raw).toContain("external_mode_required");

    const adminExtValkeyRes = await call(
      "POST",
      `/v1/admin/sites/${siteId}/external-managed-services`,
      adminToken,
      {
        body: {
          clusterId: DEFAULT_CLUSTER_ID,
          kind: "valkey-ha",
          mode: "external",
          name: "ext-valkey-admin",
          haTier: "active-active",
          external: {
            endpointHost: "valkey-admin.external.example.test",
            endpointPort: 6379,
            password: EXT_VALKEY_SECRET,
          },
        },
      },
    );
    expect(adminExtValkeyRes.status, adminExtValkeyRes.raw).toBe(201);
    expect(adminExtValkeyRes.raw).not.toContain(EXT_VALKEY_SECRET);
    const adminExtValkeyData = adminExtValkeyRes.body.data as {
      id: string;
      organizationId: string;
      mode: string;
    };
    expect(adminExtValkeyData.organizationId).toBe(orgId);
    expect(adminExtValkeyData.mode).toBe("external");

    // Admin binds external MariaDB HA, S3 HA, and Valkey HA to the WordPress site.
    for (const svc of [extDb, extS3, extValkey]) {
      const bindRes = await call("POST", `/v1/admin/sites/${siteId}/managed-services`, adminToken, {
        body: { managedServiceId: svc.id },
      });
      expect(bindRes.status, bindRes.raw).toBe(201);
    }

    const listRes = await call("GET", `/v1/admin/sites/${siteId}/managed-services`, adminToken);
    expect(listRes.status, listRes.raw).toBe(200);
    const bindings = listRes.body.data as Array<{ managedServiceId: string }>;
    expect(bindings).toHaveLength(3);

    simADeployedSpecs.length = 0;
    simBDeployedSpecs.length = 0;

    // Configure active-active: redeploys primary on VPS-A and deploys secondary replica on VPS-B with transient external env secrets and reconciles dual Edge upstreams.
    const aaRes = await call("PUT", `/v1/admin/sites/${siteId}/availability`, adminToken, {
      body: { haTier: "active-active" },
    });
    expect(aaRes.status, aaRes.raw).toBe(200);

    expect(simADeployedSpecs.length).toBeGreaterThanOrEqual(1);
    const deployedOnA = simADeployedSpecs[simADeployedSpecs.length - 1]!;
    expect(deployedOnA.resolvedSecrets?.["WORDPRESS_DB_PASSWORD"]).toBe(EXT_DB_SECRET_ROTATED);
    expect(deployedOnA.resolvedSecrets?.["HP_S3_UPLOADS_SECRET"]).toBe(EXT_S3_SECRET);
    expect(deployedOnA.resolvedSecrets?.["HP_VALKEY_PASSWORD"]).toBe(EXT_VALKEY_SECRET);

    expect(simBDeployedSpecs.length).toBeGreaterThanOrEqual(1);
    const deployedOnB = simBDeployedSpecs[simBDeployedSpecs.length - 1]!;
    expect(deployedOnB.resolvedSecrets?.["WORDPRESS_DB_PASSWORD"]).toBe(EXT_DB_SECRET_ROTATED);
    expect(deployedOnB.resolvedSecrets?.["HP_S3_UPLOADS_SECRET"]).toBe(EXT_S3_SECRET);
    expect(deployedOnB.resolvedSecrets?.["HP_VALKEY_PASSWORD"]).toBe(EXT_VALKEY_SECRET);

    const replicas = await listSiteReplicas(dbClient.db, siteId);
    expect(replicas).toHaveLength(2);
    expect(replicas.map((r) => r.hostId).sort()).toEqual([hostAId, hostBId].sort());
    expect(replicas.every((r) => r.status === "running")).toBe(true);
    expect(replicas.find((r) => r.hostId === hostAId)?.publishedPort).toBe(
      deployedOnA.upstreamBind?.publishedPort ?? null,
    );
    expect(replicas.find((r) => r.hostId === hostBId)?.publishedPort).toBe(
      deployedOnB.upstreamBind?.publishedPort ?? null,
    );

    // site.move and host.drain reject active-active sites cleanly.
    const moveRes = await call("POST", `/v1/admin/sites/${siteId}/move`, adminToken, {
      body: { targetHostId: hostBId },
      idempotencyKey: `idem-m3b-aa-move-${randomUUID()}`,
    });
    expect(moveRes.status, moveRes.raw).toBe(403);
    expect(moveRes.raw).toContain("active_active_site_cannot_move");

    const drainRes = await call("POST", `/v1/hosts/${hostBId}/drain`, adminToken, {
      body: {},
      idempotencyKey: `idem-m3b-aa-drain-${randomUUID()}`,
    });
    expect(drainRes.status, drainRes.raw).toBe(403);
    expect(drainRes.raw).toContain("active_active_site_on_host");

    const routeKey = buildSiteEdgeRouteKey(siteId);
    const dualRoute = simWitness.edgeRoutes.get(routeKey);
    expect(dualRoute).toBeDefined();
    expect(dualRoute!.upstreams.map((u) => u.hostId).sort()).toEqual([hostAId, hostBId].sort());

    // Removing VPS-A offline keeps VPS-B actively routed on Edge.
    await dbClient.db
      .update(hosts)
      .set({ status: "offline" })
      .where(eq(hosts.id, hostAId));
    await app.edgeRouteReconciler.reconcileHost(hostAId);
    const survivingRoute = simWitness.edgeRoutes.get(routeKey);
    expect(survivingRoute).toBeDefined();
    expect(survivingRoute!.upstreams).toHaveLength(1);
    expect(survivingRoute!.upstreams[0]?.hostId).toBe(hostBId);

    // Unbinding required external DB while active-active is rejected; unbinding optional Valkey succeeds.
    const unbindDbRes = await call(
      "DELETE",
      `/v1/admin/sites/${siteId}/managed-services/${extDb.id}`,
      adminToken,
    );
    expect(unbindDbRes.status, unbindDbRes.raw).toBe(400);

    const unbindValkeyRes = await call(
      "DELETE",
      `/v1/admin/sites/${siteId}/managed-services/${extValkey.id}`,
      adminToken,
    );
    expect(unbindValkeyRes.status, unbindValkeyRes.raw).toBe(200);
    expect(unbindValkeyRes.body.data).toEqual({ unbound: true });

    // Zero canary secrets leaked in audit_events.
    const audits = JSON.stringify(await dbClient.db.select().from(auditEvents));
    for (const secret of [
      EXT_DB_SECRET,
      EXT_DB_SECRET_ROTATED,
      EXT_S3_SECRET,
      EXT_VALKEY_SECRET,
    ]) {
      expect(audits).not.toContain(secret);
    }
  }, 30_000);
});
