import { randomUUID } from "node:crypto";
import {
  AdminAlertDtoSchema,
  FAILOVER_RESTORE_IDEMPOTENCY_KEY_PREFIX,
  WORDPRESS_SITE_TYPE,
} from "@hosting-panel/contracts";
import {
  DEFAULT_CLUSTER_ID,
  DEFAULT_FAULT_DOMAIN_ID,
  allocateHostTransactional,
  allocateHostUpstreamPort,
  and,
  appStacks,
  appTemplateVersions,
  appTemplates,
  auditEvents,
  bindManagedServiceToWorkload,
  createDatabaseClient,
  createManagedService,
  createServiceWithRevisionTransactional,
  createSiteTransactional,
  decryptManagedServiceCredentials,
  ensureWordpressTemplate,
  eq,
  faultDomains,
  hostUpstreamPorts,
  hosts,
  insertS3Target,
  nodePools,
  operations,
  organizations,
  platformInstallations,
  replaceWorkloadReplicas,
  siteBackupCopies,
  siteBackups,
  siteReplicas,
  sites,
  users,
  type DatabaseClient,
} from "@hosting-panel/database";
import { Phase1DisabledHostAgent } from "@hosting-panel/host-agent-contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { EdgeDnsReconcilerService } from "../src/dns/edge-dns-reconciler.service.js";
import type { EdgeRouteReconcilerService } from "../src/edge/edge-route-reconciler.service.js";
import { QuorumFailoverService } from "../src/ha/quorum-failover.service.js";
import { AdminHealthService } from "../src/health/admin-health.service.js";
import type { NodeRouterService } from "../src/nodes/node-router.service.js";
import type { NotificationDispatchService } from "../src/notifications/notification-dispatch.service.js";
import type { OutboxWorkerService } from "../src/runtime/outbox-worker.service.js";
import type { ManagedSitesService } from "../src/sites/managed-sites.service.js";
import type { ControlPlaneRuntimeConfig } from "../src/tokens.js";

const MASTER_KEY = Buffer.alloc(32, 88);
const EXTERNAL_PASSWORD = "external-byo-password-DO-NOT-ROTATE";

function makeConfig(): ControlPlaneRuntimeConfig {
  return {
    secretsMasterKey: MASTER_KEY,
    runtimeBackend: "disabled",
    panelDump: null,
  } as unknown as ControlPlaneRuntimeConfig;
}

describe("QuorumFailoverService site failover, external safety & AdminHealthService alert", () => {
  let dbClient: DatabaseClient;
  let orgId: string;
  let actorId: string;
  let host1Id: string;
  let host2Id: string;
  let host3Id: string;
  let fd1Id: string;
  let fd2Id: string;
  let fd3Id: string;
  let poolId: string;

  let managedSvcId: string;
  let externalSvcId: string;
  let singleSiteId: string;
  let activeActiveSiteId: string;
  let warmWithBackupSiteId: string;
  let warmWithoutBackupSiteId: string;

  let edgeRouteReconciler: EdgeRouteReconcilerService;
  let edgeDnsReconciler: EdgeDnsReconcilerService;
  let nodeRouter: NodeRouterService;
  let outboxWorker: OutboxWorkerService;
  let notificationDispatch: NotificationDispatchService;
  let service: QuorumFailoverService;

  beforeEach(async () => {
    dbClient = createDatabaseClient({ mode: "pglite" });
    await dbClient.migrate();
    const db = dbClient.db;
    await ensureWordpressTemplate(db);

    const installationId = `inst_${randomUUID().replace(/-/g, "")}`;
    orgId = `org_${randomUUID().replace(/-/g, "")}`;
    actorId = `usr_${randomUUID().replace(/-/g, "")}`;
    fd1Id = DEFAULT_FAULT_DOMAIN_ID;
    fd2Id = `fd_${randomUUID().replace(/-/g, "")}`;
    fd3Id = `fd_${randomUUID().replace(/-/g, "")}`;
    poolId = `pool_${randomUUID().replace(/-/g, "")}`;
    host1Id = `hst_${randomUUID().replace(/-/g, "")}`;
    host2Id = `hst_${randomUUID().replace(/-/g, "")}`;
    host3Id = `hst_${randomUUID().replace(/-/g, "")}`;

    await db.insert(platformInstallations).values({
      id: installationId,
      name: "Quorum Site Failover Test",
      specVersion: "HCP-SPEC-002",
      phase: "phase-2",
    });
    await db.insert(users).values({
      id: actorId,
      email: "admin-qf@example.test",
      name: "Quorum Admin",
      platformRole: "infrastructure_admin",
    });
    await db.insert(organizations).values({
      id: orgId,
      platformInstallationId: installationId,
      name: "Quorum Org",
      slug: "quorum-org",
      status: "active",
    });
    await db.insert(faultDomains).values([
      { id: fd2Id, clusterId: DEFAULT_CLUSTER_ID, name: "FD 2", slug: "fd-2-qf", providerLabel: "hetzner" },
      { id: fd3Id, clusterId: DEFAULT_CLUSTER_ID, name: "FD 3", slug: "fd-3-qf", providerLabel: "ovh" },
    ]);
    await db.insert(nodePools).values({
      id: poolId,
      clusterId: DEFAULT_CLUSTER_ID,
      name: "Dedicated Failover Pool",
      slug: "ded-failover-pool",
      isolationPolicy: "dedicated",
      status: "active",
    });
    await db.insert(hosts).values([
      {
        id: host1Id,
        platformInstallationId: installationId,
        name: "Primary Node 1",
        hostname: "node-1.example.test",
        ipv4Address: "10.0.3.1",
        wireguardIp: "10.221.0.1",
        status: "ready",
        hostingMode: "dedicated",
        totalCpuMilli: 4000,
        totalMemoryBytes: "8589934592",
        totalStorageBytes: "107374182400",
        clusterId: DEFAULT_CLUSTER_ID,
        faultDomainId: fd1Id,
        nodePoolId: poolId,
        nodeRoles: ["worker"],
        transportMode: "remote-outbound",
        enrollmentStatus: "enrolled",
      },
      {
        id: host2Id,
        platformInstallationId: installationId,
        name: "Survivor Node 2",
        hostname: "node-2.example.test",
        ipv4Address: "10.0.3.2",
        wireguardIp: "10.221.0.2",
        status: "ready",
        hostingMode: "dedicated",
        totalCpuMilli: 4000,
        totalMemoryBytes: "8589934592",
        totalStorageBytes: "107374182400",
        clusterId: DEFAULT_CLUSTER_ID,
        faultDomainId: fd2Id,
        nodePoolId: poolId,
        nodeRoles: ["worker"],
        transportMode: "remote-outbound",
        enrollmentStatus: "enrolled",
      },
      {
        id: host3Id,
        platformInstallationId: installationId,
        name: "Observer Node 3",
        hostname: "node-3.example.test",
        ipv4Address: "10.0.3.3",
        wireguardIp: "10.221.0.3",
        status: "ready",
        hostingMode: "dedicated",
        totalCpuMilli: 4000,
        totalMemoryBytes: "8589934592",
        totalStorageBytes: "107374182400",
        clusterId: DEFAULT_CLUSTER_ID,
        faultDomainId: fd3Id,
        nodePoolId: poolId,
        nodeRoles: ["worker"],
        transportMode: "remote-outbound",
        enrollmentStatus: "enrolled",
      },
    ]);

    const { allocation: host1Alloc } = await allocateHostTransactional(db, {
      hostId: host1Id,
      organizationId: orgId,
      hostingMode: "dedicated",
      actorId,
    });

    // Stack on host1 bound to one managed and one external managed service
    const tplId = `atpl_${randomUUID().replace(/-/g, "")}`;
    const tplVerId = `atv_${randomUUID().replace(/-/g, "")}`;
    await db.insert(appTemplates).values({
      id: tplId,
      slug: "quorum-ha-app",
      name: "Quorum HA App",
      category: "web",
    });
    await db.insert(appTemplateVersions).values({
      id: tplVerId,
      templateId: tplId,
      versionNumber: 1,
      source: "services: {}",
      specVersion: 1,
      compiledSchema: {},
      specHash: "c".repeat(64),
    });

    const stackId = `stk_${randomUUID().replace(/-/g, "")}`;
    await db.insert(appStacks).values({
      id: stackId,
      organizationId: orgId,
      hostAllocationId: host1Alloc.id,
      templateId: tplId,
      templateVersionId: tplVerId,
      name: "HA App Stack",
      status: "running",
      haTier: "single",
      nodePoolId: poolId,
    });
    await replaceWorkloadReplicas(db, {
      stackId,
      organizationId: orgId,
      replicas: [{ hostId: host1Id, replicaIndex: 0, role: "primary", status: "running" }],
    });

    const managedSvc = await createManagedService(db, {
      organizationId: orgId,
      clusterId: DEFAULT_CLUSTER_ID,
      nodePoolId: poolId,
      kind: "postgres-ha",
      mode: "managed",
      name: "managed-pg",
      masterKey: MASTER_KEY,
    });
    managedSvcId = managedSvc.id;
    const externalSvc = await createManagedService(db, {
      organizationId: orgId,
      clusterId: DEFAULT_CLUSTER_ID,
      nodePoolId: poolId,
      kind: "postgres-ha",
      mode: "external",
      name: "external-pg",
      endpointHost: "byo-db.example.test",
      endpointPort: 5432,
      credentials: { username: "byo_user", password: EXTERNAL_PASSWORD },
      masterKey: MASTER_KEY,
    });
    externalSvcId = externalSvc.id;

    await bindManagedServiceToWorkload(db, {
      stackId,
      managedServiceId: managedSvcId,
      organizationId: orgId,
      envPrefix: "MGD_DB",
    });
    await bindManagedServiceToWorkload(db, {
      stackId,
      managedServiceId: externalSvcId,
      organizationId: orgId,
      envPrefix: "EXT_DB",
    });

    // Helper to create a site on host1
    async function seedSite(slug: string, haTier: "single" | "warm-failover" | "active-active") {
      const created = await createSiteTransactional(db, {
        organizationId: orgId,
        hostAllocationId: host1Alloc.id,
        name: slug,
        slug,
        initialDomain: `${slug}.example.test`,
        initialDomainStatus: "active",
        status: "ready",
        phpVersion: "8.3",
        siteType: WORDPRESS_SITE_TYPE.key,
        actorId,
      });
      await db.update(sites).set({ haTier, nodePoolId: poolId }).where(eq(sites.id, created.site.id));
      await createServiceWithRevisionTransactional(db, {
        organizationId: orgId,
        siteId: created.site.id,
        serviceTemplateId: WORDPRESS_SITE_TYPE.templateId,
        name: `${slug}-app`,
        configuration: {
          image: "wordpress:6.7-php8.3-apache",
          internalPort: 80,
          exposeHttp: true,
        },
        resourceLimits: { cpuMilli: 500, memoryBytes: "536870912" },
        actorId,
      });
      return created.site.id;
    }

    singleSiteId = await seedSite("single-site", "single");
    activeActiveSiteId = await seedSite("aa-site", "active-active");
    warmWithBackupSiteId = await seedSite("wf-backed-up", "warm-failover");
    warmWithoutBackupSiteId = await seedSite("wf-no-backup", "warm-failover");

    // Active-active site has replicas on host1 (dead) and host2 (surviving) plus an upstream port on host1
    await db.insert(siteReplicas).values([
      {
        id: `srep_${randomUUID().replace(/-/g, "")}`,
        siteId: activeActiveSiteId,
        organizationId: orgId,
        hostId: host1Id,
        replicaIndex: 0,
        role: "active",
        status: "running",
        fencingEpoch: 1,
      },
      {
        id: `srep_${randomUUID().replace(/-/g, "")}`,
        siteId: activeActiveSiteId,
        organizationId: orgId,
        hostId: host2Id,
        replicaIndex: 1,
        role: "active",
        status: "running",
        fencingEpoch: 1,
      },
    ]);
    await allocateHostUpstreamPort(db, {
      hostId: host1Id,
      workloadKind: "site",
      workloadId: activeActiveSiteId,
      componentKey: "main",
      internalPort: 80,
    });

    // Succeeded S3 backup copy for warmWithBackupSiteId
    const s3Target = await insertS3Target(db, MASTER_KEY, {
      name: "Quorum S3",
      endpoint: "https://s3.example.test",
      region: "eu-central-1",
      bucket: "ha-backups",
      prefix: "qf",
      accessKeyId: "AKIAQUORUM",
      secretAccessKey: "quorum-s3-secret-DO-NOT-LEAK",
      customerSelectable: true,
      actorId,
    });
    const backupId = `bkp_${randomUUID().replace(/-/g, "")}`;
    const copyId = `bcp_${randomUUID().replace(/-/g, "")}`;
    const now = new Date();
    await db.insert(siteBackups).values({
      id: backupId,
      siteId: warmWithBackupSiteId,
      kind: "warm_sync",
      status: "succeeded",
      startedAt: now,
      finishedAt: now,
    });
    await db.insert(siteBackupCopies).values({
      id: copyId,
      backupId,
      targetId: s3Target.id,
      priority: 1,
      required: true,
      jobId: `op_${randomUUID().replace(/-/g, "")}`,
      status: "succeeded",
      snapshotId: "snap_quorum_1234",
      backupKeyVersion: 1,
      backupKeyOrganizationId: orgId,
      startedAt: now,
      finishedAt: now,
    });

    edgeRouteReconciler = {
      reconcileHost: vi.fn(async () => undefined),
      reconcileSite: vi.fn(async () => undefined),
    } as unknown as EdgeRouteReconcilerService;
    edgeDnsReconciler = {
      reconcileHost: vi.fn(async () => undefined),
    } as unknown as EdgeDnsReconcilerService;
    nodeRouter = {
      isTunnelConnected: (hostId: string) => hostId === host2Id || hostId === host3Id,
    } as unknown as NodeRouterService;
    outboxWorker = {
      triggerAsync: vi.fn(),
    } as unknown as OutboxWorkerService;
    notificationDispatch = {
      tick: vi.fn(async () => undefined),
    } as unknown as NotificationDispatchService;

    service = new QuorumFailoverService(
      dbClient,
      makeConfig(),
      edgeRouteReconciler,
      edgeDnsReconciler,
      nodeRouter,
      outboxWorker,
      notificationDispatch,
    );
  });

  afterEach(async () => {
    await dbClient.close();
  });

  it("skips external credential rotation, handles single/active-active/warm-failover sites, is idempotent on already-offline host, and emits node_failover_triggered alert", async () => {
    const t0 = new Date("2026-12-19T10:00:00.000Z");
    const t40 = new Date("2026-12-19T10:00:40.000Z");

    await service.recordObserverReport({
      targetHostId: host1Id,
      observerHostId: host2Id,
      observerFaultDomainId: fd2Id,
      observedStatus: "unreachable",
      now: t0,
    });
    await service.recordObserverReport({
      targetHostId: host1Id,
      observerHostId: host3Id,
      observerFaultDomainId: fd3Id,
      observedStatus: "unreachable",
      now: t0,
    });
    await service.recordObserverReport({
      targetHostId: host1Id,
      observerHostId: host2Id,
      observerFaultDomainId: fd2Id,
      observedStatus: "unreachable",
      now: t40,
    });
    await service.recordObserverReport({
      targetHostId: host1Id,
      observerHostId: host3Id,
      observerFaultDomainId: fd3Id,
      observedStatus: "unreachable",
      now: t40,
    });

    const decision = await service.evaluateAndExecuteNodeFailover({
      targetHostId: host1Id,
      actorUserId: actorId,
      now: t40,
    });

    expect(decision.confirmedOffline).toBe(true);
    expect(decision.fencedWorkloads).toBe(1);
    // Only mode === "managed" was rotated; mode === "external" was skipped!
    expect(decision.rotatedManagedServices).toBe(1);

    const managedAfter = await decryptManagedServiceCredentials(dbClient.db, {
      id: managedSvcId,
      organizationId: orgId,
      masterKey: MASTER_KEY,
    });
    const externalAfter = await decryptManagedServiceCredentials(dbClient.db, {
      id: externalSvcId,
      organizationId: orgId,
      masterKey: MASTER_KEY,
    });
    expect(managedAfter.credentialVersion).toBe(2);
    expect(externalAfter.credentialVersion).toBe(1);
    expect((externalAfter.credentials as Record<string, string>).password).toBe(EXTERNAL_PASSWORD);

    // Dead host marked offline & epoch bumped
    const [host1After] = await dbClient.db.select().from(hosts).where(eq(hosts.id, host1Id));
    expect(host1After?.status).toBe("offline");
    expect(Number(host1After?.fencingEpoch)).toBe(2);

    // Active-active replica on dead host fenced & port released; surviving replica keeps site ready
    const aaReplicasAfter = await dbClient.db
      .select()
      .from(siteReplicas)
      .where(eq(siteReplicas.siteId, activeActiveSiteId));
    expect(aaReplicasAfter.find((r) => r.hostId === host1Id)?.status).toBe("fenced");
    expect(aaReplicasAfter.find((r) => r.hostId === host2Id)?.status).toBe("running");
    const aaDeadPorts = await dbClient.db
      .select()
      .from(hostUpstreamPorts)
      .where(and(eq(hostUpstreamPorts.workloadId, activeActiveSiteId), eq(hostUpstreamPorts.hostId, host1Id)));
    expect(aaDeadPorts).toHaveLength(0);
    const [aaSiteAfter] = await dbClient.db.select().from(sites).where(eq(sites.id, activeActiveSiteId));
    expect(aaSiteAfter?.status).toBe("ready");
    // fencingEpoch must only be bumped once by fenceHostSiteReplicasAndBumpEpoch (not double-bumped).
    expect(Number(aaSiteAfter?.fencingEpoch)).toBe(2);

    // Single site and warm-failover without backup are degraded
    expect(decision.degradedSiteIds?.sort()).toEqual(
      [singleSiteId, warmWithoutBackupSiteId].sort(),
    );
    const [singleAfter] = await dbClient.db.select().from(sites).where(eq(sites.id, singleSiteId));
    expect(singleAfter?.status).toBe("degraded");
    const [wfNoBackupAfter] = await dbClient.db
      .select()
      .from(sites)
      .where(eq(sites.id, warmWithoutBackupSiteId));
    expect(wfNoBackupAfter?.status).toBe("degraded");

    // Warm-failover site with S3 copy transitioned to maintenance & queued site.failover_restore
    expect(decision.queuedSiteFailovers).toHaveLength(1);
    const queued = decision.queuedSiteFailovers![0]!;
    expect(queued.siteId).toBe(warmWithBackupSiteId);
    expect([host2Id, host3Id]).toContain(queued.targetHostId);
    const [wfAfter] = await dbClient.db.select().from(sites).where(eq(sites.id, warmWithBackupSiteId));
    expect(wfAfter?.status).toBe("maintenance");
    expect(Number(wfAfter?.fencingEpoch)).toBe(2);
    const [restoreOp] = await dbClient.db
      .select()
      .from(operations)
      .where(eq(operations.id, queued.operationId));
    expect(restoreOp?.kind).toBe("site.failover_restore");
    expect(restoreOp?.idempotencyKey?.startsWith(FAILOVER_RESTORE_IDEMPOTENCY_KEY_PREFIX)).toBe(true);

    // Post-commit hooks fired
    expect(outboxWorker.triggerAsync).toHaveBeenCalledTimes(1);
    expect(edgeRouteReconciler.reconcileHost).toHaveBeenCalledWith(host1Id);
    expect(edgeDnsReconciler.reconcileHost).toHaveBeenCalledWith(host1Id);
    expect(notificationDispatch.tick).toHaveBeenCalledTimes(1);

    // Re-evaluating an already-offline host is idempotent: no duplicate ops or audit rows
    const secondDecision = await service.evaluateAndExecuteNodeFailover({
      targetHostId: host1Id,
      actorUserId: actorId,
      now: t40,
    });
    expect(secondDecision.reason).toBe("already_offline");
    expect(secondDecision.fencedWorkloads).toBe(0);
    expect(secondDecision.rotatedManagedServices).toBe(0);
    expect(secondDecision.promotedReplicas).toEqual([]);
    expect(secondDecision.queuedSiteFailovers).toEqual([]);
    expect(secondDecision.degradedSiteIds).toEqual([]);
    expect(outboxWorker.triggerAsync).toHaveBeenCalledTimes(1);

    const failoverAudits = await dbClient.db
      .select()
      .from(auditEvents)
      .where(eq(auditEvents.action, "ha.node.failover"));
    expect(failoverAudits).toHaveLength(1);
    const allFailoverOps = await dbClient.db
      .select()
      .from(operations)
      .where(eq(operations.kind, "site.failover_restore"));
    expect(allFailoverOps).toHaveLength(1);

    // AdminHealthService.observe() emits node_failover_triggered critical alert
    const healthService = new AdminHealthService(
      dbClient,
      makeConfig(),
      { certificateAlerts: async () => [] } as unknown as ManagedSitesService,
      new Phase1DisabledHostAgent(),
    );
    const observation = await healthService.observe(t40);
    const alert = observation.alerts.find((a) => a.kind === "node_failover_triggered");
    expect(alert).toBeDefined();
    expect(AdminAlertDtoSchema.parse(alert)).toMatchObject({
      kind: "node_failover_triggered",
      severity: "critical",
      subject: host1Id,
      details: {
        host: "node-1.example.test",
        name: "Primary Node 1",
        queuedFailovers: 1,
        degradedSites: 2,
      },
    });
  });

  it("releases dead secondary active-active host ports, avoids double-bumping fencingEpoch, marks site degraded at 0 running replicas, and swallows notification tick rejections", async () => {
    const db = dbClient.db;
    await allocateHostUpstreamPort(db, {
      hostId: host2Id,
      workloadKind: "site",
      workloadId: activeActiveSiteId,
      componentKey: "main",
      internalPort: 80,
    });
    vi.mocked(notificationDispatch.tick).mockRejectedValue(new Error("SMTP down"));

    const t0 = new Date("2026-12-19T11:00:00.000Z");
    const t40 = new Date("2026-12-19T11:00:40.000Z");

    // 1. Primary host1 fails; surviving replica on host2 keeps active-active site ready at epoch 2.
    for (const ts of [t0, t40]) {
      await service.recordObserverReport({
        targetHostId: host1Id,
        observerHostId: host2Id,
        observerFaultDomainId: fd2Id,
        observedStatus: "unreachable",
        now: ts,
      });
      await service.recordObserverReport({
        targetHostId: host1Id,
        observerHostId: host3Id,
        observerFaultDomainId: fd3Id,
        observedStatus: "unreachable",
        now: ts,
      });
    }
    const firstDecision = await service.evaluateAndExecuteNodeFailover({
      targetHostId: host1Id,
      actorUserId: actorId,
      now: t40,
    });
    expect(firstDecision.confirmedOffline).toBe(true);
    const [aaAfterFirst] = await db.select().from(sites).where(eq(sites.id, activeActiveSiteId));
    expect(aaAfterFirst?.status).toBe("ready");
    expect(Number(aaAfterFirst?.fencingEpoch)).toBe(2);

    // 2. Secondary host2 fails (not primary hostAllocationId host); need another ready observer fault domain.
    const host4Id = `hst_${randomUUID().replace(/-/g, "")}`;
    const fd4Id = `fd_${randomUUID().replace(/-/g, "")}`;
    await db.insert(faultDomains).values({
      id: fd4Id,
      clusterId: DEFAULT_CLUSTER_ID,
      name: "FD 4",
      slug: "fd-4-qf",
      providerLabel: "scaleway",
    });
    await db.insert(hosts).values({
      id: host4Id,
      platformInstallationId: (await db.select().from(platformInstallations))[0]!.id,
      name: "Observer Node 4",
      hostname: "node-4.example.test",
      ipv4Address: "10.0.3.4",
      wireguardIp: "10.221.0.4",
      status: "ready",
      hostingMode: "dedicated",
      totalCpuMilli: 4000,
      totalMemoryBytes: "8589934592",
      totalStorageBytes: "107374182400",
      clusterId: DEFAULT_CLUSTER_ID,
      faultDomainId: fd4Id,
      nodePoolId: poolId,
      nodeRoles: ["worker"],
      transportMode: "remote-outbound",
      enrollmentStatus: "enrolled",
    });
    for (const ts of [t0, t40]) {
      await service.recordObserverReport({
        targetHostId: host2Id,
        observerHostId: host3Id,
        observerFaultDomainId: fd3Id,
        observedStatus: "unreachable",
        now: ts,
      });
      await service.recordObserverReport({
        targetHostId: host2Id,
        observerHostId: host4Id,
        observerFaultDomainId: fd4Id,
        observedStatus: "unreachable",
        now: ts,
      });
    }
    const secondDecision = await service.evaluateAndExecuteNodeFailover({
      targetHostId: host2Id,
      actorUserId: actorId,
      now: t40,
    });
    expect(secondDecision.confirmedOffline).toBe(true);
    expect(secondDecision.degradedSiteIds).toContain(activeActiveSiteId);

    const secondaryPorts = await db
      .select()
      .from(hostUpstreamPorts)
      .where(and(eq(hostUpstreamPorts.workloadId, activeActiveSiteId), eq(hostUpstreamPorts.hostId, host2Id)));
    expect(secondaryPorts).toHaveLength(0);

    const [aaAfterSecond] = await db.select().from(sites).where(eq(sites.id, activeActiveSiteId));
    expect(aaAfterSecond?.status).toBe("degraded");
    expect(Number(aaAfterSecond?.fencingEpoch)).toBe(3);
    const replicasAfter = await db
      .select()
      .from(siteReplicas)
      .where(eq(siteReplicas.siteId, activeActiveSiteId));
    expect(replicasAfter.every((r) => r.status === "fenced")).toBe(true);
  });
});
