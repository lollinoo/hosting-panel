import { ERROR_CODE_HTTP_STATUS, type BackupsIpcRequest, type BackupsResultByAction } from "@hosting-panel/contracts";
import {
  and,
  backupPolicies,
  backupTargets,
  clusters,
  createDatabaseClient,
  enqueueOperationTransactional,
  eq,
  getPolicy,
  hostAllocations,
  hosts,
  insertLocalTarget,
  insertS3Target,
  insertSiteBackup,
  insertSiteBackupCopies,
  listSiteBackupCopies,
  operationSteps,
  operations,
  organizations,
  platformInstallations,
  serviceInstances,
  serviceTemplates,
  setPolicyTargets,
  siteBackups,
  sites,
  users,
  type DatabaseClient,
  type HostingPanelDatabase,
} from "@hosting-panel/database";
import { InMemoryDockerSimulatorAdapter } from "@hosting-panel/docker-executor";
import type { DockerExecutorPort } from "@hosting-panel/executor-contracts";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { BackupSchedulerService } from "../src/backups/backup-scheduler.service.js";
import { BackupSettingsService } from "../src/backups/backup-settings.service.js";
import { BackupTargetsService } from "../src/backups/backup-targets.service.js";
import { SiteBackupsApplier } from "../src/backups/site-backups-applier.js";
import { SiteBackupsService } from "../src/backups/site-backups.service.js";
import {
  DEFAULT_WARM_FAILOVER_SYNC_TICK_MS,
  MAX_WARM_SYNCS_PER_TICK,
  WarmFailoverSyncSchedulerService,
} from "../src/backups/warm-failover-sync-scheduler.service.js";
import { ControlPlaneError } from "../src/common/control-plane.error.js";
import type { NodeRouterService } from "../src/nodes/node-router.service.js";
import type { ControlPlaneLeaderService } from "../src/runtime/control-plane-leader.service.js";
import type { OutboxWorkerService } from "../src/runtime/outbox-worker.service.js";
import type { ControlPlaneRuntimeConfig } from "../src/tokens.js";

const MASTER_KEY = Buffer.alloc(32, 7);
const RUNTIME_CONFIG: ControlPlaneRuntimeConfig = {
  oidcIssuer: "https://issuer.example.test",
  oidcAudience: "hosting-panel-test",
  enableDevOidc: false,
  runtimeBackend: "linux-systemd",
  secretsMasterKey: MASTER_KEY,
  jwtSigningKeyPem: null,
  autoProcessOutbox: false,
};

const NOW = new Date("2026-12-19T12:00:00.000Z");

describe("WarmFailoverSyncSchedulerService & warm_sync integration", () => {
  let dbClient: DatabaseClient;
  let warmS3TargetId: string;
  let otherS3TargetId: string;
  let localTargetId: string;
  let disabledS3TargetId: string;
  let triggerAsync: ReturnType<typeof vi.fn<() => void>>;
  let outboxWorker: OutboxWorkerService;

  const db = () => dbClient.db;

  async function seedSite(input: {
    id: string;
    hostAllocationId?: string;
    status?: "ready" | "degraded" | "maintenance" | "stopped";
    haTier?: "single" | "warm-failover";
    warmFailoverTargetId?: string | null;
    warmFailoverIntervalMinutes?: 5 | 15 | 30 | 60 | null;
    lastWarmSyncAt?: Date | null;
    withService?: boolean;
  }): Promise<void> {
    await db().insert(sites).values({
      id: input.id,
      organizationId: "org_wfs",
      hostAllocationId: input.hostAllocationId ?? "hal_wfs_local",
      name: input.id,
      slug: input.id.replaceAll("_", "-"),
      status: input.status ?? "ready",
      siteType: "wordpress",
      haTier: input.haTier ?? "warm-failover",
      warmFailoverTargetId: input.warmFailoverTargetId ?? null,
      warmFailoverIntervalMinutes: input.warmFailoverIntervalMinutes ?? null,
      lastWarmSyncAt: input.lastWarmSyncAt ?? null,
    });
    if (input.withService) {
      await db().insert(serviceInstances).values({
        id: `svc_${input.id}`,
        siteId: input.id,
        organizationId: "org_wfs",
        serviceTemplateId: "tpl_wfs_wp",
        name: "wordpress",
      });
    }
  }

  function makeScheduler(options?: {
    isTunnelConnected?: (hostId: string, component?: string) => boolean;
    leader?: ControlPlaneLeaderService;
    config?: ControlPlaneRuntimeConfig;
  }): WarmFailoverSyncSchedulerService {
    const nodeRouter = options?.isTunnelConnected
      ? ({ isTunnelConnected: options.isTunnelConnected } as unknown as NodeRouterService)
      : undefined;
    return new WarmFailoverSyncSchedulerService(
      dbClient,
      outboxWorker,
      nodeRouter,
      options?.leader,
      options?.config,
    );
  }

  function makeExecutor(
    backupsImpl: (req: BackupsIpcRequest) => Promise<BackupsResultByAction[BackupsIpcRequest["action"]]>,
  ): DockerExecutorPort {
    const base = new InMemoryDockerSimulatorAdapter();
    return Object.assign(Object.create(Object.getPrototypeOf(base)) as DockerExecutorPort, base, {
      isRuntimeAvailable: true,
      backups: vi.fn(backupsImpl),
    });
  }

  async function resetDynamicRows(): Promise<void> {
    await db().delete(operationSteps);
    await db().delete(siteBackups);
    await db().delete(operations);
    await db().delete(serviceInstances);
    await db().delete(sites);
  }

  beforeAll(async () => {
    dbClient = createDatabaseClient({ mode: "pglite" });
    await dbClient.migrate();

    await db().insert(platformInstallations).values({ id: "pin_wfs", name: "WFS Test" });
    await db().insert(clusters).values({ id: "cls_wfs", name: "WFS Cluster", slug: "wfs-cluster" });
    await db().insert(organizations).values({
      id: "org_wfs",
      platformInstallationId: "pin_wfs",
      name: "WFS Org",
      slug: "wfs-org",
    });
    await db().insert(users).values({
      id: "usr_admin",
      email: "admin@wfs.example.test",
      name: "WFS Admin",
      platformRole: "infrastructure_admin",
    });
    await db().insert(serviceTemplates).values({
      id: "tpl_wfs_wp",
      name: "WordPress",
      slug: "wfs-wordpress",
      category: "web",
      defaultImage: "wordpress:php8.2-apache",
    });
    await db().insert(hosts).values([
      {
        id: "hst_wfs_local",
        platformInstallationId: "pin_wfs",
        clusterId: "cls_wfs",
        name: "wfs-local",
        hostname: "wfs-local.test",
        ipv4Address: "203.0.113.10",
        status: "ready",
        transportMode: "local-uds",
        totalCpuMilli: 4000,
        totalMemoryBytes: "4294967296",
        totalStorageBytes: "53687091200",
      },
      {
        id: "hst_wfs_remote_ready",
        platformInstallationId: "pin_wfs",
        clusterId: "cls_wfs",
        name: "wfs-remote-ready",
        hostname: "wfs-remote-ready.test",
        ipv4Address: "203.0.113.11",
        status: "ready",
        transportMode: "remote-outbound",
        totalCpuMilli: 4000,
        totalMemoryBytes: "4294967296",
        totalStorageBytes: "53687091200",
      },
      {
        id: "hst_wfs_draining",
        platformInstallationId: "pin_wfs",
        clusterId: "cls_wfs",
        name: "wfs-draining",
        hostname: "wfs-draining.test",
        ipv4Address: "203.0.113.12",
        status: "draining",
        transportMode: "local-uds",
        totalCpuMilli: 4000,
        totalMemoryBytes: "4294967296",
        totalStorageBytes: "53687091200",
      },
    ]);
    await db().insert(hostAllocations).values([
      { id: "hal_wfs_local", hostId: "hst_wfs_local", organizationId: "org_wfs", status: "active" },
      {
        id: "hal_wfs_remote",
        hostId: "hst_wfs_remote_ready",
        organizationId: "org_wfs",
        status: "active",
      },
      { id: "hal_wfs_draining", hostId: "hst_wfs_draining", organizationId: "org_wfs", status: "active" },
    ]);

    warmS3TargetId = (
      await insertS3Target(db(), MASTER_KEY, {
        name: "Warm S3",
        endpoint: "https://s3.example.test",
        region: "eu-south-1",
        bucket: "warm-sync-bucket",
        prefix: "warm",
        accessKeyId: "AKIAWARMTEST1",
        secretAccessKey: "test-secret-do-not-log-1",
        customerSelectable: false,
        actorId: null,
      })
    ).id;
    otherS3TargetId = (
      await insertS3Target(db(), MASTER_KEY, {
        name: "Nightly S3",
        endpoint: "https://s3.example.test",
        region: "eu-south-1",
        bucket: "nightly-bucket",
        prefix: "nightly",
        accessKeyId: "AKIAWARMTEST2",
        secretAccessKey: "test-secret-do-not-log-2",
        customerSelectable: true,
        actorId: null,
      })
    ).id;
    disabledS3TargetId = (
      await insertS3Target(db(), MASTER_KEY, {
        name: "Disabled S3",
        endpoint: "https://s3.example.test",
        region: "eu-south-1",
        bucket: "disabled-bucket",
        prefix: "disabled",
        accessKeyId: "AKIAWARMTEST3",
        secretAccessKey: "test-secret-do-not-log-3",
        customerSelectable: false,
        actorId: null,
      })
    ).id;
    await db()
      .update(backupTargets)
      .set({ enabled: false })
      .where(eq(backupTargets.id, disabledS3TargetId));
    localTargetId = (
      await insertLocalTarget(db(), {
        name: "Local Disk",
        customerSelectable: true,
        actorId: null,
      })
    ).id;

    // Default policy includes both local and other S3 target so we can prove warm_sync ignores them.
    const defaultPolicy = await getPolicy(db(), "default_site");
    await setPolicyTargets(db(), defaultPolicy.id, [localTargetId, otherS3TargetId]);
  });

  beforeEach(async () => {
    await resetDynamicRows();
    triggerAsync = vi.fn<() => void>();
    outboxWorker = { triggerAsync } as unknown as OutboxWorkerService;
  });

  afterAll(async () => {
    await dbClient.close();
  });

  it("schedules due warm-failover sites with kind='warm_sync' pinned ONLY to their warmFailoverTargetId and triggers outbox", async () => {
    await seedSite({
      id: "sit_due_never",
      warmFailoverTargetId: warmS3TargetId,
      warmFailoverIntervalMinutes: 15,
      lastWarmSyncAt: null,
    });
    await seedSite({
      id: "sit_due_elapsed",
      warmFailoverTargetId: warmS3TargetId,
      warmFailoverIntervalMinutes: 15,
      lastWarmSyncAt: new Date(NOW.getTime() - 16 * 60_000),
    });

    const scheduler = makeScheduler();
    const result = await scheduler.tick(NOW);

    expect(result).toEqual({ enqueued: 2, skipped: 0 });
    expect(triggerAsync).toHaveBeenCalledTimes(1);

    const backupRows = await db().select().from(siteBackups);
    expect(backupRows).toHaveLength(2);
    expect(backupRows.map((r) => r.siteId).sort()).toEqual(["sit_due_elapsed", "sit_due_never"]);
    for (const row of backupRows) {
      expect(row.kind).toBe("warm_sync");
      expect(row.status).toBe("running");
      expect(row.operationId).toBeTruthy();
      const copies = (await listSiteBackupCopies(db(), [row.id])).get(row.id) ?? [];
      expect(copies).toHaveLength(1);
      expect(copies[0]?.targetId).toBe(warmS3TargetId);
      expect(copies[0]?.targetKind).toBe("s3");
    }

    const opRows = await db().select().from(operations);
    expect(opRows).toHaveLength(2);
    for (const op of opRows) {
      expect(op.kind).toBe("site.backups.create");
      expect(op.organizationId).toBe("org_wfs");
      expect(op.targetHostId).toBe("hst_wfs_local");
      expect(op.lockKey).toBe(`site:${op.resourceId}`);
      expect(op.idempotencyKey).toMatch(/^warm-sync:sit_due_/);
    }
  });

  it("skips single sites, unelapsed intervals, maintenance/stopped sites, non-ready hosts, disconnected remote tunnels, and non-S3/disabled targets", async () => {
    await seedSite({
      id: "sit_single",
      haTier: "single",
      warmFailoverTargetId: null,
      warmFailoverIntervalMinutes: null,
    });
    await seedSite({
      id: "sit_not_elapsed",
      warmFailoverTargetId: warmS3TargetId,
      warmFailoverIntervalMinutes: 30,
      lastWarmSyncAt: new Date(NOW.getTime() - 10 * 60_000),
    });
    await seedSite({
      id: "sit_maintenance",
      status: "maintenance",
      warmFailoverTargetId: warmS3TargetId,
      warmFailoverIntervalMinutes: 5,
    });
    await seedSite({
      id: "sit_stopped",
      status: "stopped",
      warmFailoverTargetId: warmS3TargetId,
      warmFailoverIntervalMinutes: 5,
    });
    await seedSite({
      id: "sit_draining_host",
      hostAllocationId: "hal_wfs_draining",
      warmFailoverTargetId: warmS3TargetId,
      warmFailoverIntervalMinutes: 5,
    });
    await seedSite({
      id: "sit_remote_offline",
      hostAllocationId: "hal_wfs_remote",
      warmFailoverTargetId: warmS3TargetId,
      warmFailoverIntervalMinutes: 5,
    });
    await seedSite({
      id: "sit_disabled_target",
      warmFailoverTargetId: disabledS3TargetId,
      warmFailoverIntervalMinutes: 5,
    });
    await seedSite({
      id: "sit_local_target",
      warmFailoverTargetId: localTargetId,
      warmFailoverIntervalMinutes: 5,
    });

    const isTunnelConnected = vi.fn((_hostId: string, _component?: string) => false);
    const scheduler = makeScheduler({ isTunnelConnected });
    const result = await scheduler.tick(NOW);

    expect(result.enqueued).toBe(0);
    // Draining host, disabled target, and local target are filtered in SQL; remote offline tunnel is skipped in tick().
    expect(result.skipped).toBe(1);
    expect(isTunnelConnected).toHaveBeenCalledWith("hst_wfs_remote_ready", "docker-executor");
    expect(triggerAsync).not.toHaveBeenCalled();
    expect(await db().select().from(siteBackups)).toHaveLength(0);
  });

  it("skips RESOURCE_LOCKED sites cleanly without blocking subsequent due sites", async () => {
    await seedSite({
      id: "sit_a_locked",
      warmFailoverTargetId: warmS3TargetId,
      warmFailoverIntervalMinutes: 5,
      lastWarmSyncAt: null,
    });
    await seedSite({
      id: "sit_b_free",
      warmFailoverTargetId: warmS3TargetId,
      warmFailoverIntervalMinutes: 5,
      lastWarmSyncAt: null,
    });

    await db().transaction(async (tx) => {
      await enqueueOperationTransactional(tx as unknown as HostingPanelDatabase, {
        organizationId: "org_wfs",
        kind: "site.deploy",
        resourceType: "site",
        resourceId: "sit_a_locked",
        lockKey: "site:sit_a_locked",
        leaseDurationMs: 60_000,
        steps: [{ key: "update", label: "Update" }],
        outboxPayload: { siteId: "sit_a_locked" },
      });
    });

    const scheduler = makeScheduler();
    const result = await scheduler.tick(NOW);

    expect(result).toEqual({ enqueued: 1, skipped: 1 });
    expect(triggerAsync).toHaveBeenCalledTimes(1);
    const backupRows = await db().select().from(siteBackups);
    expect(backupRows).toHaveLength(1);
    expect(backupRows[0]?.siteId).toBe("sit_b_free");
  });

  it("scans beyond disconnected pages, including ties and never-synced sites, until capacity is filled", async () => {
    const due = { warmFailoverTargetId: warmS3TargetId, warmFailoverIntervalMinutes: 5 as const };
    const previous = new Date(NOW.getTime() - 3_600_000);
    for (let i = 0; i < 17; i++) {
      await seedSite({
        ...due,
        id: `sit_blocked_${i}`,
        hostAllocationId: "hal_wfs_remote",
        lastWarmSyncAt: i < 9 ? null : previous,
      });
    }
    const connected = vi.fn(() => false);
    const scheduler = makeScheduler({ isTunnelConnected: connected });
    expect(await scheduler.tick(NOW)).toEqual({ enqueued: 0, skipped: 17 });
    expect(connected).toHaveBeenCalledTimes(17);
    expect(triggerAsync).not.toHaveBeenCalled();

    for (let i = 1; i <= 3; i++) {
      await seedSite({ ...due, id: `sit_ready_${i}`, lastWarmSyncAt: previous });
    }
    expect(await scheduler.tick(NOW)).toEqual({ enqueued: 2, skipped: 17 });
    expect((await db().select().from(siteBackups)).map((row) => row.siteId).sort()).toEqual(["sit_ready_1", "sit_ready_2"]);
    expect(triggerAsync).toHaveBeenCalledTimes(1);
  });

  it("enforces MAX_WARM_SYNCS_PER_TICK and interval-bucket idempotency across repeated ticks", async () => {
    expect(MAX_WARM_SYNCS_PER_TICK).toBe(2);
    await seedSite({ id: "sit_cap_1", warmFailoverTargetId: warmS3TargetId, warmFailoverIntervalMinutes: 15 });
    await seedSite({ id: "sit_cap_2", warmFailoverTargetId: warmS3TargetId, warmFailoverIntervalMinutes: 15 });
    await seedSite({ id: "sit_cap_3", warmFailoverTargetId: warmS3TargetId, warmFailoverIntervalMinutes: 15 });

    const scheduler = makeScheduler();
    const first = await scheduler.tick(NOW);
    expect(first).toEqual({ enqueued: 2, skipped: 0 });
    expect(triggerAsync).toHaveBeenCalledTimes(1);

    // While 2 warm_sync ops remain active, the second tick enqueues nothing.
    const secondWhileActive = await scheduler.tick(NOW);
    expect(secondWhileActive).toEqual({ enqueued: 0, skipped: 0 });
    expect(triggerAsync).toHaveBeenCalledTimes(1);

    // Mark the first two ops as failed so capacity opens; same bucket replays sit_cap_1 and sit_cap_2 instead of duplicating.
    await db().update(operations).set({ status: "failed" });
    const sameBucket = new Date(NOW.getTime() + 60_000);
    const thirdSameBucket = await scheduler.tick(sameBucket);
    // sit_cap_1 and sit_cap_2 replay (skipped=2), then sit_cap_3 is newly enqueued (enqueued=1).
    expect(thirdSameBucket).toEqual({ enqueued: 1, skipped: 2 });
    const allBackups = await db().select().from(siteBackups);
    expect(allBackups).toHaveLength(3);
    expect(allBackups.map((r) => r.siteId).sort()).toEqual(["sit_cap_1", "sit_cap_2", "sit_cap_3"]);
  });

  it("updates sites.last_warm_sync_at on warm_sync success (apply and recover) and leaves it unchanged on failure", async () => {
    await seedSite({
      id: "sit_apply_ok",
      warmFailoverTargetId: warmS3TargetId,
      warmFailoverIntervalMinutes: 15,
      withService: true,
    });
    await seedSite({
      id: "sit_apply_fail",
      warmFailoverTargetId: warmS3TargetId,
      warmFailoverIntervalMinutes: 15,
      withService: true,
    });
    await seedSite({
      id: "sit_recover_ok",
      warmFailoverTargetId: warmS3TargetId,
      warmFailoverIntervalMinutes: 15,
      withService: true,
    });

    const okEnqueued = await SiteBackupsService.enqueueBackupTx(
      db(),
      { id: "sit_apply_ok", organizationId: "org_wfs", status: "ready" },
      { kind: "warm_sync", explicitTargetIds: [warmS3TargetId] },
    );
    await db().update(operations).set({ status: "processing" }).where(eq(operations.id, okEnqueued.operationId));
    const okApplier = new SiteBackupsApplier(
      dbClient,
      makeExecutor(async (req) => ({
        jobId: "jobId" in req ? req.jobId : "job_ok",
        state: "succeeded",
        failure: null,
        snapshot: { snapshotId: "a".repeat(64), bytesAdded: 1024, totalBytes: 1024, fileCount: 1, durationMs: 10 },
      })),
      RUNTIME_CONFIG,
    );
    await okApplier.apply({
      id: okEnqueued.operationId,
      organizationId: "org_wfs",
      kind: "site.backups.create",
      resourceId: "sit_apply_ok",
    });
    const [okSite] = await db().select().from(sites).where(eq(sites.id, "sit_apply_ok"));
    expect(okSite?.lastWarmSyncAt).toBeInstanceOf(Date);

    // Failed warm_sync must NOT bump lastWarmSyncAt.
    const failEnqueued = await SiteBackupsService.enqueueBackupTx(
      db(),
      { id: "sit_apply_fail", organizationId: "org_wfs", status: "ready" },
      { kind: "warm_sync", explicitTargetIds: [warmS3TargetId] },
    );
    await db().update(operations).set({ status: "processing" }).where(eq(operations.id, failEnqueued.operationId));
    const failApplier = new SiteBackupsApplier(
      dbClient,
      makeExecutor(async (req) => ({
        jobId: "jobId" in req ? req.jobId : "job_fail",
        state: "failed",
        failure: "unreachable",
        snapshot: null,
      })),
      RUNTIME_CONFIG,
    );
    await expect(
      failApplier.apply({
        id: failEnqueued.operationId,
        organizationId: "org_wfs",
        kind: "site.backups.create",
        resourceId: "sit_apply_fail",
      }),
    ).rejects.toThrow();
    const [failSite] = await db().select().from(sites).where(eq(sites.id, "sit_apply_fail"));
    expect(failSite?.lastWarmSyncAt).toBeNull();

    // Crash recovery path: open copy settles as succeeded -> updates lastWarmSyncAt.
    const recEnqueued = await SiteBackupsService.enqueueBackupTx(
      db(),
      { id: "sit_recover_ok", organizationId: "org_wfs", status: "ready" },
      { kind: "warm_sync", explicitTargetIds: [warmS3TargetId] },
    );
    await db().update(operations).set({ status: "unknown" }).where(eq(operations.id, recEnqueued.operationId));
    const recApplier = new SiteBackupsApplier(
      dbClient,
      makeExecutor(async (req) => ({
        jobId: "jobId" in req ? req.jobId : "job_rec",
        state: "succeeded",
        failure: null,
        snapshot: { snapshotId: "b".repeat(64), bytesAdded: 2048, totalBytes: 2048, fileCount: 1, durationMs: 10 },
      })),
      RUNTIME_CONFIG,
    );
    const outcome = await recApplier.recover({
      id: recEnqueued.operationId,
      organizationId: "org_wfs",
      kind: "site.backups.create",
      resourceId: "sit_recover_ok",
    });
    expect(outcome).toBe("settled");
    const [recSite] = await db().select().from(sites).where(eq(sites.id, "sit_recover_ok"));
    expect(recSite?.lastWarmSyncAt).toBeInstanceOf(Date);

    // Partial warm_sync backup must NOT bump lastWarmSyncAt.
    await seedSite({
      id: "sit_partial",
      warmFailoverTargetId: warmS3TargetId,
      warmFailoverIntervalMinutes: 15,
    });
    const partialOp = await db().transaction((tx) =>
      enqueueOperationTransactional(tx as unknown as HostingPanelDatabase, {
        organizationId: "org_wfs",
        kind: "site.backups.create",
        resourceType: "site",
        resourceId: "sit_partial",
        lockKey: "site:sit_partial",
        leaseDurationMs: 60_000,
        steps: [
          { key: "backup", label: "Backup" },
          { key: "retention", label: "Retention" },
        ],
        outboxPayload: { siteId: "sit_partial" },
      }),
    );
    const { id: partialBackupId } = await insertSiteBackup(db(), {
      siteId: "sit_partial",
      kind: "warm_sync",
      status: "running",
      operationId: partialOp.operation.id,
    });
    await insertSiteBackupCopies(db(), partialBackupId, partialOp.operation.id, [
      { targetId: warmS3TargetId, priority: 1, required: true },
      { targetId: otherS3TargetId, priority: 2, required: false },
    ]);
    await db().update(operations).set({ status: "unknown" }).where(eq(operations.id, partialOp.operation.id));
    let callIdx = 0;
    const partialApplier = new SiteBackupsApplier(
      dbClient,
      makeExecutor(async (req) => {
        callIdx += 1;
        const jobId = "jobId" in req ? req.jobId : `job_partial_${String(callIdx)}`;
        return callIdx === 1
          ? { jobId, state: "failed", failure: "unreachable", snapshot: null }
          : { jobId, state: "succeeded", failure: null, snapshot: { snapshotId: "c".repeat(64), bytesAdded: 512, totalBytes: 512, fileCount: 1, durationMs: 10 } };
      }),
      RUNTIME_CONFIG,
    );
    await partialApplier.recover({
      id: partialOp.operation.id,
      organizationId: "org_wfs",
      kind: "site.backups.create",
      resourceId: "sit_partial",
    });
    const [partialSite] = await db().select().from(sites).where(eq(sites.id, "sit_partial"));
    expect(partialSite?.lastWarmSyncAt).toBeNull();
  });

  it("refuses disabling, archiving, or deleting an S3 target referenced by sites.warm_failover_target_id with BACKUP_TARGET_IN_USE (409)", async () => {
    await seedSite({
      id: "sit_target_guard",
      warmFailoverTargetId: warmS3TargetId,
      warmFailoverIntervalMinutes: 15,
    });

    const service = new BackupTargetsService(
      dbClient,
      makeExecutor(async () => ({ outcome: "ok", problem: null })),
      RUNTIME_CONFIG,
    );

    const expectInUse = async (fn: () => Promise<unknown>): Promise<void> => {
      try {
        await fn();
        expect.fail("Expected BACKUP_TARGET_IN_USE");
      } catch (err: unknown) {
        expect(err).toBeInstanceOf(ControlPlaneError);
        const cpErr = err as ControlPlaneError;
        expect(cpErr.code).toBe("BACKUP_TARGET_IN_USE");
        expect(ERROR_CODE_HTTP_STATUS[cpErr.code]).toBe(409);
        expect(cpErr.details).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              field: "targetId",
              reason: "warm_failover_target_in_use",
            }),
          ]),
        );
      }
    };

    await expectInUse(() => service.update(warmS3TargetId, { enabled: false }, "usr_admin"));
    await expectInUse(() => service.update(warmS3TargetId, { archived: true }, "usr_admin"));
    await expectInUse(() => service.delete(warmS3TargetId, "usr_admin"));

    // Non-destructive metadata update (rename) remains allowed.
    const renamed = await service.update(warmS3TargetId, { name: "Warm S3 Primary" }, "usr_admin");
    expect(renamed.name).toBe("Warm S3 Primary");
    expect(renamed.enabled).toBe(true);
    expect(renamed.archivedAt).toBeNull();
  });

  it("manages startBackgroundLoop / stop lifecycle cleanly and guards stopped state", async () => {
    expect(DEFAULT_WARM_FAILOVER_SYNC_TICK_MS).toBe(60_000);
    await seedSite({
      id: "sit_loop",
      warmFailoverTargetId: warmS3TargetId,
      warmFailoverIntervalMinutes: 15,
    });

    const runIfLeader = vi.fn(
      async <T>(_key: string, _ttlMs: number, fn: () => Promise<T>): Promise<T | undefined> => fn(),
    );
    const leader = { isEnabled: () => true, runIfLeader } as unknown as ControlPlaneLeaderService;
    const scheduler = makeScheduler({ leader });

    scheduler.startBackgroundLoop(60_000);
    await new Promise((resolve) => setTimeout(resolve, 25));
    await scheduler.stop();

    expect(runIfLeader).toHaveBeenCalledWith(
      "loop:warm-failover-sync",
      expect.any(Number),
      expect.any(Function),
    );
    expect(await db().select().from(siteBackups)).toHaveLength(1);

    // Calling tick() or startBackgroundLoop() after stop() is a clean no-op.
    const afterStop = await scheduler.tick(new Date(NOW.getTime() + 60 * 60_000));
    expect(afterStop).toEqual({ enqueued: 0, skipped: 0 });
    scheduler.startBackgroundLoop(10);
    await scheduler.onModuleDestroy();
    expect(runIfLeader).toHaveBeenCalledTimes(1);
  });

  it("returns { enqueued: 0, skipped: 0 } on local-simulator runtime backend", async () => {
    await seedSite({
      id: "sit_sim_skip",
      warmFailoverTargetId: warmS3TargetId,
      warmFailoverIntervalMinutes: 15,
      lastWarmSyncAt: null,
    });

    const scheduler = makeScheduler({
      config: { ...RUNTIME_CONFIG, runtimeBackend: "local-simulator" },
    });
    const result = await scheduler.tick(NOW);

    expect(result).toEqual({ enqueued: 0, skipped: 0 });
    expect(triggerAsync).not.toHaveBeenCalled();
    expect(await db().select().from(siteBackups)).toHaveLength(0);
  });

  it("includes warmFailoverIntervalMinutes in the idempotency key so interval changes never alias an old bucket", async () => {
    await seedSite({
      id: "sit_interval_change",
      warmFailoverTargetId: warmS3TargetId,
      warmFailoverIntervalMinutes: 15,
      lastWarmSyncAt: null,
    });

    const scheduler = makeScheduler({ config: RUNTIME_CONFIG });
    const first = await scheduler.tick(NOW);
    expect(first).toEqual({ enqueued: 1, skipped: 0 });

    const [firstOp] = await db().select().from(operations);
    const bucket15 = Math.floor(NOW.getTime() / (15 * 60_000));
    expect(firstOp?.idempotencyKey).toBe(`warm-sync:sit_interval_change:15:${String(bucket15)}`);

    // Finish the first op, then switch interval to 5 minutes at the same timestamp.
    await db().update(operations).set({ status: "failed" });
    await db()
      .update(sites)
      .set({ warmFailoverIntervalMinutes: 5 })
      .where(eq(sites.id, "sit_interval_change"));

    const second = await scheduler.tick(NOW);
    expect(second).toEqual({ enqueued: 1, skipped: 0 });

    const allOps = await db().select().from(operations);
    expect(allOps).toHaveLength(2);
    const bucket5 = Math.floor(NOW.getTime() / (5 * 60_000));
    expect(allOps.map((o) => o.idempotencyKey)).toContain(
      `warm-sync:sit_interval_change:5:${String(bucket5)}`,
    );
  });

  it("rejects archiving or clearing a legacy S3 target bound to a warm-failover site via BackupSettingsService", async () => {
    const isolated = createDatabaseClient({ mode: "pglite" });
    try {
      await isolated.migrate();
      await isolated.db.insert(platformInstallations).values({ id: "pin_bs", name: "BS Test" });
      await isolated.db.insert(clusters).values({ id: "cls_bs", name: "BS Cluster", slug: "bs-cluster" });
      await isolated.db.insert(organizations).values({
        id: "org_bs",
        platformInstallationId: "pin_bs",
        name: "BS Org",
        slug: "bs-org",
      });
      await isolated.db.insert(users).values({
        id: "usr_bs_admin",
        email: "admin@bs.example.test",
        name: "BS Admin",
        platformRole: "infrastructure_admin",
      });
      await isolated.db.insert(hosts).values({
        id: "hst_bs",
        platformInstallationId: "pin_bs",
        clusterId: "cls_bs",
        name: "bs-host",
        hostname: "bs-host.test",
        ipv4Address: "203.0.113.50",
        status: "ready",
        transportMode: "local-uds",
        totalCpuMilli: 4000,
        totalMemoryBytes: "4294967296",
        totalStorageBytes: "53687091200",
      });
      await isolated.db.insert(hostAllocations).values({
        id: "hal_bs",
        hostId: "hst_bs",
        organizationId: "org_bs",
        status: "active",
      });

      const targetsService = new BackupTargetsService(
        isolated,
        makeExecutor(async () => ({ outcome: "ok", problem: null })),
        RUNTIME_CONFIG,
      );
      const settingsService = new BackupSettingsService(isolated, RUNTIME_CONFIG, targetsService);

      // Save initial legacy S3 target.
      await settingsService.save(
        {
          endpoint: "https://s3-legacy.example.test",
          region: "eu-south-1",
          bucket: "legacy-warm-bucket",
          prefix: "legacy",
          accessKeyId: "AKIALEGACYTEST1",
          secretAccessKey: "test-secret-do-not-log-legacy",
          scheduleHourUtc: 2,
          retentionDays: 14,
        },
        "usr_bs_admin",
      );
      const [legacyTarget] = await isolated.db
        .select()
        .from(backupTargets)
        .where(eq(backupTargets.legacySettings, true));
      expect(legacyTarget).toBeDefined();

      await isolated.db.insert(sites).values({
        id: "sit_legacy_warm",
        organizationId: "org_bs",
        hostAllocationId: "hal_bs",
        name: "Legacy Warm",
        slug: "legacy-warm",
        status: "ready",
        siteType: "wordpress",
        haTier: "warm-failover",
        warmFailoverTargetId: legacyTarget!.id,
        warmFailoverIntervalMinutes: 15,
      });

      const expectInUse = async (fn: () => Promise<unknown>): Promise<void> => {
        try {
          await fn();
          expect.fail("Expected BACKUP_TARGET_IN_USE");
        } catch (err: unknown) {
          expect(err).toBeInstanceOf(ControlPlaneError);
          const cpErr = err as ControlPlaneError;
          expect(cpErr.code).toBe("BACKUP_TARGET_IN_USE");
          expect(ERROR_CODE_HTTP_STATUS[cpErr.code]).toBe(409);
          expect(cpErr.details).toEqual(
            expect.arrayContaining([
              expect.objectContaining({
                field: "targetId",
                reason: "warm_failover_target_in_use",
              }),
            ]),
          );
        }
      };

      // Location change attempts to archive the bound legacy target.
      await expectInUse(() =>
        settingsService.save(
          {
            endpoint: "https://s3-legacy.example.test",
            region: "eu-south-1",
            bucket: "different-bucket",
            prefix: "new",
            accessKeyId: "AKIALEGACYTEST1",
            scheduleHourUtc: 2,
            retentionDays: 14,
          },
          "usr_bs_admin",
        ),
      );
      // Clear attempts to archive the bound legacy target.
      await expectInUse(() => settingsService.clear("usr_bs_admin"));
    } finally {
      await isolated.close();
    }
  });

  it("discovers orphaned warm_sync sites immediately and prunes expired warm_sync copies on downgraded live sites", async () => {
    const runStartedAt = new Date(NOW.getTime() - 60_000);
    await db()
      .update(backupPolicies)
      .set({
        lastNightlyRunOn: NOW.toISOString().slice(0, 10),
        nightlyRunStartedAt: runStartedAt,
        scheduleHourUtc: 2,
        retentionDays: 14,
      })
      .where(and(eq(backupPolicies.scope, "default_site")));

    // Deleted site with only a recent (1h old) succeeded warm_sync backup -> must be pruned without waiting 14 days.
    await db().insert(siteBackups).values({
      id: "bkp_orphan_warm_1",
      siteId: "sit_orphan_warm",
      kind: "warm_sync",
      status: "succeeded",
      snapshotId: "d".repeat(64),
      startedAt: new Date(NOW.getTime() - 60 * 60_000),
      finishedAt: new Date(NOW.getTime() - 59 * 60_000),
    });

    // Downgraded live site with 2 succeeded warm_sync backups older than 24h -> must be pruned.
    await seedSite({
      id: "sit_downgraded_prune",
      status: "stopped",
      haTier: "single",
      warmFailoverTargetId: null,
      warmFailoverIntervalMinutes: null,
    });
    await db().insert(siteBackups).values([
      {
        id: "bkp_downgraded_nightly_1",
        siteId: "sit_downgraded_prune",
        kind: "nightly",
        status: "succeeded",
        snapshotId: "2".repeat(64),
        startedAt: NOW,
        finishedAt: NOW,
      },
      {
        id: "bkp_downgraded_warm_1",
        siteId: "sit_downgraded_prune",
        kind: "warm_sync",
        status: "succeeded",
        snapshotId: "e".repeat(64),
        startedAt: new Date(NOW.getTime() - 25 * 60 * 60_000),
        finishedAt: new Date(NOW.getTime() - 25 * 60 * 60_000),
      },
      {
        id: "bkp_downgraded_warm_2",
        siteId: "sit_downgraded_prune",
        kind: "warm_sync",
        status: "succeeded",
        snapshotId: "f".repeat(64),
        startedAt: new Date(NOW.getTime() - 26 * 60 * 60_000),
        finishedAt: new Date(NOW.getTime() - 26 * 60 * 60_000),
      },
    ]);

    // Downgraded live site with only 1 succeeded warm_sync copy -> selectExpired keeps it, so no no-op prune is queued.
    await seedSite({
      id: "sit_downgraded_keep_last",
      status: "stopped",
      haTier: "single",
      warmFailoverTargetId: null,
      warmFailoverIntervalMinutes: null,
    });
    await db().insert(siteBackups).values([
      {
        id: "bkp_keep_last_nightly_1",
        siteId: "sit_downgraded_keep_last",
        kind: "nightly",
        status: "succeeded",
        snapshotId: "3".repeat(64),
        startedAt: NOW,
        finishedAt: NOW,
      },
      {
        id: "bkp_keep_last_warm_1",
        siteId: "sit_downgraded_keep_last",
        kind: "warm_sync",
        status: "succeeded",
        snapshotId: "1".repeat(64),
        startedAt: new Date(NOW.getTime() - 25 * 60 * 60_000),
        finishedAt: new Date(NOW.getTime() - 25 * 60 * 60_000),
      },
    ]);

    const appNightsStub = { run: vi.fn().mockResolvedValue(false) };
    const backupScheduler = new BackupSchedulerService(
      dbClient,
      RUNTIME_CONFIG,
      outboxWorker,
      appNightsStub as unknown as ConstructorParameters<typeof BackupSchedulerService>[3],
    );

    await backupScheduler.tick(NOW);

    const pruneOps = await db()
      .select()
      .from(operations)
      .where(eq(operations.kind, "site.backups.prune"));
    expect(pruneOps.map((op) => op.resourceId).sort()).toEqual([
      "sit_downgraded_prune",
      "sit_orphan_warm",
    ]);
    expect(triggerAsync).toHaveBeenCalledTimes(1);
  });
});
