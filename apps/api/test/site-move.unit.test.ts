import { randomUUID } from "node:crypto";
import {
  WORDPRESS_SITE_TYPE,
  type BackupsIpcRequest,
  type FencingLeaseRegisterIpcRequest,
} from "@hosting-panel/contracts";
import {
  DEFAULT_CLUSTER_ID,
  DEFAULT_FAULT_DOMAIN_ID,
  allocateHostTransactional,
  and,
  auditEvents,
  clusters,
  createDatabaseClient,
  createServiceWithRevisionTransactional,
  createSiteTransactional,
  ensureWordpressTemplate,
  eq,
  faultDomains,
  hostAllocations,
  hosts,
  insertLocalTarget,
  insertS3Target,
  insertSiteDatabase,
  nodePools,
  operations,
  operationSteps,
  organizations,
  platformInstallations,
  siteBackupCopies,
  siteBackups,
  sites,
  transitionOperation,
  upsertEncryptedSecretTransactional,
  users,
  type DatabaseClient,
  type HostingPanelDatabase,
} from "@hosting-panel/database";
import {
  InMemoryDockerSimulatorAdapter,
  SimulatedSharedS3Store,
} from "@hosting-panel/docker-executor";
import type { DockerExecutorPort, SiteJobRequest } from "@hosting-panel/executor-contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ControlPlaneError } from "../src/common/control-plane.error.js";
import { unlockOperationBreakGlass } from "../src/runtime/operation-unlock-settle.js";
import { buildApprovedServiceSpec } from "../src/runtime/service-spec.js";
import type { EdgeRouteReconcilerService } from "../src/edge/edge-route-reconciler.service.js";
import { DEFAULT_FENCING_LEASE_TTL_MS } from "../src/ha/ha-helpers.js";
import type { ManagedServicesService } from "../src/ha/managed-services.service.js";
import { TenantBackupKeysService } from "../src/ha/tenant-backup-keys.service.js";
import type { NodeRouterService } from "../src/nodes/node-router.service.js";
import { SiteHaService, type SiteMoveOutboxPayload } from "../src/sites/site-ha.service.js";
import { SiteMoveApplier } from "../src/sites/site-move-applier.js";
import type { SiteSftpService } from "../src/sites/site-sftp.service.js";
import type { ControlPlaneRuntimeConfig } from "../src/tokens.js";

const MASTER_KEY = Buffer.alloc(32, 42);
const DB_PASSWORD = "a1".repeat(32);
const S3_CANARY_SECRET = "canary-site-move-s3-secret-DO-NOT-LEAK-77";

function makeConfig(): ControlPlaneRuntimeConfig {
  return {
    secretsMasterKey: MASTER_KEY,
    runtimeBackend: "linux-systemd",
  } as unknown as ControlPlaneRuntimeConfig;
}

interface CallLog {
  stopService: string[];
  restartService: string[];
  restartSecrets: Array<Readonly<Record<string, string>> | undefined>;
  deployService: string[];
  deployedSpecs: Parameters<DockerExecutorPort["deployService"]>[0][];
  deleteService: string[];
  purgeSite: string[];
  siteDatabases: string[];
  runSiteJob: SiteJobRequest[];
  backups: BackupsIpcRequest[];
  registerFencingLease: FencingLeaseRegisterIpcRequest[];
  releaseFencingLease: string[];
}

function createRecordingExecutor(
  sim: InMemoryDockerSimulatorAdapter,
  overrides?: {
    onBackups?: (req: BackupsIpcRequest) => Promise<unknown> | unknown;
    onDeployService?: () => Promise<void> | void;
    onPurgeSite?: () => Promise<void> | void;
    onDeleteService?: () => Promise<void> | void;
    onStopService?: () => Promise<void> | void;
    onRestartService?: () => Promise<void> | void;
    onGetObservedState?: () => Promise<void> | void;
  },
): { executor: DockerExecutorPort; calls: CallLog } {
  const calls: CallLog = {
    stopService: [],
    restartService: [],
    restartSecrets: [],
    deployService: [],
    deployedSpecs: [],
    deleteService: [],
    purgeSite: [],
    siteDatabases: [],
    runSiteJob: [],
    backups: [],
    registerFencingLease: [],
    releaseFencingLease: [],
  };

  const executor = new Proxy<DockerExecutorPort>(sim, {
    get(target, prop) {
      if (prop === "stopService") {
        return async (serviceInstanceId: string) => {
          calls.stopService.push(serviceInstanceId);
          await overrides?.onStopService?.();
          return target.stopService(serviceInstanceId);
        };
      }
      if (prop === "restartService") {
        return async (serviceInstanceId: string, secrets?: Readonly<Record<string, string>>) => {
          calls.restartService.push(serviceInstanceId);
          calls.restartSecrets.push(secrets);
          await overrides?.onRestartService?.();
          return target.restartService(serviceInstanceId, secrets);
        };
      }
      if (prop === "deployService") {
        return async (spec: Parameters<DockerExecutorPort["deployService"]>[0]) => {
          calls.deployService.push(spec.serviceInstanceId);
          calls.deployedSpecs.push(spec);
          await overrides?.onDeployService?.();
          return target.deployService(spec);
        };
      }
      if (prop === "registerFencingLease") {
        return async (req: FencingLeaseRegisterIpcRequest) => {
          calls.registerFencingLease.push(req);
          return target.registerFencingLease!(req);
        };
      }
      if (prop === "releaseFencingLease") {
        return async (workloadId: string) => {
          calls.releaseFencingLease.push(workloadId);
          return target.releaseFencingLease!(workloadId);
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
          await overrides?.onPurgeSite?.();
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

describe("SiteHaService & SiteMoveApplier", () => {
  let dbClient: DatabaseClient;
  let sharedS3: SimulatedSharedS3Store;
  let sourceSim: InMemoryDockerSimulatorAdapter;
  let targetSim: InMemoryDockerSimulatorAdapter;

  let installationId: string;
  let orgId: string;
  let otherOrgId: string;
  let actorId: string;
  let fdAId: string;
  let fdBId: string;
  let fdS3Id: string;
  let poolId: string;
  let sourceHostId: string;
  let targetHostId: string;
  let sourceAllocId: string;
  let siteId: string;
  let serviceInstanceId: string;
  let s3DistinctTargetId: string;
  let s3SameFdTargetId: string;
  let localTargetId: string;

  let tunnelState: Record<string, boolean>;
  let executorsByHost: Map<string, DockerExecutorPort>;
  let nodeRouterMock: NodeRouterService;
  let edgeReconcilerMock: EdgeRouteReconcilerService;
  let sftpMock: SiteSftpService;
  let tenantBackupKeys: TenantBackupKeysService;
  let haService: SiteHaService;
  let config: ControlPlaneRuntimeConfig;

  beforeEach(async () => {
    dbClient = createDatabaseClient({ mode: "pglite" });
    await dbClient.migrate();
    const db = dbClient.db;
    await ensureWordpressTemplate(db);

    config = makeConfig();
    sharedS3 = new SimulatedSharedS3Store();
    sourceSim = new InMemoryDockerSimulatorAdapter({ sharedS3Store: sharedS3 });
    targetSim = new InMemoryDockerSimulatorAdapter({ sharedS3Store: sharedS3 });

    installationId = `inst_${randomUUID().replace(/-/g, "")}`;
    orgId = `org_${randomUUID().replace(/-/g, "")}`;
    otherOrgId = `org_${randomUUID().replace(/-/g, "")}`;
    actorId = `usr_${randomUUID().replace(/-/g, "")}`;
    fdAId = DEFAULT_FAULT_DOMAIN_ID;
    fdBId = `fd_${randomUUID().replace(/-/g, "")}`;
    fdS3Id = `fd_${randomUUID().replace(/-/g, "")}`;
    poolId = `pool_${randomUUID().replace(/-/g, "")}`;
    sourceHostId = `host_${randomUUID().replace(/-/g, "")}`;
    targetHostId = `host_${randomUUID().replace(/-/g, "")}`;

    await db.insert(platformInstallations).values({
      id: installationId,
      name: "Site Move Unit Test",
      specVersion: "HCP-SPEC-002",
      phase: "phase-2",
    });

    await db.insert(users).values({
      id: actorId,
      email: "admin@example.test",
      name: "Admin User",
      platformRole: "infrastructure_admin",
    });

    await db.insert(organizations).values([
      {
        id: orgId,
        platformInstallationId: installationId,
        name: "Acme Org",
        slug: "acme-org",
        status: "active",
      },
      {
        id: otherOrgId,
        platformInstallationId: installationId,
        name: "Other Org",
        slug: "other-org",
        status: "active",
      },
    ]);

    await db.insert(faultDomains).values([
      {
        id: fdBId,
        clusterId: DEFAULT_CLUSTER_ID,
        name: "Zone B",
        slug: "zone-b",
        providerLabel: "self-hosted",
      },
      {
        id: fdS3Id,
        clusterId: DEFAULT_CLUSTER_ID,
        name: "Object Storage Zone",
        slug: "zone-s3",
        providerLabel: "s3",
      },
    ]);

    await db.insert(nodePools).values({
      id: poolId,
      clusterId: DEFAULT_CLUSTER_ID,
      name: "Dedicated Pool",
      slug: "dedicated-pool",
      isolationPolicy: "dedicated",
      status: "active",
    });

    await db.insert(hosts).values([
      {
        id: sourceHostId,
        platformInstallationId: installationId,
        name: "Worker A",
        hostname: "worker-a.example.test",
        ipv4Address: "10.0.1.10",
        status: "ready",
        hostingMode: "dedicated",
        totalCpuMilli: 4000,
        totalMemoryBytes: "8589934592",
        totalStorageBytes: "107374182400",
        clusterId: DEFAULT_CLUSTER_ID,
        faultDomainId: fdAId,
        nodePoolId: poolId,
        nodeRoles: ["worker"],
        transportMode: "remote-outbound",
        enrollmentStatus: "enrolled",
      },
      {
        id: targetHostId,
        platformInstallationId: installationId,
        name: "Worker B",
        hostname: "worker-b.example.test",
        ipv4Address: "10.0.1.11",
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

    const { allocation } = await allocateHostTransactional(db, {
      hostId: sourceHostId,
      organizationId: orgId,
      hostingMode: "dedicated",
      actorId,
    });
    sourceAllocId = allocation.id;

    const created = await createSiteTransactional(db, {
      organizationId: orgId,
      hostAllocationId: sourceAllocId,
      name: "Demo WordPress",
      slug: "demo-wp",
      initialDomain: "demo-wp.example.test",
      initialDomainStatus: "active",
      status: "ready",
      phpVersion: "8.3",
      siteType: WORDPRESS_SITE_TYPE.key,
      actorId,
    });
    siteId = created.site.id;

    const svc = await createServiceWithRevisionTransactional(db, {
      siteId,
      organizationId: orgId,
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
      actorId,
    });
    serviceInstanceId = svc.service.id;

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
      dbName: "wp_demo",
      dbUser: "wp_demo",
      passwordSecretId: dbSecret.id,
    });

    const distinctS3 = await insertS3Target(db, MASTER_KEY, {
      name: "Offsite S3",
      endpoint: "https://s3.offsite.example.test",
      region: "eu-central-1",
      bucket: "offsite-bucket",
      prefix: "sites",
      accessKeyId: "AKIAOFFSITE001",
      secretAccessKey: S3_CANARY_SECRET,
      customerSelectable: true,
      faultDomainId: fdS3Id,
      actorId,
    });
    s3DistinctTargetId = distinctS3.id;

    const sameFdS3 = await insertS3Target(db, MASTER_KEY, {
      name: "Same-FD S3",
      endpoint: "https://s3.samefd.example.test",
      region: "eu-central-1",
      bucket: "samefd-bucket",
      prefix: "sites",
      accessKeyId: "AKIASAMEFD001",
      secretAccessKey: S3_CANARY_SECRET,
      customerSelectable: false,
      faultDomainId: fdAId,
      actorId,
    });
    s3SameFdTargetId = sameFdS3.id;

    const localTgt = await insertLocalTarget(db, {
      name: "Local Disk",
      customerSelectable: false,
      faultDomainId: fdS3Id,
      actorId,
    });
    localTargetId = localTgt.id;

    // Seed source container + DB so backups/stop/restart/delete act on live simulator state.
    await sourceSim.runSiteJob({
      jobId: "job_seed_db",
      kind: "db.provision",
      siteId,
      organizationId: orgId,
      params: { dbName: "wp_demo", dbUser: "wp_demo" },
      resolvedSecrets: { HP_DB_PASSWORD: DB_PASSWORD },
    });
    const initialSpec = await buildApprovedServiceSpec(db, config, {
      organizationId: orgId,
      serviceInstanceId,
      targetHostId: sourceHostId,
    });
    await sourceSim.deployService(initialSpec);

    tunnelState = {
      [sourceHostId]: true,
      [targetHostId]: true,
    };

    executorsByHost = new Map<string, DockerExecutorPort>([
      [sourceHostId, sourceSim],
      [targetHostId, targetSim],
    ]);

    nodeRouterMock = {
      isTunnelConnected: vi.fn((hostId: string) => tunnelState[hostId] ?? false),
      resolveHostExecutor: vi.fn(async (hostId: string) => ({
        hostId,
        isRemote: true,
        executor: executorsByHost.get(hostId) ?? sourceSim,
      })),
    } as unknown as NodeRouterService;

    edgeReconcilerMock = {
      reconcileSite: vi.fn(async () => null),
      reconcileHost: vi.fn(async () => null),
    } as unknown as EdgeRouteReconcilerService;

    sftpMock = {
      ensureApplied: vi.fn(async () => undefined),
    } as unknown as SiteSftpService;

    tenantBackupKeys = new TenantBackupKeysService(dbClient, config);
    haService = new SiteHaService(dbClient, nodeRouterMock);
  });

  afterEach(async () => {
    await dbClient.close();
  });

  function makeApplier(managedServices?: ManagedServicesService): SiteMoveApplier {
    const applier = new SiteMoveApplier(
      dbClient,
      sourceSim,
      config,
      nodeRouterMock,
      tenantBackupKeys,
      sftpMock,
      edgeReconcilerMock,
      managedServices,
    );
    applier.pollMs = 0;
    return applier;
  }

  async function expectControlPlaneError(
    promise: Promise<unknown>,
    expectedCode: string,
    expectedReason?: string,
  ): Promise<void> {
    let caught: unknown;
    try {
      await promise;
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(ControlPlaneError);
    const cpErr = caught as ControlPlaneError;
    expect(cpErr.code).toBe(expectedCode);
    if (expectedReason) {
      expect(cpErr.details?.some((d) => d.reason === expectedReason)).toBe(true);
    }
  }

  it("configureSiteAvailability accepts valid warm-failover, rejects policy violations, and reverts to single", async () => {
    const initial = await haService.getSiteAvailability(siteId);
    expect(initial.haTier).toBe("single");
    expect(initial.healthyWorkerCount).toBe(2);
    expect(initial.eligibleTargetHosts.map((h) => h.hostId)).toEqual([targetHostId]);
    expect(initial.eligibleS3Targets.find((t) => t.id === s3DistinctTargetId)?.distinctFaultDomain).toBe(true);
    expect(initial.eligibleS3Targets.find((t) => t.id === s3SameFdTargetId)?.distinctFaultDomain).toBe(false);

    // Valid warm-failover
    const enabled = await haService.configureSiteAvailability(
      siteId,
      {
        haTier: "warm-failover",
        warmFailoverTargetId: s3DistinctTargetId,
        warmFailoverIntervalMinutes: 60,
        nodePoolId: poolId,
      },
      actorId,
    );
    expect(enabled.haTier).toBe("warm-failover");
    expect(enabled.warmFailoverTargetId).toBe(s3DistinctTargetId);
    expect(enabled.warmFailoverTargetName).toBe("Offsite S3");
    expect(enabled.warmFailoverIntervalMinutes).toBe(60);

    // Same fault domain S3 rejected
    await expectControlPlaneError(
      haService.configureSiteAvailability(
        siteId,
        {
          haTier: "warm-failover",
          warmFailoverTargetId: s3SameFdTargetId,
          warmFailoverIntervalMinutes: 60,
        },
        actorId,
      ),
      "HOST_POLICY_DENIED",
      "warm_failover_same_fault_domain",
    );

    // Local target rejected
    await expectControlPlaneError(
      haService.configureSiteAvailability(
        siteId,
        {
          haTier: "warm-failover",
          warmFailoverTargetId: localTargetId,
          warmFailoverIntervalMinutes: 60,
        },
        actorId,
      ),
      "HOST_POLICY_DENIED",
      "warm_failover_s3_target_required",
    );

    // Invalid interval rejected
    await expectControlPlaneError(
      haService.configureSiteAvailability(
        siteId,
        {
          haTier: "warm-failover",
          warmFailoverTargetId: s3DistinctTargetId,
          warmFailoverIntervalMinutes: 7,
        },
        actorId,
      ),
      "VALIDATION_ERROR",
    );

    // active-active rejected
    await expectControlPlaneError(
      haService.configureSiteAvailability(
        siteId,
        {
          haTier: "active-active",
        },
        actorId,
      ),
      "VALIDATION_ERROR",
    );

    // <2 healthy workers rejected
    await dbClient.db
      .update(hosts)
      .set({ status: "draining" })
      .where(eq(hosts.id, targetHostId));
    await expectControlPlaneError(
      haService.configureSiteAvailability(
        siteId,
        {
          haTier: "warm-failover",
          warmFailoverTargetId: s3DistinctTargetId,
          warmFailoverIntervalMinutes: 60,
        },
        actorId,
      ),
      "HOST_POLICY_DENIED",
      "warm_failover_insufficient_healthy_nodes",
    );

    // Revert to single clears target & interval
    const reverted = await haService.configureSiteAvailability(
      siteId,
      { haTier: "single" },
      actorId,
    );
    expect(reverted.haTier).toBe("single");
    expect(reverted.warmFailoverTargetId).toBeNull();
    expect(reverted.warmFailoverIntervalMinutes).toBeNull();

    const audits = await dbClient.db
      .select({ action: auditEvents.action })
      .from(auditEvents)
      .where(
        and(
          eq(auditEvents.targetId, siteId),
          eq(auditEvents.action, "admin.site.availability.updated"),
        ),
      );
    expect(audits).toHaveLength(2);
  });

  it("enqueueMoveSite enforces idempotency, target eligibility, S3 requirement, and allows draining source", async () => {
    // Reject same-host move
    await expectControlPlaneError(
      haService.enqueueMoveSite(
        siteId,
        { targetHostId: sourceHostId, backupTargetId: s3DistinctTargetId },
        actorId,
        "idem-same-host",
      ),
      "VALIDATION_ERROR",
      "same_host",
    );

    // Reject offline target tunnel
    tunnelState[targetHostId] = false;
    await expectControlPlaneError(
      haService.enqueueMoveSite(
        siteId,
        { targetHostId, backupTargetId: s3DistinctTargetId },
        actorId,
        "idem-offline-target",
      ),
      "NODE_TUNNEL_OFFLINE",
    );
    tunnelState[targetHostId] = true;

    // Reject non-S3 target
    await expectControlPlaneError(
      haService.enqueueMoveSite(
        siteId,
        { targetHostId, backupTargetId: localTargetId },
        actorId,
        "idem-local-target",
      ),
      "VALIDATION_ERROR",
      "site_move_requires_s3",
    );

    // Reject missing S3 target when multiple enabled S3 targets exist and none is configured on the site
    await expectControlPlaneError(
      haService.enqueueMoveSite(siteId, { targetHostId }, actorId, "idem-missing-s3"),
      "VALIDATION_ERROR",
      "site_move_requires_s3",
    );

    // Allow moving OFF a draining source host
    await dbClient.db
      .update(hosts)
      .set({ status: "draining" })
      .where(eq(hosts.id, sourceHostId));

    const accepted = await haService.enqueueMoveSite(
      siteId,
      { targetHostId, backupTargetId: s3DistinctTargetId },
      actorId,
      "idem-move-1",
    );
    expect(accepted.status).toBe("queued");
    expect(accepted.sourceHostId).toBe(sourceHostId);
    expect(accepted.targetHostId).toBe(targetHostId);
    expect(accepted.backupTargetId).toBe(s3DistinctTargetId);

    // Idempotency replay returns same operation even if target tunnel subsequently goes offline
    tunnelState[targetHostId] = false;
    const replayed = await haService.enqueueMoveSite(
      siteId,
      { targetHostId, backupTargetId: s3DistinctTargetId },
      actorId,
      "idem-move-1",
    );
    expect(replayed.operationId).toBe(accepted.operationId);

    // Same key with different payload throws IDEMPOTENCY_CONFLICT
    await expectControlPlaneError(
      haService.enqueueMoveSite(
        siteId,
        { targetHostId, backupTargetId: s3SameFdTargetId },
        actorId,
        "idem-move-1",
      ),
      "IDEMPOTENCY_CONFLICT",
    );

    // Site transitioned to maintenance
    const [siteRow] = await dbClient.db
      .select({ status: sites.status })
      .from(sites)
      .where(eq(sites.id, siteId));
    expect(siteRow?.status).toBe("maintenance");
  });

  it("SiteMoveApplier.apply executes full happy path with warm_sync snapshot, per-tenant key, cutover, and source purge", async () => {
    const sourceRec = createRecordingExecutor(sourceSim);
    const targetRec = createRecordingExecutor(targetSim);
    executorsByHost.set(sourceHostId, sourceRec.executor);
    executorsByHost.set(targetHostId, targetRec.executor);

    const accepted = await haService.enqueueMoveSite(
      siteId,
      { targetHostId, backupTargetId: s3DistinctTargetId },
      actorId,
      "idem-happy-move",
    );

    const op = await transitionOperation(
      dbClient.db,
      accepted.operationId,
      "processing",
    );
    const payload: SiteMoveOutboxPayload = {
      siteId,
      organizationId: orgId,
      sourceHostId,
      targetHostId,
      backupTargetId: s3DistinctTargetId,
      previousSiteStatus: "ready",
      previousDesiredStatus: "running",
      actorId,
    };

    const applier = makeApplier();
    await applier.apply(op, payload);

    // Source frozen, snapshot taken with per-tenant key, source purged
    expect(sourceRec.calls.stopService).toEqual([serviceInstanceId]);
    const startReq = sourceRec.calls.backups.find((r) => r.action === "start") as
      | Extract<BackupsIpcRequest, { action: "start" }>
      | undefined;
    expect(startReq).toBeDefined();
    expect(startReq?.backupKeyOverride).toBeTruthy();
    expect(startReq?.repoKeyScope).toEqual({ organizationId: orgId, keyVersion: 1 });
    expect(sourceRec.calls.deleteService).toContain(serviceInstanceId);
    expect(sourceRec.calls.purgeSite).toContain(siteId);

    // Target provisioned DB, restored with same key, started
    expect(targetRec.calls.runSiteJob.some((j) => j.kind === "db.provision")).toBe(true);
    const restoreReq = targetRec.calls.backups.find((r) => r.action === "restore") as
      | Extract<BackupsIpcRequest, { action: "restore" }>
      | undefined;
    expect(restoreReq?.repoKeyScope).toEqual({ organizationId: orgId, keyVersion: 1 });
    expect(targetRec.calls.deployService).toEqual([serviceInstanceId]);

    // DB state updated: hostAllocation moved, fencingEpoch bumped, status ready, lastWarmSyncAt set
    const [updatedSite] = await dbClient.db.select().from(sites).where(eq(sites.id, siteId));
    const [newAlloc] = await dbClient.db
      .select()
      .from(hostAllocations)
      .where(eq(hostAllocations.id, updatedSite!.hostAllocationId));
    expect(newAlloc?.hostId).toBe(targetHostId);
    expect(Number(updatedSite?.fencingEpoch)).toBe(2);
    expect(updatedSite?.status).toBe("ready");
    expect(updatedSite?.lastWarmSyncAt).not.toBeNull();

    // Backup row is warm_sync linked to op.id and copy holds key metadata
    const [bkpRow] = await dbClient.db
      .select()
      .from(siteBackups)
      .where(eq(siteBackups.siteId, siteId));
    expect(bkpRow?.kind).toBe("warm_sync");
    expect(bkpRow?.operationId).toBe(accepted.operationId);
    expect(bkpRow?.status).toBe("succeeded");
    const [copyRow] = await dbClient.db
      .select()
      .from(siteBackupCopies)
      .where(eq(siteBackupCopies.backupId, bkpRow!.id));
    expect(copyRow?.backupKeyVersion).toBe(1);
    expect(copyRow?.backupKeyOrganizationId).toBe(orgId);

    // Edge reconciler & SFTP called
    expect(edgeReconcilerMock.reconcileSite).toHaveBeenCalledWith(siteId);
    expect(sftpMock.ensureApplied).toHaveBeenCalledWith(true, targetHostId);
    expect(sftpMock.ensureApplied).toHaveBeenCalledWith(true, sourceHostId);

    // Operation succeeded and audit contains oldHostPurged: true (and never leaks secret)
    const [finalOp] = await dbClient.db
      .select()
      .from(operations)
      .where(eq(operations.id, accepted.operationId));
    expect(finalOp?.status).toBe("succeeded");

    const finishedAudits = await dbClient.db
      .select()
      .from(auditEvents)
      .where(
        and(
          eq(auditEvents.targetId, siteId),
          eq(auditEvents.action, "admin.site.move.finished"),
        ),
      );
    expect(finishedAudits).toHaveLength(1);
    expect(finishedAudits[0]?.details).toMatchObject({
      sourceHostId,
      targetHostId,
      oldHostPurged: true,
    });
    expect(JSON.stringify(finishedAudits[0]?.details)).not.toContain(S3_CANARY_SECRET);
  });

  it("SiteMoveApplier.apply rolls back cleanly when deployService fails before cutover", async () => {
    const externalPassword = "rollback-ext-db-canary-DO-NOT-PERSIST";
    const managedServicesMock = {
      resolveSiteBoundServiceEnv: vi.fn(async () => ({
        hasExternalDatabase: true,
        externalDbHost: "ext-rollback-db.example.test:3306",
        envSecrets: {
          WORDPRESS_DB_HOST: "ext-rollback-db.example.test:3306",
          WORDPRESS_DB_PASSWORD: externalPassword,
        },
      })),
    } as unknown as ManagedServicesService;

    const sourceRec = createRecordingExecutor(sourceSim);
    const targetRec = createRecordingExecutor(targetSim, {
      onDeployService: () => {
        throw new ControlPlaneError("DOCKER_ENGINE_UNAVAILABLE", "Target disk full");
      },
    });
    executorsByHost.set(sourceHostId, sourceRec.executor);
    executorsByHost.set(targetHostId, targetRec.executor);

    const accepted = await haService.enqueueMoveSite(
      siteId,
      { targetHostId, backupTargetId: s3DistinctTargetId },
      actorId,
      "idem-rollback-move",
    );

    const op = await transitionOperation(
      dbClient.db,
      accepted.operationId,
      "processing",
    );
    const payload: SiteMoveOutboxPayload = {
      siteId,
      organizationId: orgId,
      sourceHostId,
      targetHostId,
      backupTargetId: s3DistinctTargetId,
      previousSiteStatus: "ready",
      previousDesiredStatus: "running",
      actorId,
    };

    const applier = makeApplier(managedServicesMock);
    await expect(applier.apply(op, payload)).rejects.toThrow("Target disk full");

    // Partial target cleaned up, source restarted with transient bound external secrets
    expect(targetRec.calls.deleteService).toContain(serviceInstanceId);
    expect(targetRec.calls.purgeSite).toContain(siteId);
    expect(sourceRec.calls.stopService).toEqual([serviceInstanceId]);
    expect(sourceRec.calls.restartService).toEqual([serviceInstanceId]);
    expect(sourceRec.calls.restartSecrets[0]).toMatchObject({
      WORDPRESS_DB_HOST: "ext-rollback-db.example.test:3306",
      WORDPRESS_DB_PASSWORD: externalPassword,
    });

    // Site stays on source host, status restored to ready, fencingEpoch unchanged
    const [siteRow] = await dbClient.db.select().from(sites).where(eq(sites.id, siteId));
    expect(siteRow?.hostAllocationId).toBe(sourceAllocId);
    expect(siteRow?.status).toBe("ready");
    expect(Number(siteRow?.fencingEpoch)).toBe(1);

    // Edge reconciled back to source
    expect(edgeReconcilerMock.reconcileSite).toHaveBeenCalledTimes(2);

    // Operation failed and rolled_back audit written
    const [finalOp] = await dbClient.db
      .select()
      .from(operations)
      .where(eq(operations.id, accepted.operationId));
    expect(finalOp?.status).toBe("failed");

    const rollbackAudits = await dbClient.db
      .select()
      .from(auditEvents)
      .where(
        and(
          eq(auditEvents.targetId, siteId),
          eq(auditEvents.action, "admin.site.move.rolled_back"),
        ),
      );
    expect(rollbackAudits).toHaveLength(1);
    expect(rollbackAudits[0]?.details).toMatchObject({
      sourceHostId,
      targetHostId,
      reason: "Target disk full",
    });

    const steps = await dbClient.db
      .select()
      .from(operationSteps)
      .where(eq(operationSteps.operationId, accepted.operationId));
    expect(steps.find((s) => s.key === "start_target")?.status).toBe("failed");
    expect(steps.find((s) => s.key === "switch_routing")?.status).toBe("skipped");
  });

  it("SiteMoveApplier.apply still succeeds when post-cutover cleanup_source fails", async () => {
    const sourceRec = createRecordingExecutor(sourceSim, {
      onPurgeSite: () => {
        throw new Error("Source host disconnected during cleanup");
      },
    });
    const targetRec = createRecordingExecutor(targetSim);
    executorsByHost.set(sourceHostId, sourceRec.executor);
    executorsByHost.set(targetHostId, targetRec.executor);

    const accepted = await haService.enqueueMoveSite(
      siteId,
      { targetHostId, backupTargetId: s3DistinctTargetId },
      actorId,
      "idem-cleanup-fail",
    );

    const op = await transitionOperation(
      dbClient.db,
      accepted.operationId,
      "processing",
    );
    const payload: SiteMoveOutboxPayload = {
      siteId,
      organizationId: orgId,
      sourceHostId,
      targetHostId,
      backupTargetId: s3DistinctTargetId,
      previousSiteStatus: "ready",
      previousDesiredStatus: "running",
      actorId,
    };

    const applier = makeApplier();
    await applier.apply(op, payload);

    // Site stays live on target host
    const [updatedSite] = await dbClient.db.select().from(sites).where(eq(sites.id, siteId));
    const [newAlloc] = await dbClient.db
      .select()
      .from(hostAllocations)
      .where(eq(hostAllocations.id, updatedSite!.hostAllocationId));
    expect(newAlloc?.hostId).toBe(targetHostId);
    expect(updatedSite?.status).toBe("ready");

    // Operation succeeded with oldHostPurged: false
    const [finalOp] = await dbClient.db
      .select()
      .from(operations)
      .where(eq(operations.id, accepted.operationId));
    expect(finalOp?.status).toBe("succeeded");

    const finishedAudits = await dbClient.db
      .select()
      .from(auditEvents)
      .where(
        and(
          eq(auditEvents.targetId, siteId),
          eq(auditEvents.action, "admin.site.move.finished"),
        ),
      );
    expect(finishedAudits).toHaveLength(1);
    expect(finishedAudits[0]?.details).toMatchObject({
      sourceHostId,
      targetHostId,
      oldHostPurged: false,
    });
  });

  it("SiteMoveApplier.recover settles when cutover committed and returns unconfirmed otherwise", async () => {
    const accepted = await haService.enqueueMoveSite(
      siteId,
      { targetHostId, backupTargetId: s3DistinctTargetId },
      actorId,
      "idem-recover-test",
    );

    await transitionOperation(dbClient.db, accepted.operationId, "processing");
    const op = await transitionOperation(
      dbClient.db,
      accepted.operationId,
      "unknown",
    );
    const payload: SiteMoveOutboxPayload = {
      siteId,
      organizationId: orgId,
      sourceHostId,
      targetHostId,
      backupTargetId: s3DistinctTargetId,
      previousSiteStatus: "ready",
      previousDesiredStatus: "running",
      actorId,
    };

    const applier = makeApplier();

    // Pre-cutover: site still points to sourceHostId -> unconfirmed
    const preOutcome = await applier.recover(op, payload);
    expect(preOutcome).toBe("unconfirmed");

    // Simulate post-cutover crash where hostAllocation already points to targetHostId while status is still maintenance
    const { allocation: targetAlloc } = await allocateHostTransactional(
      dbClient.db as unknown as HostingPanelDatabase,
      {
        hostId: targetHostId,
        organizationId: orgId,
        hostingMode: "dedicated",
        actorId,
      },
    );
    await dbClient.db
      .update(sites)
      .set({ hostAllocationId: targetAlloc.id, status: "maintenance" })
      .where(eq(sites.id, siteId));

    const postOutcome = await applier.recover(op, payload);
    expect(postOutcome).toBe("settled");

    const [finalSite] = await dbClient.db.select().from(sites).where(eq(sites.id, siteId));
    expect(finalSite?.status).toBe("ready");

    const [finalOp] = await dbClient.db
      .select()
      .from(operations)
      .where(eq(operations.id, accepted.operationId));
    expect(finalOp?.status).toBe("succeeded");
    expect(edgeReconcilerMock.reconcileSite).toHaveBeenCalledWith(siteId);
  });

  it("moving a stopped site keeps sites.status ready in cutover and recover()", async () => {
    const sourceRec = createRecordingExecutor(sourceSim);
    const targetRec = createRecordingExecutor(targetSim);
    executorsByHost.set(sourceHostId, sourceRec.executor);
    executorsByHost.set(targetHostId, targetRec.executor);

    const accepted = await haService.enqueueMoveSite(
      siteId,
      { targetHostId, backupTargetId: s3DistinctTargetId },
      actorId,
      "idem-stopped-move",
    );
    const op = await transitionOperation(dbClient.db, accepted.operationId, "processing");
    const payload: SiteMoveOutboxPayload = {
      siteId,
      organizationId: orgId,
      sourceHostId,
      targetHostId,
      backupTargetId: s3DistinctTargetId,
      previousSiteStatus: "ready",
      previousDesiredStatus: "stopped",
      actorId,
    };

    const applier = makeApplier();
    await applier.apply(op, payload);

    expect(sourceRec.calls.stopService).toEqual([]);
    expect(targetRec.calls.deployService).toEqual([]);
    const [movedSite] = await dbClient.db.select().from(sites).where(eq(sites.id, siteId));
    expect(movedSite?.status).toBe("ready");

    // Verify recover() also keeps sites.status === "ready" for a stopped site
    const recoverAccepted = await haService.enqueueMoveSite(
      siteId,
      { targetHostId, backupTargetId: s3DistinctTargetId },
      actorId,
      "idem-stopped-recover",
    ).catch(() => null);
    expect(recoverAccepted).toBeNull(); // same_host now

    await dbClient.db
      .update(sites)
      .set({ status: "maintenance" })
      .where(eq(sites.id, siteId));
    const [unknownOp] = await dbClient.db
      .insert(operations)
      .values({
        id: `op_${randomUUID().replace(/-/g, "")}`,
        organizationId: orgId,
        kind: "site.move",
        status: "unknown",
        resourceType: "site",
        resourceId: siteId,
        targetHostId,
        idempotencyKey: "idem-stopped-recover-op",
        requestHash: "a".repeat(64),
      })
      .returning();
    expect(await applier.recover(unknownOp!, payload)).toBe("settled");

    const [recoveredSite] = await dbClient.db.select().from(sites).where(eq(sites.id, siteId));
    expect(recoveredSite?.status).toBe("ready");
  });

  it("post-cutover failure throws OPERATION_AMBIGUOUS and never marks site.move failed", async () => {
    const sourceRec = createRecordingExecutor(sourceSim);
    const targetRec = createRecordingExecutor(targetSim, {
      onGetObservedState: () => {
        throw new Error("Post-cutover observation failed: canary-secret-leak");
      },
    });
    executorsByHost.set(sourceHostId, sourceRec.executor);
    executorsByHost.set(targetHostId, targetRec.executor);

    const accepted = await haService.enqueueMoveSite(
      siteId,
      { targetHostId, backupTargetId: s3DistinctTargetId },
      actorId,
      "idem-post-cutover-fail",
    );
    const op = await transitionOperation(dbClient.db, accepted.operationId, "processing");
    const payload: SiteMoveOutboxPayload = {
      siteId,
      organizationId: orgId,
      sourceHostId,
      targetHostId,
      backupTargetId: s3DistinctTargetId,
      previousSiteStatus: "ready",
      previousDesiredStatus: "running",
      actorId,
    };

    const applier = makeApplier();
    let caught: unknown;
    try {
      await applier.apply(op, payload);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(ControlPlaneError);
    expect((caught as ControlPlaneError).code).toBe("OPERATION_AMBIGUOUS");
    expect((caught as ControlPlaneError).message).not.toContain("canary-secret-leak");

    // Cutover remained committed on target host and op was NOT settled as failed
    const [siteRow] = await dbClient.db.select().from(sites).where(eq(sites.id, siteId));
    const [alloc] = await dbClient.db
      .select()
      .from(hostAllocations)
      .where(eq(hostAllocations.id, siteRow!.hostAllocationId));
    expect(alloc?.hostId).toBe(targetHostId);
    expect(siteRow?.status).toBe("ready");

    const [opRow] = await dbClient.db
      .select()
      .from(operations)
      .where(eq(operations.id, accepted.operationId));
    expect(opRow?.status).toBe("processing");
  });

  it("rejects cross-cluster move, unsupported generic siteType, and replays concurrent idempotent requests", async () => {
    const db = dbClient.db;
    const otherClusterId = `cls_${randomUUID().replace(/-/g, "")}`;
    const otherClusterHostId = `host_${randomUUID().replace(/-/g, "")}`;
    await db.insert(clusters).values({
      id: otherClusterId,
      name: "Other Cluster",
      slug: "other-cluster",
    });
    await db.insert(hosts).values({
      id: otherClusterHostId,
      platformInstallationId: installationId,
      name: "Other Cluster Worker",
      hostname: "other-cluster.example.test",
      ipv4Address: "10.0.9.10",
      status: "ready",
      hostingMode: "dedicated",
      totalCpuMilli: 4000,
      totalMemoryBytes: "8589934592",
      totalStorageBytes: "107374182400",
      clusterId: otherClusterId,
      faultDomainId: fdBId,
      nodePoolId: poolId,
      nodeRoles: ["worker"],
      transportMode: "remote-outbound",
      enrollmentStatus: "enrolled",
    });
    tunnelState[otherClusterHostId] = true;

    await expectControlPlaneError(
      haService.enqueueMoveSite(
        siteId,
        { targetHostId: otherClusterHostId, backupTargetId: s3DistinctTargetId },
        actorId,
        "idem-cross-cluster",
      ),
      "HOST_POLICY_DENIED",
      "cross_cluster_move_forbidden",
    );

    // Generic / unsupported siteType rejected synchronously
    await db.update(sites).set({ siteType: null }).where(eq(sites.id, siteId));
    await expectControlPlaneError(
      haService.enqueueMoveSite(
        siteId,
        { targetHostId, backupTargetId: s3DistinctTargetId },
        actorId,
        "idem-generic-site",
      ),
      "NOT_SUPPORTED",
    );
    await db.update(sites).set({ siteType: WORDPRESS_SITE_TYPE.key }).where(eq(sites.id, siteId));

    // Concurrent idempotent replay returns replay instead of RESOURCE_LOCKED
    const [first, second] = await Promise.all([
      haService.enqueueMoveSite(
        siteId,
        { targetHostId, backupTargetId: s3DistinctTargetId },
        actorId,
        "idem-concurrent-replay",
      ),
      haService.enqueueMoveSite(
        siteId,
        { targetHostId, backupTargetId: s3DistinctTargetId },
        actorId,
        "idem-concurrent-replay",
      ),
    ]);
    expect(second.operationId).toBe(first.operationId);
  });

  it("settles zombie running site_backups and site_backup_copies rows on siteMoveUnconfirmed", async () => {
    const db = dbClient.db;
    const accepted = await haService.enqueueMoveSite(
      siteId,
      { targetHostId, backupTargetId: s3DistinctTargetId },
      actorId,
      "idem-unlock-backup",
    );
    await transitionOperation(db, accepted.operationId, "processing");
    await transitionOperation(db, accepted.operationId, "unknown", {
      errorCode: "OPERATION_AMBIGUOUS",
      errorMessage: "Worker crashed during snapshot",
    });

    const bkpId = `bkp_${randomUUID().replace(/-/g, "")}`;
    const copyId = `bcp_${randomUUID().replace(/-/g, "")}`;
    await db.insert(siteBackups).values({
      id: bkpId,
      siteId,
      kind: "warm_sync",
      status: "running",
      operationId: accepted.operationId,
      startedAt: new Date(),
    });
    await db.insert(siteBackupCopies).values({
      id: copyId,
      backupId: bkpId,
      targetId: s3DistinctTargetId,
      priority: 1,
      required: true,
      jobId: `job_${randomUUID().replace(/-/g, "")}`,
      status: "running",
      startedAt: new Date(),
    });

    await unlockOperationBreakGlass(db as unknown as HostingPanelDatabase, {
      operationId: accepted.operationId,
      reason: "Test break-glass settlement of move backup rows",
      actorId,
    });

    const [bkpAfter] = await db.select().from(siteBackups).where(eq(siteBackups.id, bkpId));
    expect(bkpAfter?.status).toBe("failed");
    expect(bkpAfter?.problem).toBe("other");
    expect(bkpAfter?.finishedAt).not.toBeNull();

    const [copyAfter] = await db.select().from(siteBackupCopies).where(eq(siteBackupCopies.id, copyId));
    expect(copyAfter?.status).toBe("failed");
    expect(copyAfter?.problem).toBe("other");
    expect(copyAfter?.finishedAt).not.toBeNull();
  });

  it("getSiteAvailability excludes healthy workers outside site.nodePoolId when pinned", async () => {
    const db = dbClient.db;
    const otherPoolId = `pool_${randomUUID().replace(/-/g, "")}`;
    const otherPoolHostId = `host_${randomUUID().replace(/-/g, "")}`;

    await db.insert(nodePools).values({
      id: otherPoolId,
      clusterId: DEFAULT_CLUSTER_ID,
      name: "Other Dedicated Pool",
      slug: "other-dedicated-pool",
      isolationPolicy: "dedicated",
      status: "active",
    });

    await db.insert(hosts).values({
      id: otherPoolHostId,
      platformInstallationId: installationId,
      name: "Worker Other Pool",
      hostname: "worker-other-pool.example.test",
      ipv4Address: "10.0.1.12",
      status: "ready",
      hostingMode: "dedicated",
      totalCpuMilli: 4000,
      totalMemoryBytes: "8589934592",
      totalStorageBytes: "107374182400",
      clusterId: DEFAULT_CLUSTER_ID,
      faultDomainId: fdBId,
      nodePoolId: otherPoolId,
      nodeRoles: ["worker"],
      transportMode: "remote-outbound",
      enrollmentStatus: "enrolled",
    });
    tunnelState[otherPoolHostId] = true;

    const unpinned = await haService.getSiteAvailability(siteId);
    const unpinnedIds = unpinned.eligibleTargetHosts.map((h) => h.hostId);
    expect(unpinnedIds).toContain(targetHostId);
    expect(unpinnedIds).toContain(otherPoolHostId);

    await db.update(sites).set({ nodePoolId: poolId }).where(eq(sites.id, siteId));

    const pinned = await haService.getSiteAvailability(siteId);
    expect(pinned.eligibleTargetHosts.map((h) => h.hostId)).toEqual([targetHostId]);
  });

  it("releases source fencing lease before stop, registers target lease for warm-failover post-cutover, and skips local DB ops for external DB sites", async () => {
    await dbClient.db.update(sites).set({ haTier: "warm-failover" }).where(eq(sites.id, siteId));
    const externalPassword = "move-ext-db-canary-DO-NOT-PERSIST";
    const managedServicesMock = {
      resolveSiteBoundServiceEnv: vi.fn(async () => ({
        hasExternalDatabase: true,
        externalDbHost: "ext-move-db.example.test:3306",
        envSecrets: {
          WORDPRESS_DB_HOST: "ext-move-db.example.test:3306",
          WORDPRESS_DB_PASSWORD: externalPassword,
        },
      })),
    } as unknown as ManagedServicesService;

    const sourceRec = createRecordingExecutor(sourceSim);
    const targetRec = createRecordingExecutor(targetSim);
    executorsByHost.set(sourceHostId, sourceRec.executor);
    executorsByHost.set(targetHostId, targetRec.executor);

    const accepted = await haService.enqueueMoveSite(
      siteId,
      { targetHostId, backupTargetId: s3DistinctTargetId },
      actorId,
      "idem-wf-external-move",
    );
    const op = await transitionOperation(dbClient.db, accepted.operationId, "processing");
    const payload: SiteMoveOutboxPayload = {
      siteId,
      organizationId: orgId,
      sourceHostId,
      targetHostId,
      backupTargetId: s3DistinctTargetId,
      previousSiteStatus: "ready",
      previousDesiredStatus: "running",
      actorId,
    };

    await makeApplier(managedServicesMock).apply(op, payload);

    // Source fencing lease released (before stop and in cleanup safety net)
    expect(sourceRec.calls.releaseFencingLease).toContain(`site:${siteId}`);
    // Target registered fresh fencing lease with bumped epoch and 45s TTL
    expect(targetRec.calls.registerFencingLease).toHaveLength(1);
    expect(targetRec.calls.registerFencingLease[0]).toMatchObject({
      workloadId: `site:${siteId}`,
      replicaId: `site:${siteId}:${targetHostId}`,
      fencingEpoch: 2,
      leaseTtlMs: DEFAULT_FENCING_LEASE_TTL_MS,
    });
    // Local DB provision/password/drop skipped for external database sites
    expect(targetRec.calls.runSiteJob.some((j) => j.kind === "db.provision")).toBe(false);
    expect(targetRec.calls.runSiteJob.some((j) => j.kind === "wordpress.settle")).toBe(false);
    expect(sourceRec.calls.runSiteJob.some((j) => j.kind === "db.drop")).toBe(false);
    expect(sourceRec.calls.siteDatabases).not.toContain(`${siteId}:dropAll`);
    // External credentials injected transiently into deployService only
    expect(targetRec.calls.deployedSpecs[0]?.resolvedSecrets?.WORDPRESS_DB_PASSWORD).toBe(externalPassword);
    const audits = await dbClient.db
      .select()
      .from(auditEvents)
      .where(eq(auditEvents.targetId, siteId));
    expect(JSON.stringify(audits)).not.toContain(externalPassword);
  });
});
