import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  backupTargets,
  bumpSiteFencingEpochTransactional,
  clusters,
  countSitesUsingWarmFailoverTarget,
  createDatabaseClient,
  deleteBackupTargetIfUnreferenced,
  eq,
  hostAllocations,
  hosts,
  insertSiteBackup,
  listHostedSitesForHost,
  listSiteBackups,
  listSitesDueForWarmFailoverSync,
  nodePools,
  organizations,
  platformInstallations,
  resolveMigrationsDirectory,
  siteBackups,
  sites,
  sql,
  touchSiteLastWarmSyncAt,
  updateSiteAvailabilityTransactional,
  type DatabaseClient,
} from "../src/index.js";

describe("@hosting-panel/database — 0054 site warm failover migration & repository (FEAT-78)", () => {
  let client: DatabaseClient;
  const db = () => client.db;

  beforeAll(async () => {
    client = createDatabaseClient({ mode: "pglite" });
    await client.migrate();

    await db().insert(platformInstallations).values({ id: "pin_swf", name: "SWF Test" });
    await db().insert(clusters).values({
      id: "cls_swf",
      name: "SWF Cluster",
      slug: "swf-cluster",
    });
    await db().insert(organizations).values({
      id: "org_swf",
      platformInstallationId: "pin_swf",
      name: "SWF Org",
      slug: "swf-org",
    });
    await db().insert(nodePools).values([
      { id: "pool_swf_1", clusterId: "cls_swf", name: "Pool 1", slug: "pool-1" },
      { id: "pool_swf_del", clusterId: "cls_swf", name: "Pool Delete", slug: "pool-delete" },
    ]);
    await db().insert(hosts).values([
      {
        id: "hst_swf_1",
        platformInstallationId: "pin_swf",
        clusterId: "cls_swf",
        name: "swf-host-1",
        hostname: "swf-host-1.local",
        ipv4Address: "203.0.113.10",
        status: "ready",
        transportMode: "local-uds",
        totalCpuMilli: 4000,
        totalMemoryBytes: "4294967296",
        totalStorageBytes: "53687091200",
      },
      {
        id: "hst_swf_2",
        platformInstallationId: "pin_swf",
        clusterId: "cls_swf",
        name: "swf-host-2",
        hostname: "swf-host-2.local",
        ipv4Address: "203.0.113.20",
        status: "draining",
        transportMode: "remote-outbound",
        totalCpuMilli: 4000,
        totalMemoryBytes: "4294967296",
        totalStorageBytes: "53687091200",
      },
      {
        id: "hst_swf_offline",
        platformInstallationId: "pin_swf",
        clusterId: "cls_swf",
        name: "swf-host-offline",
        hostname: "swf-host-offline.local",
        ipv4Address: "203.0.113.30",
        status: "offline",
        transportMode: "remote-outbound",
        totalCpuMilli: 4000,
        totalMemoryBytes: "4294967296",
        totalStorageBytes: "53687091200",
      },
      {
        id: "hst_swf_maint",
        platformInstallationId: "pin_swf",
        clusterId: "cls_swf",
        name: "swf-host-maint",
        hostname: "swf-host-maint.local",
        ipv4Address: "203.0.113.40",
        status: "maintenance",
        transportMode: "remote-outbound",
        totalCpuMilli: 4000,
        totalMemoryBytes: "4294967296",
        totalStorageBytes: "53687091200",
      },
      {
        id: "hst_swf_pending",
        platformInstallationId: "pin_swf",
        clusterId: "cls_swf",
        name: "swf-host-pending",
        hostname: "swf-host-pending.local",
        ipv4Address: "203.0.113.50",
        status: "ready",
        enrollmentStatus: "pending",
        transportMode: "remote-outbound",
        totalCpuMilli: 4000,
        totalMemoryBytes: "4294967296",
        totalStorageBytes: "53687091200",
      },
    ]);
    await db().insert(hostAllocations).values([
      { id: "hal_swf_1", hostId: "hst_swf_1", organizationId: "org_swf", status: "active" },
      { id: "hal_swf_2", hostId: "hst_swf_2", organizationId: "org_swf", status: "active" },
      { id: "hal_swf_offline", hostId: "hst_swf_offline", organizationId: "org_swf", status: "active" },
      { id: "hal_swf_maint", hostId: "hst_swf_maint", organizationId: "org_swf", status: "active" },
      { id: "hal_swf_pending", hostId: "hst_swf_pending", organizationId: "org_swf", status: "active" },
    ]);
    const s3TargetValues = (id: string, name: string, bucket: string) => {
      const endpoint = "https://s3.example.test";
      const prefix = "warm";
      return {
        id,
        kind: "s3" as const,
        name,
        configJson: {
          endpoint,
          region: "eu-south-1",
          bucket,
          prefix,
          accessKeyId: "AKIA_TEST",
        },
        s3LocationKey: sql`hp_s3_location_key(${endpoint}, ${bucket}, ${prefix})`,
        s3SecretCiphertextBase64: "dGVzdA==",
        s3SecretIvBase64: "dGVzdA==",
        s3SecretAuthTagBase64: "dGVzdA==",
        s3SecretKeyVersion: "v1",
      };
    };

    await db().insert(backupTargets).values([
      s3TargetValues("bkt_swf_1", "Warm S3 Primary", "swf-bucket-1"),
      s3TargetValues("bkt_swf_2", "Warm S3 Secondary", "swf-bucket-2"),
      s3TargetValues("bkt_swf_del", "Warm S3 Deletable", "swf-bucket-del"),
      { ...s3TargetValues("bkt_swf_disabled", "Warm S3 Disabled", "swf-bucket-disabled"), enabled: false },
      {
        ...s3TargetValues("bkt_swf_archived", "Warm S3 Archived", "swf-bucket-archived"),
        enabled: false,
        customerSelectable: false,
        archivedAt: new Date("2026-06-01T00:00:00.000Z"),
      },
      {
        id: "bkt_swf_local",
        kind: "local" as const,
        name: "Warm Local",
        enabled: true,
        configJson: {},
      },
    ]);
  });

  afterAll(async () => {
    await client.close();
  });

  it("applies 0054_site_warm_failover.sql idempotently, sets defaults, and enforces CHECK constraints", async () => {
    const migrationsDir = resolveMigrationsDirectory();
    const migrationFiles = readdirSync(migrationsDir)
      .filter((entry) => entry.endsWith(".sql"))
      .sort((a, b) => a.localeCompare(b));
    const migrationSql = readFileSync(
      path.join(migrationsDir, "0054_site_warm_failover.sql"),
      "utf8",
    );

    const pg = new PGlite();
    await pg.waitReady;
    try {
      for (const file of migrationFiles) {
        if (file === "0054_site_warm_failover.sql") break;
        await pg.exec(readFileSync(path.join(migrationsDir, file), "utf8"));
      }
      await pg.exec(migrationSql);
      await pg.exec(migrationSql);
    } finally {
      await pg.close();
    }

    await db().insert(sites).values({
      id: "site_swf_defaults",
      organizationId: "org_swf",
      hostAllocationId: "hal_swf_1",
      name: "Defaults Site",
      slug: "defaults-site",
    });

    const [defaultRow] = await db()
      .select()
      .from(sites)
      .where(eq(sites.id, "site_swf_defaults"));
    expect(defaultRow).toMatchObject({
      haTier: "single",
      fencingEpoch: 1,
      nodePoolId: null,
      warmFailoverTargetId: null,
      warmFailoverIntervalMinutes: null,
      lastWarmSyncAt: null,
    });

    await expect(
      db().execute(
        sql`UPDATE sites SET ha_tier = 'multi-region' WHERE id = 'site_swf_defaults'`,
      ),
    ).rejects.toThrow();

    await expect(
      db().execute(sql`UPDATE sites SET fencing_epoch = 0 WHERE id = 'site_swf_defaults'`),
    ).rejects.toThrow();

    await expect(
      db().execute(
        sql`UPDATE sites SET warm_failover_interval_minutes = 7 WHERE id = 'site_swf_defaults'`,
      ),
    ).rejects.toThrow();

    for (const interval of [5, 15, 30, 60] as const) {
      await db()
        .update(sites)
        .set({ warmFailoverIntervalMinutes: interval })
        .where(eq(sites.id, "site_swf_defaults"));
    }

    await db()
      .update(sites)
      .set({ haTier: "active-active", warmFailoverIntervalMinutes: null })
      .where(eq(sites.id, "site_swf_defaults"));
    await db()
      .update(sites)
      .set({ haTier: "single" })
      .where(eq(sites.id, "site_swf_defaults"));
  });

  it("allows site_backups kind = 'warm_sync' and rejects unknown kinds", async () => {
    const inserted = await insertSiteBackup(db(), {
      siteId: "site_swf_defaults",
      kind: "warm_sync",
      status: "running",
      operationId: "op_swf_warm_1",
    });

    const history = await listSiteBackups(db(), "site_swf_defaults");
    expect(history.some((row) => row.id === inserted.id && row.kind === "warm_sync")).toBe(true);

    await expect(
      db().execute(
        sql`INSERT INTO site_backups (id, site_id, kind, status) VALUES ('bkp_swf_bad', 'site_swf_defaults', 'unknown_kind', 'running')`,
      ),
    ).rejects.toThrow();

    await db().delete(siteBackups).where(eq(siteBackups.id, inserted.id));
  });

  it("updates availability, advances last_warm_sync_at monotonically, and bumps fencing_epoch", async () => {
    const missing = await updateSiteAvailabilityTransactional(db(), {
      siteId: "site_swf_missing",
      haTier: "warm-failover",
      nodePoolId: "pool_swf_1",
      warmFailoverTargetId: "bkt_swf_1",
      warmFailoverIntervalMinutes: 15,
    });
    expect(missing).toBeNull();

    expect(await bumpSiteFencingEpochTransactional(db(), "site_swf_missing")).toBeNull();

    await db().insert(sites).values({
      id: "site_swf_ops",
      organizationId: "org_swf",
      hostAllocationId: "hal_swf_1",
      name: "Ops Site",
      slug: "ops-site",
    });

    const initialUpdatedAt = new Date("2026-01-01T00:00:00.000Z");
    await db()
      .update(sites)
      .set({ updatedAt: initialUpdatedAt })
      .where(eq(sites.id, "site_swf_ops"));

    const updated = await updateSiteAvailabilityTransactional(db(), {
      siteId: "site_swf_ops",
      haTier: "warm-failover",
      nodePoolId: "pool_swf_1",
      warmFailoverTargetId: "bkt_swf_1",
      warmFailoverIntervalMinutes: 15,
    });
    expect(updated).not.toBeNull();
    expect(updated?.haTier).toBe("warm-failover");
    expect(updated?.nodePoolId).toBe("pool_swf_1");
    expect(updated?.warmFailoverTargetId).toBe("bkt_swf_1");
    expect(updated?.warmFailoverIntervalMinutes).toBe(15);
    expect(updated!.updatedAt.getTime()).toBeGreaterThan(initialUpdatedAt.getTime());

    const t1 = new Date("2026-06-01T10:00:00.000Z");
    const tOlder = new Date("2026-06-01T09:59:00.000Z");
    const tNewer = new Date("2026-06-01T10:30:00.000Z");

    await touchSiteLastWarmSyncAt(db(), "site_swf_ops", t1);
    const [afterT1] = await db().select().from(sites).where(eq(sites.id, "site_swf_ops"));
    expect(afterT1?.lastWarmSyncAt?.toISOString()).toBe(t1.toISOString());

    await touchSiteLastWarmSyncAt(db(), "site_swf_ops", tOlder);
    await touchSiteLastWarmSyncAt(db(), "site_swf_ops", t1);
    const [afterStale] = await db().select().from(sites).where(eq(sites.id, "site_swf_ops"));
    expect(afterStale?.lastWarmSyncAt?.toISOString()).toBe(t1.toISOString());
    expect(afterStale?.updatedAt.getTime()).toBe(afterT1?.updatedAt.getTime());

    await touchSiteLastWarmSyncAt(db(), "site_swf_ops", tNewer);
    const [afterNewer] = await db().select().from(sites).where(eq(sites.id, "site_swf_ops"));
    expect(afterNewer?.lastWarmSyncAt?.toISOString()).toBe(tNewer.toISOString());

    expect(await bumpSiteFencingEpochTransactional(db(), "site_swf_ops")).toBe(2);
    expect(await bumpSiteFencingEpochTransactional(db(), "site_swf_ops")).toBe(3);
  });

  it("lists sites due for warm-failover sync with interval, status, ordering, limit, and host metadata", async () => {
    const now = new Date("2026-07-01T12:00:00.000Z");

    await db().insert(sites).values([
      {
        id: "site_due_never_b",
        organizationId: "org_swf",
        hostAllocationId: "hal_swf_1",
        name: "Never Synced B",
        slug: "never-synced-b",
        status: "ready",
        haTier: "warm-failover",
        warmFailoverTargetId: "bkt_swf_2",
        warmFailoverIntervalMinutes: 5,
        lastWarmSyncAt: null,
      },
      {
        id: "site_due_never_a",
        organizationId: "org_swf",
        hostAllocationId: "hal_swf_2",
        name: "Never Synced A",
        slug: "never-synced-a",
        status: "degraded",
        haTier: "warm-failover",
        warmFailoverTargetId: "bkt_swf_2",
        warmFailoverIntervalMinutes: 15,
        lastWarmSyncAt: null,
      },
      {
        id: "site_due_old",
        organizationId: "org_swf",
        hostAllocationId: "hal_swf_1",
        name: "Old Sync",
        slug: "old-sync",
        status: "ready",
        haTier: "warm-failover",
        warmFailoverTargetId: "bkt_swf_2",
        warmFailoverIntervalMinutes: 30,
        lastWarmSyncAt: new Date("2026-07-01T11:30:00.000Z"),
      },
      {
        id: "site_not_due",
        organizationId: "org_swf",
        hostAllocationId: "hal_swf_1",
        name: "Recent Sync",
        slug: "recent-sync",
        status: "ready",
        haTier: "warm-failover",
        warmFailoverTargetId: "bkt_swf_2",
        warmFailoverIntervalMinutes: 30,
        lastWarmSyncAt: new Date("2026-07-01T11:45:00.000Z"),
      },
      {
        id: "site_skip_stopped",
        organizationId: "org_swf",
        hostAllocationId: "hal_swf_1",
        name: "Stopped Site",
        slug: "stopped-site",
        status: "stopped",
        haTier: "warm-failover",
        warmFailoverTargetId: "bkt_swf_2",
        warmFailoverIntervalMinutes: 5,
        lastWarmSyncAt: null,
      },
      {
        id: "site_skip_single",
        organizationId: "org_swf",
        hostAllocationId: "hal_swf_1",
        name: "Single Site",
        slug: "single-site",
        status: "ready",
        haTier: "single",
        warmFailoverTargetId: "bkt_swf_2",
        warmFailoverIntervalMinutes: 5,
        lastWarmSyncAt: null,
      },
      {
        id: "site_skip_no_target",
        organizationId: "org_swf",
        hostAllocationId: "hal_swf_1",
        name: "No Target Site",
        slug: "no-target-site",
        status: "ready",
        haTier: "warm-failover",
        warmFailoverTargetId: null,
        warmFailoverIntervalMinutes: 5,
        lastWarmSyncAt: null,
      },
      {
        id: "site_skip_no_interval",
        organizationId: "org_swf",
        hostAllocationId: "hal_swf_1",
        name: "No Interval Site",
        slug: "no-interval-site",
        status: "ready",
        haTier: "warm-failover",
        warmFailoverTargetId: "bkt_swf_2",
        warmFailoverIntervalMinutes: null,
        lastWarmSyncAt: null,
      },
      {
        id: "site_a_skip_offline_host",
        organizationId: "org_swf",
        hostAllocationId: "hal_swf_offline",
        name: "Offline Host Site",
        slug: "offline-host-site",
        status: "ready",
        haTier: "warm-failover",
        warmFailoverTargetId: "bkt_swf_2",
        warmFailoverIntervalMinutes: 5,
        lastWarmSyncAt: null,
      },
      {
        id: "site_a_skip_maint_host",
        organizationId: "org_swf",
        hostAllocationId: "hal_swf_maint",
        name: "Maintenance Host Site",
        slug: "maint-host-site",
        status: "ready",
        haTier: "warm-failover",
        warmFailoverTargetId: "bkt_swf_2",
        warmFailoverIntervalMinutes: 5,
        lastWarmSyncAt: null,
      },
      {
        id: "site_a_skip_pending_host",
        organizationId: "org_swf",
        hostAllocationId: "hal_swf_pending",
        name: "Pending Host Site",
        slug: "pending-host-site",
        status: "ready",
        haTier: "warm-failover",
        warmFailoverTargetId: "bkt_swf_2",
        warmFailoverIntervalMinutes: 5,
        lastWarmSyncAt: null,
      },
      {
        id: "site_a_skip_disabled_target",
        organizationId: "org_swf",
        hostAllocationId: "hal_swf_1",
        name: "Disabled Target Site",
        slug: "disabled-target-site",
        status: "ready",
        haTier: "warm-failover",
        warmFailoverTargetId: "bkt_swf_disabled",
        warmFailoverIntervalMinutes: 5,
        lastWarmSyncAt: null,
      },
      {
        id: "site_a_skip_archived_target",
        organizationId: "org_swf",
        hostAllocationId: "hal_swf_1",
        name: "Archived Target Site",
        slug: "archived-target-site",
        status: "ready",
        haTier: "warm-failover",
        warmFailoverTargetId: "bkt_swf_archived",
        warmFailoverIntervalMinutes: 5,
        lastWarmSyncAt: null,
      },
      {
        id: "site_a_skip_local_target",
        organizationId: "org_swf",
        hostAllocationId: "hal_swf_1",
        name: "Local Target Site",
        slug: "local-target-site",
        status: "ready",
        haTier: "warm-failover",
        warmFailoverTargetId: "bkt_swf_local",
        warmFailoverIntervalMinutes: 5,
        lastWarmSyncAt: null,
      },
    ]);

    const due = await listSitesDueForWarmFailoverSync(db(), now);
    // site_due_never_a sits on draining hst_swf_2; ineligible hosts and targets must be excluded before LIMIT.
    // site_swf_ops has lastWarmSyncAt = 2026-06-01T10:30:00Z, older than site_due_old (2026-07-01T11:30:00Z).
    expect(due.map((row) => row.siteId)).toEqual([
      "site_due_never_b",
      "site_swf_ops",
      "site_due_old",
    ]);

    expect(due[0]).toEqual({
      siteId: "site_due_never_b",
      organizationId: "org_swf",
      name: "Never Synced B",
      status: "ready",
      hostId: "hst_swf_1",
      hostStatus: "ready",
      hostTransportMode: "local-uds",
      warmFailoverTargetId: "bkt_swf_2",
      warmFailoverIntervalMinutes: 5,
      lastWarmSyncAt: null,
    });
    expect(due[1]?.siteId).toBe("site_swf_ops");
    expect(due[2]?.siteId).toBe("site_due_old");

    const single = await listSitesDueForWarmFailoverSync(db(), now, 1);
    expect(single.map((row) => row.siteId)).toEqual(["site_due_never_b"]);
    const limited = await listSitesDueForWarmFailoverSync(db(), now, 2);
    expect(limited.map((row) => row.siteId)).toEqual(["site_due_never_b", "site_swf_ops"]);
    expect(await listSitesDueForWarmFailoverSync(db(), now, 0)).toEqual([]);
  });

  it("lists hosted sites per host deterministically, counts target references, and applies ON DELETE SET NULL", async () => {
    await db().insert(sites).values([
      {
        id: "site_host2_second",
        organizationId: "org_swf",
        hostAllocationId: "hal_swf_2",
        name: "Host 2 Second",
        slug: "host2-second",
        siteType: "wordpress",
        haTier: "warm-failover",
        nodePoolId: "pool_swf_del",
        warmFailoverTargetId: "bkt_swf_del",
        fencingEpoch: 4,
        createdAt: new Date("2026-08-02T00:00:00.000Z"),
      },
      {
        id: "site_host2_first_b",
        organizationId: "org_swf",
        hostAllocationId: "hal_swf_2",
        name: "Host 2 First B",
        slug: "host2-first-b",
        createdAt: new Date("2026-08-01T00:00:00.000Z"),
      },
      {
        id: "site_host2_first_a",
        organizationId: "org_swf",
        hostAllocationId: "hal_swf_2",
        name: "Host 2 First A",
        slug: "host2-first-a",
        createdAt: new Date("2026-08-01T00:00:00.000Z"),
      },
    ]);

    const hosted = await listHostedSitesForHost(db(), "hst_swf_2");
    expect(hosted.map((row) => row.siteId)).toEqual([
      "site_host2_first_a",
      "site_host2_first_b",
      "site_host2_second",
      "site_due_never_a",
    ]);
    expect(hosted[2]).toEqual({
      siteId: "site_host2_second",
      organizationId: "org_swf",
      name: "Host 2 Second",
      slug: "host2-second",
      status: "ready",
      siteType: "wordpress",
      hostAllocationId: "hal_swf_2",
      haTier: "warm-failover",
      nodePoolId: "pool_swf_del",
      warmFailoverTargetId: "bkt_swf_del",
      fencingEpoch: 4,
    });

    expect(await countSitesUsingWarmFailoverTarget(db(), "bkt_swf_del")).toBe(1);
    expect(await countSitesUsingWarmFailoverTarget(db(), "bkt_swf_1")).toBe(1);
    expect(await deleteBackupTargetIfUnreferenced(db(), "bkt_swf_del")).toBe("in_use");
    expect(await countSitesUsingWarmFailoverTarget(db(), "bkt_swf_del")).toBe(1);
    const [retainedTarget] = await db()
      .select({ id: backupTargets.id })
      .from(backupTargets)
      .where(eq(backupTargets.id, "bkt_swf_del"));
    expect(retainedTarget?.id).toBe("bkt_swf_del");

    await db().delete(nodePools).where(eq(nodePools.id, "pool_swf_del"));
    await db().delete(backupTargets).where(eq(backupTargets.id, "bkt_swf_del"));

    const [afterDelete] = await db()
      .select()
      .from(sites)
      .where(eq(sites.id, "site_host2_second"));
    expect(afterDelete?.nodePoolId).toBeNull();
    expect(afterDelete?.warmFailoverTargetId).toBeNull();
    expect(await countSitesUsingWarmFailoverTarget(db(), "bkt_swf_del")).toBe(0);
  });
});
