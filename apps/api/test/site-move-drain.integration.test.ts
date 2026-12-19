import { randomUUID } from "node:crypto";
import { WORDPRESS_SITE_TYPE } from "@hosting-panel/contracts";
import {
  DEFAULT_CLUSTER_ID,
  DEFAULT_FAULT_DOMAIN_ID,
  allocateHostTransactional,
  createDatabaseClient,
  createServiceWithRevisionTransactional,
  createSiteTransactional,
  eq,
  faultDomains,
  hostAllocations,
  hosts,
  insertS3Target,
  insertSiteDatabase,
  memberships,
  membershipRoles,
  operations,
  sites,
  upsertEncryptedSecretTransactional,
  users,
  type DatabaseClient,
  type HostingPanelDatabase,
} from "@hosting-panel/database";
import {
  InMemoryDockerSimulatorAdapter,
  SimulatedSharedS3Store,
} from "@hosting-panel/docker-executor";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { hashPassword } from "../src/auth/password.js";
import { totpCodeAt } from "../src/auth/totp.js";
import { createServerAdmin, setupInstallation } from "../src/cli/accounts.js";
import {
  HostDrainApplier,
  SiteMoveApplier,
  createControlPlaneApp,
  type ControlPlaneAppHandle,
} from "../src/index.js";
import { buildApprovedServiceSpec } from "../src/runtime/service-spec.js";
import { skipPasswordChange } from "./fixtures/password-change.js";

const KEY = Buffer.alloc(32, 19);
const PW = "sentinel-ha-pass-0001";
const DB_PASSWORD = "b2".repeat(32);
const S3_CANARY_SECRET = "canary-ha-integ-s3-secret-DO-NOT-LEAK";
const SETUP = {
  installationName: "HA Integration Test",
  hostHostname: "panel.ha.example.test",
  hostIpv4: "10.0.0.1",
};

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

describe("Site availability, move, host drain, and resume (HTTP + concurrent lanes)", () => {
  let dbClient: DatabaseClient;
  let app: ControlPlaneAppHandle;
  let sharedS3: SimulatedSharedS3Store;
  let simA: InMemoryDockerSimulatorAdapter;
  let simB: InMemoryDockerSimulatorAdapter;

  let adminToken: string;
  let customerToken: string;
  let orgId: string;
  let hostAId: string;
  let hostBId: string;
  let s3SameFdTargetId: string;
  let s3DistinctFdTargetId: string;
  let siteId: string;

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
    const body = (await res.json()) as Json;
    expect(res.status, JSON.stringify(body)).toBe(200);
    return body.data.accessToken as string;
  }

  async function call(
    method: string,
    path: string,
    as: string,
    options?: { body?: unknown; idempotencyKey?: string },
  ): Promise<{ status: number; raw: string; body: Json }> {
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
    return { status: res.status, raw, body: raw && isJson ? (JSON.parse(raw) as Json) : {} };
  }

  beforeAll(async () => {
    dbClient = createDatabaseClient({ mode: "pglite" });
    await dbClient.migrate();
    await setupInstallation(dbClient.db, SETUP);
    const admin = await createServerAdmin(dbClient.db, KEY, {
      email: "ha-admin@example.test",
      name: "HA Admin",
      password: PW,
    });

    sharedS3 = new SimulatedSharedS3Store();
    simA = new InMemoryDockerSimulatorAdapter({ sharedS3Store: sharedS3 });
    simB = new InMemoryDockerSimulatorAdapter({ sharedS3Store: sharedS3 });

    app = await createControlPlaneApp({
      listen: true,
      host: "127.0.0.1",
      port: 0,
      databaseClient: dbClient,
      secretsMasterKey: KEY,
      runtimeBackend: "local-simulator",
      dockerExecutor: simA,
      autoProcessOutbox: true,
      outboxPollIntervalMs: 50,
      driftReconcileIntervalMs: null,
      domainReconcileIntervalMs: null,
      mailRelayRetryIntervalMs: null,
      sftpRetryIntervalMs: null,
      backupScheduleIntervalMs: null,
      warmFailoverSyncIntervalMs: null,
      tlsConvergeIntervalMs: null,
      edgeRouteReconcileIntervalMs: null,
      edgeDnsReconcileIntervalMs: null,
      notificationsIntervalMs: null,
      appTaskScheduleIntervalMs: null,
      terminalSweepIntervalMs: null,
      recoverUnknownOnStart: false,
    });

    // Speed up polling loops for deterministic fast integration runs.
    const siteMoveApplier = app.nestApp.get(SiteMoveApplier);
    siteMoveApplier.pollMs = 10;
    const hostDrainApplier = app.nestApp.get(HostDrainApplier);
    hostDrainApplier.pollMs = 20;

    adminToken = await login("ha-admin@example.test", PW, admin.totpSecretBase32);

    const created = await call("POST", "/v1/admin/customer-account", adminToken, {
      body: {
        organizationName: "HA Customer",
        ownerEmail: "ha-owner@example.test",
        ownerName: "HA Owner",
      },
      idempotencyKey: `idem-cust-${randomUUID()}`,
    });
    expect(created.status, created.raw).toBe(201);
    orgId = created.body.data.organizationId as string;
    await skipPasswordChange(dbClient.db, "ha-owner@example.test");
    customerToken = await login(
      "ha-owner@example.test",
      created.body.data.temporaryPassword as string,
    );

    // Ensure a collaborator member also exists wouldn't hurt; owner is already non-admin.
    const memberId = `usr_${randomUUID()}`;
    const membershipId = `mem_${randomUUID()}`;
    await dbClient.db.insert(users).values({
      id: memberId,
      email: "ha-member@example.test",
      name: "HA Member",
      passwordHash: await hashPassword(PW),
    });
    await dbClient.db.insert(memberships).values({
      id: membershipId,
      organizationId: orgId,
      userId: memberId,
    });
    await dbClient.db.insert(membershipRoles).values({
      id: `mrl_${randomUUID()}`,
      membershipId,
      roleId: "role_customer_collaborator",
    });

    const db = dbClient.db;
    const [existingHost] = await db.select().from(hosts).limit(1);
    expect(existingHost).toBeDefined();
    hostAId = existingHost!.id;
    hostBId = `host_${randomUUID().replace(/-/g, "")}`;
    const fdBId = `fd_${randomUUID().replace(/-/g, "")}`;
    const fdS3Id = `fd_${randomUUID().replace(/-/g, "")}`;

    await db.insert(faultDomains).values([
      {
        id: fdBId,
        clusterId: DEFAULT_CLUSTER_ID,
        name: "Zone B",
        slug: "zone-b",
      },
      {
        id: fdS3Id,
        clusterId: DEFAULT_CLUSTER_ID,
        name: "Object Store Zone",
        slug: "object-store-zone",
      },
    ]);

    await db
      .update(hosts)
      .set({
        clusterId: DEFAULT_CLUSTER_ID,
        faultDomainId: DEFAULT_FAULT_DOMAIN_ID,
        nodeRoles: ["worker"],
        status: "ready",
        enrollmentStatus: "enrolled",
        hostingMode: "dedicated",
        securityReviewed: true,
      })
      .where(eq(hosts.id, hostAId));

    await db.insert(hosts).values({
      id: hostBId,
      platformInstallationId: existingHost!.platformInstallationId,
      clusterId: DEFAULT_CLUSTER_ID,
      faultDomainId: fdBId,
      nodeRoles: ["worker"],
      name: "Worker B",
      hostname: "worker-b.ha.example.test",
      ipv4Address: "10.0.0.2",
      status: "ready",
      enrollmentStatus: "enrolled",
      transportMode: "remote-outbound",
      hostingMode: "dedicated",
      totalCpuMilli: 8000,
      totalMemoryBytes: String(16 * 1024 * 1024 * 1024),
      totalStorageBytes: String(200 * 1024 * 1024 * 1024),
      securityReviewed: true,
      sharedApproved: false,
      metadata: {},
    });

    vi.spyOn(app.nodeRouter, "isTunnelConnected").mockImplementation((hostId) => {
      return hostId === hostAId || hostId === hostBId;
    });
    vi.spyOn(app.nodeRouter, "resolveHostExecutor").mockImplementation(async (hostId) => {
      if (hostId === hostAId) {
        return { hostId: hostAId, transportMode: "local-uds", isRemote: false, executor: simA };
      }
      if (hostId === hostBId) {
        return {
          hostId: hostBId,
          transportMode: "remote-outbound",
          isRemote: true,
          executor: simB,
        };
      }
      throw new Error(`Unexpected hostId ${String(hostId)}`);
    });
    vi.spyOn(app.nodeRouter, "getExecutorForHost").mockImplementation(async (hostId) => {
      if (hostId === hostAId) return simA;
      if (hostId === hostBId) return simB;
      throw new Error(`Unexpected hostId ${String(hostId)}`);
    });

    const sameFdTarget = await insertS3Target(db, KEY, {
      name: "Same FD S3",
      endpoint: "https://s3.same.example.test",
      region: "eu-central-1",
      bucket: "same-fd",
      prefix: "sites",
      accessKeyId: "AKIA_SAME",
      secretAccessKey: S3_CANARY_SECRET,
      customerSelectable: false,
      faultDomainId: DEFAULT_FAULT_DOMAIN_ID,
      actorId: admin.userId,
    });
    s3SameFdTargetId = sameFdTarget.id;

    const distinctFdTarget = await insertS3Target(db, KEY, {
      name: "Distinct FD S3",
      endpoint: "https://s3.dist.example.test",
      region: "eu-central-1",
      bucket: "dist-fd",
      prefix: "sites",
      accessKeyId: "AKIA_DIST",
      secretAccessKey: S3_CANARY_SECRET,
      customerSelectable: true,
      faultDomainId: fdS3Id,
      actorId: admin.userId,
    });
    s3DistinctFdTargetId = distinctFdTarget.id;

    const { allocation: allocA } = await allocateHostTransactional(
      db as unknown as HostingPanelDatabase,
      {
        hostId: hostAId,
        organizationId: orgId,
        hostingMode: "dedicated",
        actorId: admin.userId,
      },
    );

    const createdSite = await createSiteTransactional(
      db as unknown as HostingPanelDatabase,
      {
        organizationId: orgId,
        hostAllocationId: allocA.id,
        name: "HA Demo Site",
        slug: "ha-demo-site",
        initialDomain: "ha-demo.example.test",
        initialDomainStatus: "active",
        status: "ready",
        phpVersion: "8.3",
        siteType: WORDPRESS_SITE_TYPE.key,
        actorId: admin.userId,
      },
    );
    siteId = createdSite.site.id;

    const dbSecret = await upsertEncryptedSecretTransactional(
      db as unknown as HostingPanelDatabase,
      {
        organizationId: orgId,
        siteId,
        secretKey: "SITE_DB_PASSWORD",
        value: DB_PASSWORD,
        masterKey: KEY,
        actorId: admin.userId,
      },
    );

    await insertSiteDatabase(db, {
      id: `sdb_${randomUUID().replace(/-/g, "")}`,
      organizationId: orgId,
      siteId,
      dbName: "ha_demo_db",
      dbUser: "ha_demo_usr",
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
          internalPort: 80,
        },
        resourceLimits: {
          cpuMilli: 1000,
          memoryBytes: "536870912",
        },
        actorId: admin.userId,
      },
    );

    await simA.runSiteJob({
      jobId: "job_seed_ha_db",
      kind: "db.provision",
      siteId,
      organizationId: orgId,
      params: { dbName: "ha_demo_db", dbUser: "ha_demo_usr" },
      resolvedSecrets: { HP_DB_PASSWORD: DB_PASSWORD },
    });

    const spec = await buildApprovedServiceSpec(
      db as unknown as HostingPanelDatabase,
      { secretsMasterKey: KEY },
      {
        organizationId: orgId,
        serviceInstanceId: svc.service.id,
        targetHostId: hostAId,
      },
    );
    await simA.deployService(spec);
  });

  afterAll(async () => {
    vi.restoreAllMocks();
    await app.close();
    await dbClient.close();
  });

  it("reads and updates site availability with policy checks and refuses non-admins", async () => {
    const deniedGet = await call(
      "GET",
      `/v1/admin/sites/${siteId}/availability`,
      customerToken,
    );
    expect(deniedGet.status).toBe(403);
    expect(deniedGet.body.error.code).toBe("PERMISSION_DENIED");

    const deniedPut = await call(
      "PUT",
      `/v1/admin/sites/${siteId}/availability`,
      customerToken,
      { body: { haTier: "single" } },
    );
    expect(deniedPut.status).toBe(403);
    expect(deniedPut.body.error.code).toBe("PERMISSION_DENIED");

    const initial = await call(
      "GET",
      `/v1/admin/sites/${siteId}/availability`,
      adminToken,
    );
    expect(initial.status, initial.raw).toBe(200);
    expect(initial.raw).not.toContain(S3_CANARY_SECRET);
    expect(initial.body.data).toMatchObject({
      siteId,
      haTier: "single",
      fencingEpoch: 1,
      hostId: hostAId,
      healthyWorkerCount: 2,
    });
    expect(initial.body.data.eligibleTargetHosts.map((h: Json) => h.hostId)).toEqual([hostBId]);

    // Same fault domain S3 target must be refused for warm-failover.
    const sameFdRes = await call(
      "PUT",
      `/v1/admin/sites/${siteId}/availability`,
      adminToken,
      {
        body: {
          haTier: "warm-failover",
          warmFailoverTargetId: s3SameFdTargetId,
          warmFailoverIntervalMinutes: 15,
        },
      },
    );
    expect(sameFdRes.status).toBe(403);
    expect(sameFdRes.body.error.code).toBe("HOST_POLICY_DENIED");
    expect(sameFdRes.body.error.details[0].reason).toBe("warm_failover_same_fault_domain");

    // Distinct fault domain S3 target succeeds and persists.
    const updated = await call(
      "PUT",
      `/v1/admin/sites/${siteId}/availability`,
      adminToken,
      {
        body: {
          haTier: "warm-failover",
          warmFailoverTargetId: s3DistinctFdTargetId,
          warmFailoverIntervalMinutes: 15,
        },
      },
    );
    expect(updated.status, updated.raw).toBe(200);
    expect(updated.body.data).toMatchObject({
      haTier: "warm-failover",
      warmFailoverTargetId: s3DistinctFdTargetId,
      warmFailoverIntervalMinutes: 15,
    });

    const reloadedSite = await call("GET", `/v1/admin/sites/${siteId}`, adminToken);
    expect(reloadedSite.status, reloadedSite.raw).toBe(200);
    expect(reloadedSite.body.data).toMatchObject({
      haTier: "warm-failover",
      warmFailoverIntervalMinutes: 15,
      lastWarmSyncAt: null,
    });
  });

  it("moves a site via POST /v1/admin/sites/:siteId/move with idempotency replay and fencingEpoch bump", async () => {
    const idemKey = `idem-move-${randomUUID()}`;
    const moveRes = await call("POST", `/v1/admin/sites/${siteId}/move`, adminToken, {
      idempotencyKey: idemKey,
      body: {
        targetHostId: hostBId,
        backupTargetId: s3DistinctFdTargetId,
      },
    });
    expect(moveRes.status, moveRes.raw).toBe(202);
    expect(moveRes.body.data).toMatchObject({
      siteId,
      sourceHostId: hostAId,
      targetHostId: hostBId,
      backupTargetId: s3DistinctFdTargetId,
    });
    const opId = moveRes.body.data.operationId as string;

    // Replay returns the same operationId without enqueueing a second move.
    const replayRes = await call("POST", `/v1/admin/sites/${siteId}/move`, adminToken, {
      idempotencyKey: idemKey,
      body: {
        targetHostId: hostBId,
        backupTargetId: s3DistinctFdTargetId,
      },
    });
    expect(replayRes.status, replayRes.raw).toBe(202);
    expect(replayRes.body.data.operationId).toBe(opId);

    await vi.waitFor(
      async () => {
        const [op] = await dbClient.db
          .select()
          .from(operations)
          .where(eq(operations.id, opId));
        expect(op?.status).toBe("succeeded");
      },
      { timeout: 10_000, interval: 50 },
    );

    const [movedSite] = await dbClient.db.select().from(sites).where(eq(sites.id, siteId));
    const [alloc] = await dbClient.db
      .select()
      .from(hostAllocations)
      .where(eq(hostAllocations.id, movedSite!.hostAllocationId));
    expect(alloc?.hostId).toBe(hostBId);
    expect(movedSite?.status).toBe("ready");
    expect(Number(movedSite?.fencingEpoch)).toBe(2);
    expect(movedSite?.lastWarmSyncAt).not.toBeNull();
  });

  it("drains a host concurrently across #hostLane and #backupLane until status reaches drained", async () => {
    const drainKey = `idem-drain-${randomUUID()}`;
    const drainRes = await call("POST", `/v1/hosts/${hostBId}/drain`, adminToken, {
      idempotencyKey: drainKey,
      body: {
        targetHostId: hostAId,
        backupTargetId: s3DistinctFdTargetId,
      },
    });
    expect(drainRes.status, drainRes.raw).toBe(202);
    expect(drainRes.body.data).toMatchObject({
      hostId: hostBId,
      hostedSiteCount: 1,
    });
    const drainOpId = drainRes.body.data.operationId as string;

    const [drainingHost] = await dbClient.db.select().from(hosts).where(eq(hosts.id, hostBId));
    expect(drainingHost?.status).toBe("draining");

    await vi.waitFor(
      async () => {
        const [op] = await dbClient.db
          .select()
          .from(operations)
          .where(eq(operations.id, drainOpId));
        expect(op?.status).toBe("succeeded");
      },
      { timeout: 15_000, interval: 50 },
    );

    const [drainedHost] = await dbClient.db.select().from(hosts).where(eq(hosts.id, hostBId));
    expect(drainedHost?.status).toBe("drained");

    const [evacuatedSite] = await dbClient.db.select().from(sites).where(eq(sites.id, siteId));
    const [newAlloc] = await dbClient.db
      .select()
      .from(hostAllocations)
      .where(eq(hostAllocations.id, evacuatedSite!.hostAllocationId));
    expect(newAlloc?.hostId).toBe(hostAId);
    expect(evacuatedSite?.status).toBe("ready");
    expect(Number(evacuatedSite?.fencingEpoch)).toBe(3);
  });

  it("resumes a drained host back to ready and rejects non-admin callers", async () => {
    const denied = await call("POST", `/v1/hosts/${hostBId}/resume`, customerToken, {
      body: {},
    });
    expect(denied.status).toBe(403);
    expect(denied.body.error.code).toBe("PERMISSION_DENIED");

    const resumed = await call("POST", `/v1/hosts/${hostBId}/resume`, adminToken, {
      body: {},
    });
    expect(resumed.status, resumed.raw).toBe(200);
    expect(resumed.body.data).toMatchObject({
      id: hostBId,
      status: "ready",
    });

    const [hostRow] = await dbClient.db.select().from(hosts).where(eq(hosts.id, hostBId));
    expect(hostRow?.status).toBe("ready");
  });
});
