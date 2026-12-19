import { randomUUID } from "node:crypto";
import {
  FAILOVER_RESTORE_IDEMPOTENCY_KEY_PREFIX,
  WORDPRESS_SITE_TYPE,
  type BackupsIpcRequest,
  type FencingLeaseRegisterIpcRequest,
} from "@hosting-panel/contracts";
import {
  DEFAULT_CLUSTER_ID,
  DEFAULT_FAULT_DOMAIN_ID,
  allocateHostTransactional,
  allocateHostUpstreamPort,
  and,
  auditEvents,
  createDatabaseClient,
  createServiceWithRevisionTransactional,
  createSiteTransactional,
  enqueueOperationTransactional,
  ensureWordpressTemplate,
  eq,
  faultDomains,
  hostAllocations,
  hostUpstreamPorts,
  hosts,
  insertS3Target,
  insertSiteDatabase,
  nodePools,
  operations,
  organizations,
  platformInstallations,
  resolveDispatchTarget,
  siteBackupCopies,
  siteBackups,
  sites,
  transitionOperation,
  upsertEncryptedSecretTransactional,
  users,
  type DatabaseClient,
} from "@hosting-panel/database";
import {
  InMemoryDockerSimulatorAdapter,
  SimulatedSharedS3Store,
} from "@hosting-panel/docker-executor";
import type { DockerExecutorPort, SiteJobRequest } from "@hosting-panel/executor-contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ControlPlaneError } from "../src/common/control-plane.error.js";
import type { EdgeRouteReconcilerService } from "../src/edge/edge-route-reconciler.service.js";
import { DEFAULT_FENCING_LEASE_TTL_MS } from "../src/ha/ha-helpers.js";
import type { ManagedServicesService } from "../src/ha/managed-services.service.js";
import { TenantBackupKeysService } from "../src/ha/tenant-backup-keys.service.js";
import type { NodeRouterService } from "../src/nodes/node-router.service.js";
import { buildApprovedServiceSpec } from "../src/runtime/service-spec.js";
import {
  SITE_FAILOVER_RESTORE_STEP_DEFS,
  SiteFailoverRestoreApplier,
  type SiteFailoverRestoreOutboxPayload,
} from "../src/sites/site-failover-restore-applier.js";
import type { SiteSftpService } from "../src/sites/site-sftp.service.js";
import type { ControlPlaneRuntimeConfig } from "../src/tokens.js";

const MASTER_KEY = Buffer.alloc(32, 77);
const DB_PASSWORD = "b2".repeat(32);
const S3_CANARY_SECRET = "canary-failover-s3-secret-DO-NOT-LEAK-99";

function makeConfig(): ControlPlaneRuntimeConfig {
  return {
    secretsMasterKey: MASTER_KEY,
    runtimeBackend: "linux-systemd",
  } as unknown as ControlPlaneRuntimeConfig;
}

interface TargetCallLog {
  deployService: string[];
  deployedSpecs: Parameters<DockerExecutorPort["deployService"]>[0][];
  deleteService: string[];
  purgeSite: string[];
  siteDatabases: string[];
  runSiteJob: SiteJobRequest[];
  backups: BackupsIpcRequest[];
  registerFencingLease: FencingLeaseRegisterIpcRequest[];
}

function createRecordingTargetExecutor(
  sim: InMemoryDockerSimulatorAdapter,
  overrides?: {
    onBackups?: (req: BackupsIpcRequest) => Promise<unknown> | unknown;
    onGetObservedState?: () => Promise<void> | void;
    onDeleteService?: () => Promise<void> | void;
  },
): { executor: DockerExecutorPort; calls: TargetCallLog } {
  const calls: TargetCallLog = {
    deployService: [],
    deployedSpecs: [],
    deleteService: [],
    purgeSite: [],
    siteDatabases: [],
    runSiteJob: [],
    backups: [],
    registerFencingLease: [],
  };

  const executor = new Proxy<DockerExecutorPort>(sim, {
    get(target, prop) {
      if (prop === "deployService") {
        return async (spec: Parameters<DockerExecutorPort["deployService"]>[0]) => {
          calls.deployService.push(spec.serviceInstanceId);
          calls.deployedSpecs.push(spec);
          return target.deployService(spec);
        };
      }
      if (prop === "deleteService") {
        return async (serviceInstanceId: string) => {
          calls.deleteService.push(serviceInstanceId);
          await overrides?.onDeleteService?.();
          return target.deleteService(serviceInstanceId);
        };
      }
      if (prop === "purgeSite") {
        return async (siteId: string) => {
          calls.purgeSite.push(siteId);
          return target.purgeSite(siteId);
        };
      }
      if (prop === "siteDatabases") {
        return async (req: Parameters<DockerExecutorPort["siteDatabases"]>[0]) => {
          calls.siteDatabases.push(`${req.siteId}:${req.op}`);
          return target.siteDatabases(req);
        };
      }
      if (prop === "runSiteJob") {
        return async (req: SiteJobRequest) => {
          calls.runSiteJob.push(req);
          return target.runSiteJob(req);
        };
      }
      if (prop === "getObservedState") {
        return async (serviceInstanceId: string) => {
          await overrides?.onGetObservedState?.();
          return target.getObservedState(serviceInstanceId);
        };
      }
      if (prop === "backups") {
        return async (req: BackupsIpcRequest) => {
          calls.backups.push(req);
          if (overrides?.onBackups) {
            const custom = await overrides.onBackups(req);
            if (custom !== undefined) {
              return custom;
            }
          }
          return target.backups(req);
        };
      }
      if (prop === "registerFencingLease") {
        return async (req: FencingLeaseRegisterIpcRequest) => {
          calls.registerFencingLease.push(req);
          return target.registerFencingLease!(req);
        };
      }
      const value = Reflect.get(target, prop, target) as unknown;
      if (typeof value === "function") {
        return (...args: unknown[]) =>
          (value as (...fnArgs: unknown[]) => unknown).apply(target, args);
      }
      return value;
    },
  });

  return { executor, calls };
}

describe("SiteFailoverRestoreApplier", () => {
  let dbClient: DatabaseClient;
  let sharedS3: SimulatedSharedS3Store;
  let sourceSim: InMemoryDockerSimulatorAdapter;
  let targetSim: InMemoryDockerSimulatorAdapter;
  let config: ControlPlaneRuntimeConfig;
  let tenantBackupKeys: TenantBackupKeysService;
  let edgeReconcilerMock: EdgeRouteReconcilerService;
  let sftpMock: SiteSftpService;

  let orgId: string;
  let sourceHostId: string;
  let targetHostId: string;
  let siteId: string;
  let serviceInstanceId: string;
  let s3TargetId: string;
  let backupId: string;
  let copyId: string;
  let snapshotId: string;
  let backupKeyVersion: number;

  let targetExecutor: DockerExecutorPort;
  let resolveHostExecutorSpy: ReturnType<typeof vi.fn>;

  function makeApplier(
    withTenantKeys = true,
    managedServices?: ManagedServicesService,
  ): SiteFailoverRestoreApplier {
    const nodeRouterMock = {
      resolveHostExecutor: resolveHostExecutorSpy,
      isTunnelConnected: () => true,
    } as unknown as NodeRouterService;

    const applier = new SiteFailoverRestoreApplier(
      dbClient,
      targetExecutor,
      config,
      nodeRouterMock,
      withTenantKeys ? tenantBackupKeys : undefined,
      sftpMock,
      edgeReconcilerMock,
      managedServices,
    );
    applier.pollMs = 0;
    applier.pollGiveUpMs = 50;
    applier.pollDeadlineMs = 5_000;
    return applier;
  }

  async function enqueueFailoverOp(overrides?: Partial<SiteFailoverRestoreOutboxPayload>) {
    const payload: SiteFailoverRestoreOutboxPayload = {
      siteId,
      organizationId: orgId,
      sourceHostId,
      targetHostId,
      backupId,
      copyId,
      backupTargetId: s3TargetId,
      snapshotId,
      backupKeyVersion,
      backupKeyOrganizationId: orgId,
      previousDesiredStatus: "running",
      expectedFencingEpoch: 2,
      ...overrides,
    };

    const enqueued = await enqueueOperationTransactional(dbClient.db, {
      organizationId: orgId,
      kind: "site.failover_restore",
      resourceType: "site",
      resourceId: siteId,
      targetHostId,
      lockKey: `site:${siteId}`,
      idempotencyKey: `${FAILOVER_RESTORE_IDEMPOTENCY_KEY_PREFIX}${sourceHostId}:2:${siteId}`,
      steps: SITE_FAILOVER_RESTORE_STEP_DEFS,
      outboxPayload: payload as unknown as Record<string, unknown>,
    });

    const op = await transitionOperation(dbClient.db, enqueued.operation.id, "processing");
    return { op, payload };
  }

  beforeEach(async () => {
    dbClient = createDatabaseClient({ mode: "pglite" });
    await dbClient.migrate();
    const db = dbClient.db;
    await ensureWordpressTemplate(db);

    config = makeConfig();
    sharedS3 = new SimulatedSharedS3Store();
    sourceSim = new InMemoryDockerSimulatorAdapter({ sharedS3Store: sharedS3 });
    targetSim = new InMemoryDockerSimulatorAdapter({ sharedS3Store: sharedS3 });
    tenantBackupKeys = new TenantBackupKeysService(dbClient, config);

    const installationId = `inst_${randomUUID().replace(/-/g, "")}`;
    orgId = `org_${randomUUID().replace(/-/g, "")}`;
    const actorId = `usr_${randomUUID().replace(/-/g, "")}`;
    const fdBId = `fd_${randomUUID().replace(/-/g, "")}`;
    const poolId = `pool_${randomUUID().replace(/-/g, "")}`;
    sourceHostId = `host_${randomUUID().replace(/-/g, "")}`;
    targetHostId = `host_${randomUUID().replace(/-/g, "")}`;

    await db.insert(platformInstallations).values({
      id: installationId,
      name: "Failover Restore Test",
      specVersion: "HCP-SPEC-002",
      phase: "phase-2",
    });
    await db.insert(users).values({
      id: actorId,
      email: "admin-fo@example.test",
      name: "Failover Admin",
      platformRole: "infrastructure_admin",
    });
    await db.insert(organizations).values({
      id: orgId,
      platformInstallationId: installationId,
      name: "Failover Org",
      slug: "failover-org",
      status: "active",
    });
    await db.insert(faultDomains).values({
      id: fdBId,
      clusterId: DEFAULT_CLUSTER_ID,
      name: "Zone B",
      slug: "zone-b-fo",
      providerLabel: "self-hosted",
    });
    await db.insert(nodePools).values({
      id: poolId,
      clusterId: DEFAULT_CLUSTER_ID,
      name: "Dedicated Pool",
      slug: "ded-pool-fo",
      isolationPolicy: "dedicated",
      status: "active",
    });
    await db.insert(hosts).values([
      {
        id: sourceHostId,
        platformInstallationId: installationId,
        name: "Dead Worker",
        hostname: "dead-worker.example.test",
        ipv4Address: "10.0.2.10",
        wireguardIp: "10.220.0.10",
        status: "ready",
        hostingMode: "dedicated",
        totalCpuMilli: 4000,
        totalMemoryBytes: "8589934592",
        totalStorageBytes: "107374182400",
        clusterId: DEFAULT_CLUSTER_ID,
        faultDomainId: DEFAULT_FAULT_DOMAIN_ID,
        nodePoolId: poolId,
        nodeRoles: ["worker"],
        transportMode: "remote-outbound",
        enrollmentStatus: "enrolled",
      },
      {
        id: targetHostId,
        platformInstallationId: installationId,
        name: "Surviving Worker",
        hostname: "surviving-worker.example.test",
        ipv4Address: "10.0.2.11",
        wireguardIp: "10.220.0.11",
        status: "ready",
        hostingMode: "dedicated",
        totalCpuMilli: 4000,
        totalMemoryBytes: "8589934592",
        totalStorageBytes: "107374182400",
        clusterId: DEFAULT_CLUSTER_ID,
        faultDomainId: fdBId,
        nodePoolId: poolId,
        nodeRoles: ["worker"],
        transportMode: "remote-outbound",
        enrollmentStatus: "enrolled",
      },
    ]);

    const { allocation: sourceAlloc } = await allocateHostTransactional(db, {
      hostId: sourceHostId,
      organizationId: orgId,
      hostingMode: "dedicated",
      actorId,
    });
    // Mark source host offline after allocation to simulate a dead worker host.
    await db.update(hosts).set({ status: "offline" }).where(eq(hosts.id, sourceHostId));
    const created = await createSiteTransactional(db, {
      organizationId: orgId,
      hostAllocationId: sourceAlloc.id,
      name: "Warm WP",
      slug: "warm-wp",
      initialDomain: "warm-wp.example.test",
      initialDomainStatus: "active",
      status: "maintenance",
      phpVersion: "8.3",
      siteType: WORDPRESS_SITE_TYPE.key,
      actorId,
    });
    siteId = created.site.id;

    await db.update(sites).set({ haTier: "warm-failover", fencingEpoch: 2 }).where(eq(sites.id, siteId));

    const dbSecret = await upsertEncryptedSecretTransactional(db, {
      organizationId: orgId,
      siteId,
      secretKey: "SITE_DB_PASSWORD",
      value: DB_PASSWORD,
      masterKey: MASTER_KEY,
      actorId,
    });
    await insertSiteDatabase(db, {
      id: `sdb_${randomUUID().replace(/-/g, "")}`,
      organizationId: orgId,
      siteId,
      dbName: "wp_failover",
      dbUser: "wp_failover",
      passwordSecretId: dbSecret.id,
    });

    const svc = await createServiceWithRevisionTransactional(db, {
      organizationId: orgId,
      siteId,
      serviceTemplateId: WORDPRESS_SITE_TYPE.templateId,
      name: "warm-wp-app",
      configuration: {
        image: "wordpress:6.7-php8.3-apache",
        internalPort: 80,
        exposeHttp: true,
      },
      secretRefs: { WORDPRESS_DB_PASSWORD: "SITE_DB_PASSWORD" },
      resourceLimits: { cpuMilli: 500, memoryBytes: "536870912" },
      actorId,
    });
    serviceInstanceId = svc.service.id;

    await allocateHostUpstreamPort(db, {
      hostId: sourceHostId,
      workloadKind: "site",
      workloadId: siteId,
      componentKey: "main",
      internalPort: 80,
    });

    const s3Target = await insertS3Target(db, MASTER_KEY, {
      name: "Off-node S3",
      endpoint: "https://s3.example.test",
      region: "eu-central-1",
      bucket: "ha-backups",
      prefix: "prod",
      accessKeyId: "AKIAFAILOVER",
      secretAccessKey: S3_CANARY_SECRET,
      customerSelectable: true,
      actorId,
    });
    s3TargetId = s3Target.id;

    const dispatchTarget = await resolveDispatchTarget(db, MASTER_KEY, s3TargetId);
    expect(dispatchTarget).not.toBeNull();

    // Seed source container & DB before taking the S3 snapshot that failover will restore onto target.
    await sourceSim.runSiteJob({
      jobId: "job_seed_fo_db",
      kind: "db.provision",
      siteId,
      organizationId: orgId,
      params: { dbName: "wp_failover", dbUser: "wp_failover" },
      resolvedSecrets: { HP_DB_PASSWORD: DB_PASSWORD },
    });
    const initialSpec = await buildApprovedServiceSpec(db, config, {
      organizationId: orgId,
      serviceInstanceId,
      targetHostId: sourceHostId,
      allocateUpstreamPort: false,
    });
    await sourceSim.deployService(initialSpec);

    const keyRec = await tenantBackupKeys.ensureAndResolveLatestTenantBackupKey(orgId);
    backupKeyVersion = keyRec.keyVersion;

    const seedJobId = `op_${randomUUID().replace(/-/g, "")}`;
    let seedRes = await sourceSim.backups({
      action: "start",
      jobId: seedJobId,
      siteId,
      serviceInstanceId,
      siteType: WORDPRESS_SITE_TYPE.key,
      target: dispatchTarget!,
      backupKeyOverride: keyRec.backupKey,
      repoKeyScope: { organizationId: orgId, keyVersion: keyRec.keyVersion },
    });
    while (seedRes.state === "running") {
      seedRes = await sourceSim.backups({ action: "status", jobId: seedJobId });
    }
    expect(seedRes.state).toBe("succeeded");
    snapshotId = seedRes.snapshot!.snapshotId;

    backupId = `bkp_${randomUUID().replace(/-/g, "")}`;
    copyId = `bcp_${randomUUID().replace(/-/g, "")}`;
    const now = new Date();
    await db.insert(siteBackups).values({
      id: backupId,
      siteId,
      kind: "warm_sync",
      status: "succeeded",
      startedAt: now,
      finishedAt: now,
    });
    await db.insert(siteBackupCopies).values({
      id: copyId,
      backupId,
      targetId: s3TargetId,
      priority: 1,
      required: true,
      jobId: `op_${randomUUID().replace(/-/g, "")}`,
      status: "succeeded",
      snapshotId,
      backupKeyVersion,
      backupKeyOrganizationId: orgId,
      startedAt: now,
      finishedAt: now,
    });

    edgeReconcilerMock = {
      reconcileSite: vi.fn(async () => undefined),
      reconcileHost: vi.fn(async () => undefined),
    } as unknown as EdgeRouteReconcilerService;
    sftpMock = {
      ensureApplied: vi.fn(async () => undefined),
    } as unknown as SiteSftpService;

    targetExecutor = targetSim;
    resolveHostExecutorSpy = vi.fn(async (hostId: string) => {
      if (hostId === sourceHostId) {
        throw new Error("BUG: failover restore must NEVER resolve or contact dead source host!");
      }
      return { hostId, isRemote: true, executor: targetExecutor };
    });
  });

  afterEach(async () => {
    await dbClient.close();
  });

  it("restores latest S3 copy onto surviving target without contacting source host, registers fencing lease, and releases dead source port", async () => {
    const rec = createRecordingTargetExecutor(targetSim);
    targetExecutor = rec.executor;

    const { op, payload } = await enqueueFailoverOp();
    await makeApplier().apply(op, payload);

    // Dead source host was NEVER resolved or contacted
    expect(resolveHostExecutorSpy).toHaveBeenCalledTimes(1);
    expect(resolveHostExecutorSpy).toHaveBeenCalledWith(targetHostId, { requireAvailable: true });

    // Target restored with versioned per-tenant key, provisioned DB, deployed, and registered fencing lease
    expect(rec.calls.backups.some((r) => r.action === "siteState")).toBe(true);
    expect(rec.calls.runSiteJob.some((j) => j.kind === "db.provision")).toBe(true);
    const restoreReq = rec.calls.backups.find((r) => r.action === "restore") as
      | Extract<BackupsIpcRequest, { action: "restore" }>
      | undefined;
    expect(restoreReq?.snapshotId).toBe(snapshotId);
    expect(restoreReq?.backupKeyOverride).toBeTruthy();
    expect(restoreReq?.repoKeyScope).toEqual({ organizationId: orgId, keyVersion: 1 });
    expect(rec.calls.deployService).toEqual([serviceInstanceId]);
    expect(rec.calls.registerFencingLease).toHaveLength(1);
    expect(rec.calls.registerFencingLease[0]?.workloadId).toBe(`site:${siteId}`);
    expect(rec.calls.registerFencingLease[0]?.replicaId).toBe(`site:${siteId}:${targetHostId}`);
    expect(rec.calls.registerFencingLease[0]?.fencingEpoch).toBe(3);
    expect(rec.calls.registerFencingLease[0]?.leaseTtlMs).toBe(DEFAULT_FENCING_LEASE_TTL_MS);

    // DB state cut over atomically to target host with status ready and bumped fencingEpoch
    const [updatedSite] = await dbClient.db.select().from(sites).where(eq(sites.id, siteId));
    const [newAlloc] = await dbClient.db
      .select()
      .from(hostAllocations)
      .where(eq(hostAllocations.id, updatedSite!.hostAllocationId));
    expect(newAlloc?.hostId).toBe(targetHostId);
    expect(updatedSite?.status).toBe("ready");
    expect(Number(updatedSite?.fencingEpoch)).toBe(3);

    // Dead source DB upstream port released without RPC
    const deadPorts = await dbClient.db
      .select()
      .from(hostUpstreamPorts)
      .where(
        and(
          eq(hostUpstreamPorts.workloadKind, "site"),
          eq(hostUpstreamPorts.workloadId, siteId),
          eq(hostUpstreamPorts.hostId, sourceHostId),
        ),
      );
    expect(deadPorts).toHaveLength(0);

    // SFTP & Edge reconcilers invoked
    expect(sftpMock.ensureApplied).toHaveBeenCalledWith(true, targetHostId);
    expect(edgeReconcilerMock.reconcileSite).toHaveBeenCalledWith(siteId);
    expect(edgeReconcilerMock.reconcileHost).toHaveBeenCalledWith(sourceHostId);
    expect(edgeReconcilerMock.reconcileHost).toHaveBeenCalledWith(targetHostId);

    // Operation settled succeeded & audit row contains zero secrets
    const [opAfter] = await dbClient.db.select().from(operations).where(eq(operations.id, op.id));
    expect(opAfter?.status).toBe("succeeded");
    const audits = await dbClient.db
      .select()
      .from(auditEvents)
      .where(eq(auditEvents.action, "admin.site.failover_restore.finished"));
    expect(audits).toHaveLength(1);
    expect(JSON.stringify(audits[0])).not.toContain(S3_CANARY_SECRET);
  });

  it("cleans up target artifacts and degrades site on pre-cutover failure without leaving site in maintenance", async () => {
    const rec = createRecordingTargetExecutor(targetSim, {
      onBackups: (req) => {
        if (req.action === "restore") {
          return {
            jobId: req.jobId,
            state: "failed",
            failure: { code: "unknown", message: "corrupted snapshot" },
          };
        }
        return undefined;
      },
      onDeleteService: () => {
        throw new Error("partial cleanup failure should not block remaining cleanup");
      },
    });
    targetExecutor = rec.executor;

    const { op, payload } = await enqueueFailoverOp();
    await expect(makeApplier().apply(op, payload)).rejects.toThrow(ControlPlaneError);

    expect(rec.calls.deleteService).toContain(serviceInstanceId);
    expect(rec.calls.runSiteJob.some((j) => j.kind === "db.drop")).toBe(true);
    expect(rec.calls.purgeSite).toContain(siteId);

    const [siteAfter] = await dbClient.db.select().from(sites).where(eq(sites.id, siteId));
    expect(siteAfter?.status).toBe("degraded");
    const [allocAfter] = await dbClient.db
      .select()
      .from(hostAllocations)
      .where(eq(hostAllocations.id, siteAfter!.hostAllocationId));
    expect(allocAfter?.hostId).toBe(sourceHostId);

    const [opAfter] = await dbClient.db.select().from(operations).where(eq(operations.id, op.id));
    expect(opAfter?.status).toBe("failed");

    const audits = await dbClient.db
      .select()
      .from(auditEvents)
      .where(eq(auditEvents.action, "admin.site.failover_restore.failed"));
    expect(audits).toHaveLength(1);
  });

  it("throws OPERATION_AMBIGUOUS on post-cutover failure and never marks committed failover failed", async () => {
    const rec = createRecordingTargetExecutor(targetSim, {
      onGetObservedState: () => {
        throw new Error("transient executor error right after cutover");
      },
    });
    targetExecutor = rec.executor;

    const { op, payload } = await enqueueFailoverOp();
    await expect(makeApplier().apply(op, payload)).rejects.toMatchObject({
      code: "OPERATION_AMBIGUOUS",
    });

    const [siteAfter] = await dbClient.db.select().from(sites).where(eq(sites.id, siteId));
    expect(siteAfter?.status).toBe("ready");
    const [allocAfter] = await dbClient.db
      .select()
      .from(hostAllocations)
      .where(eq(hostAllocations.id, siteAfter!.hostAllocationId));
    expect(allocAfter?.hostId).toBe(targetHostId);

    const [opAfter] = await dbClient.db.select().from(operations).where(eq(operations.id, op.id));
    expect(opAfter?.status).toBe("processing");
  });

  it("recover() settles committed failover and returns unconfirmed otherwise", async () => {
    const { op, payload } = await enqueueFailoverOp();
    const applier = makeApplier();

    // Still on dead source host -> unconfirmed
    expect(await applier.recover(op, payload)).toBe("unconfirmed");
    const [siteUnconfirmed] = await dbClient.db.select().from(sites).where(eq(sites.id, siteId));
    expect(siteUnconfirmed?.status).toBe("maintenance");

    // Simulate cutover already committed to target host while still in maintenance
    const { allocation: targetAlloc } = await allocateHostTransactional(dbClient.db, {
      hostId: targetHostId,
      organizationId: orgId,
      hostingMode: "dedicated",
    });
    await dbClient.db
      .update(sites)
      .set({ hostAllocationId: targetAlloc.id, status: "maintenance" })
      .where(eq(sites.id, siteId));

    expect(await applier.recover(op, payload)).toBe("settled");

    const [siteSettled] = await dbClient.db.select().from(sites).where(eq(sites.id, siteId));
    expect(siteSettled?.status).toBe("ready");
    const [opSettled] = await dbClient.db.select().from(operations).where(eq(operations.id, op.id));
    expect(opSettled?.status).toBe("succeeded");

    const deadPorts = await dbClient.db
      .select()
      .from(hostUpstreamPorts)
      .where(
        and(
          eq(hostUpstreamPorts.workloadKind, "site"),
          eq(hostUpstreamPorts.workloadId, siteId),
          eq(hostUpstreamPorts.hostId, sourceHostId),
        ),
      );
    expect(deadPorts).toHaveLength(0);
    expect(sftpMock.ensureApplied).toHaveBeenCalledWith(true, targetHostId);
    expect(edgeReconcilerMock.reconcileSite).toHaveBeenCalledWith(siteId);
  });

  it("skips local db.provision and databasePasswordJob and merges external envSecrets transiently", async () => {
    const externalPassword = "ext-db-canary-password-DO-NOT-PERSIST";
    const managedServicesMock = {
      resolveSiteBoundServiceEnv: vi.fn(async () => ({
        hasExternalDatabase: true,
        externalDbHost: "ext-db.example.test:3306",
        envSecrets: {
          WORDPRESS_DB_HOST: "ext-db.example.test:3306",
          WORDPRESS_DB_PASSWORD: externalPassword,
        },
      })),
    } as unknown as ManagedServicesService;

    const rec = createRecordingTargetExecutor(targetSim);
    targetExecutor = rec.executor;

    const { op, payload } = await enqueueFailoverOp();
    await makeApplier(true, managedServicesMock).apply(op, payload);

    expect(rec.calls.runSiteJob.some((j) => j.kind === "db.provision")).toBe(false);
    expect(rec.calls.runSiteJob.some((j) => j.kind === "wordpress.settle")).toBe(false);
    expect(rec.calls.deployedSpecs[0]?.resolvedSecrets?.WORDPRESS_DB_PASSWORD).toBe(externalPassword);
    expect(rec.calls.deployedSpecs[0]?.resolvedSecrets?.WORDPRESS_DB_HOST).toBe("ext-db.example.test:3306");

    const audits = await dbClient.db
      .select()
      .from(auditEvents)
      .where(eq(auditEvents.action, "admin.site.failover_restore.finished"));
    expect(JSON.stringify(audits)).not.toContain(externalPassword);
  });

  it("does not register a fencing lease when previousDesiredStatus is stopped", async () => {
    const rec = createRecordingTargetExecutor(targetSim);
    targetExecutor = rec.executor;
    const { op, payload } = await enqueueFailoverOp({
      previousDesiredStatus: "stopped",
      expectedFencingEpoch: 2,
    });
    await makeApplier().apply(op, payload);
    expect(rec.calls.deployService).toHaveLength(0);
    expect(rec.calls.registerFencingLease).toHaveLength(0);
  });

  it("fails closed when copy requires tenant backup key but TenantBackupKeysService is unavailable", async () => {
    const { op, payload } = await enqueueFailoverOp();
    await expect(makeApplier(false).apply(op, payload)).rejects.toMatchObject({
      code: "INTERNAL_ERROR",
    });

    const [siteAfter] = await dbClient.db.select().from(sites).where(eq(sites.id, siteId));
    expect(siteAfter?.status).toBe("degraded");
  });
});
