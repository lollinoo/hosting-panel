import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  PLATFORM_OPS_ORG_ID,
  type SharedReadinessReport,
} from "@hosting-panel/contracts";
import {
  DEFAULT_CLUSTER_ID,
  DEFAULT_FAULT_DOMAIN_ID,
  DEFAULT_NODE_POOL_ID,
  SiteHostAllocationError,
  auditEvents,
  createCluster,
  createDatabaseClient,
  createFaultDomain,
  createNodePool,
  createSiteTransactional,
  ensureDefaultNodePool,
  ensureSiteHostAllocationTransactional,
  eq,
  findSiteHostInfo,
  hostAllocations,
  hosts,
  listOccupiedDedicatedHostIds,
  listSiteHostsBySiteIds,
  nodePools,
  organizations,
  platformInstallations,
  resolveMigrationsDirectory,
  resourceQuotas,
  updateHostSharedReadiness,
  type DatabaseClient,
} from "../src/index.js";

function makeReadiness(
  overrides?: Partial<{
    ready: boolean;
    diskQuotaPassed: boolean;
    isolatedNetworksPassed: boolean;
  }>,
): SharedReadinessReport {
  const ready = overrides?.ready ?? true;
  const diskQuotaPassed = overrides?.diskQuotaPassed ?? ready;
  const isolatedNetworksPassed = overrides?.isolatedNetworksPassed ?? true;
  return {
    ready,
    checkedAt: "2026-12-18T12:00:00.000Z",
    diskQuotaBackend: diskQuotaPassed ? "xfs-pquota" : "none",
    gates: {
      diskQuota: { passed: diskQuotaPassed, detail: diskQuotaPassed ? "XFS pquota active" : "Missing pquota" },
      cgroupV2: { passed: true, detail: "cgroup v2 unified" },
      usernsAndHardening: { passed: true, detail: "userns-remap active" },
      isolatedNetworks: {
        passed: isolatedNetworksPassed,
        detail: isolatedNetworksPassed ? "nftables isolation active" : "nftables missing",
      },
      catalogOnlyPolicy: { passed: true, detail: "catalog-only enforced" },
    },
  };
}

describe("@hosting-panel/database — Migration 0051 Idempotency & Rollback Compatibility", () => {
  it("applies 0051 idempotently on pre-existing terminal rows and stays rollback-compatible", async () => {
    const pg = new PGlite();
    await pg.waitReady;
    try {
      const migrationsDir = resolveMigrationsDirectory();
      const files = readdirSync(migrationsDir)
        .filter((f) => f.endsWith(".sql"))
        .sort((a, b) => a.localeCompare(b));

      for (const file of files) {
        if (file === "0051_admin_terminal_session_host.sql") break;
        await pg.exec(readFileSync(path.join(migrationsDir, file), "utf8"));
      }

      // Insert a pre-0051 terminal session row (previous release schema)
      await pg.exec(`
        INSERT INTO admin_terminal_sessions (id, user_id, site_id, organization_id, container_name)
        VALUES ('term_pre_0051', 'u_1', 'site_1', 'org_1', 'hp_svc_1');
      `);

      const migration0051 = readFileSync(
        path.join(migrationsDir, "0051_admin_terminal_session_host.sql"),
        "utf8",
      );
      await pg.exec(migration0051);
      // Re-run must be completely idempotent
      await pg.exec(migration0051);

      const preRow = await pg.query<{ id: string; host_id: string | null }>(
        "SELECT id, host_id FROM admin_terminal_sessions WHERE id = 'term_pre_0051'",
      );
      expect(preRow.rows[0]).toEqual({ id: "term_pre_0051", host_id: null });

      // Rollback-compatible INSERT omitting host_id still works
      await pg.exec(`
        INSERT INTO admin_terminal_sessions (id, user_id, site_id, organization_id, container_name)
        VALUES ('term_rb_0051', 'u_1', 'site_2', 'org_1', 'hp_svc_2');
      `);
      const rbRow = await pg.query<{ id: string; host_id: string | null }>(
        "SELECT id, host_id FROM admin_terminal_sessions WHERE id = 'term_rb_0051'",
      );
      expect(rbRow.rows[0]).toEqual({ id: "term_rb_0051", host_id: null });

      // Verify intentionally no FK constraint on admin_terminal_sessions.host_id
      const fkRes = await pg.query<{ conname: string }>(`
        SELECT conname FROM pg_constraint
        WHERE conrelid = 'admin_terminal_sessions'::regclass AND contype = 'f'
      `);
      expect(fkRes.rows).toEqual([]);
    } finally {
      await pg.close();
    }
  }, 60_000);
});

describe("@hosting-panel/database — Multi-Host Site Allocation & Host Lookup Helpers", () => {
  let client: DatabaseClient;

  beforeEach(async () => {
    client = createDatabaseClient({ mode: "pglite" });
    await client.migrate();
    await ensureDefaultNodePool(client.db);

    await client.db.insert(platformInstallations).values({
      id: "pi_multi",
      name: "Multi-Node Test",
    });

    await client.db.insert(organizations).values([
      {
        id: "org_alpha",
        platformInstallationId: "pi_multi",
        name: "Alpha Org",
        slug: "alpha-org",
        status: "active",
      },
      {
        id: "org_beta",
        platformInstallationId: "pi_multi",
        name: "Beta Org",
        slug: "beta-org",
        status: "active",
      },
      {
        id: "org_deleted",
        platformInstallationId: "pi_multi",
        name: "Deleted Org",
        slug: "deleted-org",
        status: "active",
        deletedAt: new Date("2026-12-01T00:00:00Z"),
      },
      {
        id: PLATFORM_OPS_ORG_ID,
        platformInstallationId: "pi_multi",
        name: "Platform Infrastructure Operations",
        slug: "platform-ops",
        status: "active",
      },
    ]);
  });

  afterEach(async () => {
    await client.close();
  });

  async function insertHost(overrides: Partial<typeof hosts.$inferInsert> & { id: string; hostname: string }) {
    const [row] = await client.db
      .insert(hosts)
      .values({
        platformInstallationId: "pi_multi",
        name: overrides.id,
        ipv4Address: "198.51.100.10",
        status: "ready",
        hostingMode: "dedicated",
        totalCpuMilli: 4000,
        totalMemoryBytes: "8589934592",
        totalStorageBytes: "53687091200",
        securityReviewed: false,
        sharedApproved: false,
        clusterId: DEFAULT_CLUSTER_ID,
        faultDomainId: DEFAULT_FAULT_DOMAIN_ID,
        transportMode: "remote-outbound",
        enrollmentStatus: "enrolled",
        nodePoolId: DEFAULT_NODE_POOL_ID,
        ...overrides,
      })
      .returning();
    return row!;
  }

  it("1. allows one customer org to hold active allocations simultaneously on Host A and Host B and deduplicates repeat calls", async () => {
    await insertHost({ id: "hst_a", hostname: "worker-a.internal" });
    await insertHost({ id: "hst_b", hostname: "worker-b.internal" });

    const allocA = await ensureSiteHostAllocationTransactional(client.db, {
      hostId: "hst_a",
      organizationId: "org_alpha",
    });
    expect(allocA.created).toBe(true);
    expect(allocA.allocation.hostId).toBe("hst_a");
    expect(allocA.allocation.organizationId).toBe("org_alpha");
    expect(allocA.allocation.hostingMode).toBe("dedicated");
    expect(allocA.allocation.dedicatedScope).toBe(true);
    expect(allocA.allocation.status).toBe("active");
    expect(allocA.host.id).toBe("hst_a");

    const allocB = await ensureSiteHostAllocationTransactional(client.db, {
      hostId: "hst_b",
      organizationId: "org_alpha",
    });
    expect(allocB.created).toBe(true);
    expect(allocB.allocation.hostId).toBe("hst_b");
    expect(allocB.allocation.organizationId).toBe("org_alpha");
    expect(allocB.allocation.id).not.toBe(allocA.allocation.id);

    const quotasBeforeRepeat = await client.db.select().from(resourceQuotas);
    const auditsBeforeRepeat = await client.db.select().from(auditEvents);
    expect(quotasBeforeRepeat).toHaveLength(2);

    // Repeating for the same (org_alpha, hst_a) deduplicates cleanly without new rows
    const repeatA = await ensureSiteHostAllocationTransactional(client.db, {
      hostId: "hst_a",
      organizationId: "org_alpha",
    });
    expect(repeatA.created).toBe(false);
    expect(repeatA.allocation.id).toBe(allocA.allocation.id);
    expect(repeatA.host.id).toBe("hst_a");

    expect(
      await client.db
        .select()
        .from(hostAllocations)
        .where(eq(hostAllocations.organizationId, "org_alpha")),
    ).toHaveLength(2);
    expect(await client.db.select().from(resourceQuotas)).toHaveLength(quotasBeforeRepeat.length);
    expect(await client.db.select().from(auditEvents)).toHaveLength(auditsBeforeRepeat.length);
  });

  it("2. supports running inside an outer transaction and rolls back when the outer transaction aborts", async () => {
    await insertHost({ id: "hst_tx", hostname: "worker-tx.internal" });

    await expect(
      client.db.transaction(async (tx) => {
        const res = await ensureSiteHostAllocationTransactional(tx, {
          hostId: "hst_tx",
          organizationId: "org_alpha",
        });
        expect(res.created).toBe(true);

        const replay = await ensureSiteHostAllocationTransactional(tx, {
          hostId: "hst_tx",
          organizationId: "org_alpha",
        });
        expect(replay.created).toBe(false);
        expect(replay.allocation.id).toBe(res.allocation.id);

        throw new Error("abort outer transaction");
      }),
    ).rejects.toThrow("abort outer transaction");

    expect(await client.db.select().from(hostAllocations)).toHaveLength(0);
    expect(await client.db.select().from(resourceQuotas)).toHaveLength(0);
  });

  it("3. rejects Org 2 on a dedicated host occupied by Org 1 (AC-F1-01) and on a pinned dedicated pool", async () => {
    await insertHost({ id: "hst_ded_1", hostname: "ded-1.internal" });

    await ensureSiteHostAllocationTransactional(client.db, {
      hostId: "hst_ded_1",
      organizationId: "org_alpha",
    });

    await expect(
      ensureSiteHostAllocationTransactional(client.db, {
        hostId: "hst_ded_1",
        organizationId: "org_beta",
      }),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof SiteHostAllocationError &&
        err.code === "DEDICATED_HOST_OCCUPIED" &&
        err.reason === "dedicated_host_occupied",
    );

    // Pinned dedicated pool rejects another org even on a host with zero allocations yet
    const pinnedPool = await createNodePool(client.db, {
      clusterId: DEFAULT_CLUSTER_ID,
      name: "Alpha Dedicated Pool",
      slug: "alpha-dedicated",
      isolationPolicy: "dedicated",
      dedicatedOrganizationId: "org_alpha",
    });
    await insertHost({
      id: "hst_pinned",
      hostname: "pinned.internal",
      nodePoolId: pinnedPool.id,
    });

    await expect(
      ensureSiteHostAllocationTransactional(client.db, {
        hostId: "hst_pinned",
        organizationId: "org_beta",
      }),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof SiteHostAllocationError &&
        err.code === "DEDICATED_HOST_OCCUPIED" &&
        err.reason === "dedicated_host_occupied",
    );

    // The pinned org itself is admitted
    const pinnedOk = await ensureSiteHostAllocationTransactional(client.db, {
      hostId: "hst_pinned",
      organizationId: "org_alpha",
    });
    expect(pinnedOk.created).toBe(true);
    expect(pinnedOk.allocation.hostingMode).toBe("dedicated");
    expect(pinnedOk.allocation.dedicatedScope).toBe(true);
  });

  it("4. admits multiple orgs onto a host in an active shared pool when shared-ready and rejects when not ready or pool inactive", async () => {
    const sharedPool = await createNodePool(client.db, {
      clusterId: DEFAULT_CLUSTER_ID,
      name: "Shared Pool",
      slug: "shared-pool",
      isolationPolicy: "shared",
      allowCustomCompose: false,
    });

    // Host still has hostingMode="dedicated" and securityReviewed/sharedApproved=false (normal for pool-based shared nodes)
    await insertHost({
      id: "hst_shared",
      hostname: "shared-worker.internal",
      hostingMode: "dedicated",
      securityReviewed: false,
      sharedApproved: false,
      nodePoolId: sharedPool.id,
      sharedReadinessSnapshot: null,
    });

    // Missing snapshot -> SHARED_MODE_GATED
    await expect(
      ensureSiteHostAllocationTransactional(client.db, {
        hostId: "hst_shared",
        organizationId: "org_alpha",
      }),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof SiteHostAllocationError &&
        err.code === "SHARED_MODE_GATED" &&
        err.reason === "shared_mode_gated" &&
        (err.failedGates?.length ?? 0) === 5,
    );

    // Snapshot with ready: false -> SHARED_MODE_GATED
    await updateHostSharedReadiness(client.db, {
      hostId: "hst_shared",
      snapshot: makeReadiness({ ready: false }),
    });
    await expect(
      ensureSiteHostAllocationTransactional(client.db, {
        hostId: "hst_shared",
        organizationId: "org_alpha",
      }),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof SiteHostAllocationError &&
        err.code === "SHARED_MODE_GATED" &&
        err.reason === "shared_mode_gated" &&
        err.failedGates?.includes("diskQuota") === true,
    );

    // Snapshot with ready: true but one gate failing -> SHARED_MODE_GATED
    await updateHostSharedReadiness(client.db, {
      hostId: "hst_shared",
      snapshot: makeReadiness({ ready: true, isolatedNetworksPassed: false }),
    });
    await expect(
      ensureSiteHostAllocationTransactional(client.db, {
        hostId: "hst_shared",
        organizationId: "org_alpha",
      }),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof SiteHostAllocationError &&
        err.code === "SHARED_MODE_GATED" &&
        err.reason === "shared_mode_gated" &&
        err.failedGates?.includes("isolatedNetworks") === true,
    );

    // Passing readiness report -> Org 1 and Org 2 both admitted with hostingMode="shared", dedicatedScope=false
    await updateHostSharedReadiness(client.db, {
      hostId: "hst_shared",
      snapshot: makeReadiness({ ready: true }),
    });

    // allowSharedPoolReady: false still enforces standalone host flags -> SHARED_MODE_GATED
    await expect(
      ensureSiteHostAllocationTransactional(client.db, {
        hostId: "hst_shared",
        organizationId: "org_alpha",
        allowSharedPoolReady: false,
      }),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof SiteHostAllocationError &&
        err.code === "SHARED_MODE_GATED" &&
        err.reason === "shared_mode_gated",
    );

    const alphaShared = await ensureSiteHostAllocationTransactional(client.db, {
      hostId: "hst_shared",
      organizationId: "org_alpha",
    });
    expect(alphaShared.created).toBe(true);
    expect(alphaShared.allocation.hostingMode).toBe("shared");
    expect(alphaShared.allocation.dedicatedScope).toBe(false);

    const betaShared = await ensureSiteHostAllocationTransactional(client.db, {
      hostId: "hst_shared",
      organizationId: "org_beta",
    });
    expect(betaShared.created).toBe(true);
    expect(betaShared.allocation.hostingMode).toBe("shared");
    expect(betaShared.allocation.dedicatedScope).toBe(false);

    // Draining/disabled pool refuses new orgs with HOST_POLICY_DENIED / pool_not_active
    await client.db
      .update(nodePools)
      .set({ status: "draining" })
      .where(eq(nodePools.id, sharedPool.id));

    await expect(
      ensureSiteHostAllocationTransactional(client.db, {
        hostId: "hst_shared",
        organizationId: PLATFORM_OPS_ORG_ID,
      }),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof SiteHostAllocationError &&
        err.code === "HOST_POLICY_DENIED" &&
        err.reason === "pool_not_active",
    );

    // Existing org on draining pool is ALSO rejected with HOST_POLICY_DENIED / pool_not_active (no stale bypass)
    await expect(
      ensureSiteHostAllocationTransactional(client.db, {
        hostId: "hst_shared",
        organizationId: "org_alpha",
      }),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof SiteHostAllocationError &&
        err.code === "HOST_POLICY_DENIED" &&
        err.reason === "pool_not_active",
    );

    // Re-activate pool, then fail shared readiness -> existing org is rejected with SHARED_MODE_GATED
    await client.db
      .update(nodePools)
      .set({ status: "active" })
      .where(eq(nodePools.id, sharedPool.id));
    await updateHostSharedReadiness(client.db, {
      hostId: "hst_shared",
      snapshot: makeReadiness({ ready: false }),
    });
    await expect(
      ensureSiteHostAllocationTransactional(client.db, {
        hostId: "hst_shared",
        organizationId: "org_alpha",
      }),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof SiteHostAllocationError &&
        err.code === "SHARED_MODE_GATED" &&
        err.reason === "shared_mode_gated",
    );

    // Restore shared readiness, then drain host -> existing org is rejected with HOST_POLICY_DENIED / host_not_ready
    await updateHostSharedReadiness(client.db, {
      hostId: "hst_shared",
      snapshot: makeReadiness({ ready: true }),
    });
    await client.db
      .update(hosts)
      .set({ status: "drained" })
      .where(eq(hosts.id, "hst_shared"));
    await expect(
      ensureSiteHostAllocationTransactional(client.db, {
        hostId: "hst_shared",
        organizationId: "org_alpha",
      }),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof SiteHostAllocationError &&
        err.code === "HOST_POLICY_DENIED" &&
        err.reason === "host_not_ready",
    );

    // Restore host to ready -> existing org deduplicates cleanly again
    await client.db
      .update(hosts)
      .set({ status: "ready" })
      .where(eq(hosts.id, "hst_shared"));
    const alphaExisting = await ensureSiteHostAllocationTransactional(client.db, {
      hostId: "hst_shared",
      organizationId: "org_alpha",
    });
    expect(alphaExisting.created).toBe(false);
    expect(alphaExisting.allocation.id).toBe(alphaShared.allocation.id);
  });

  it("5. preserves PLATFORM_OPS_ORG_ID exception on dedicated hosts and dedicated pools", async () => {
    await insertHost({ id: "hst_ops_1", hostname: "ops-1.internal" });
    await insertHost({ id: "hst_ops_2", hostname: "ops-2.internal" });

    // PLATFORM_OPS_ORG_ID allocates first on hst_ops_1 -> customer org_alpha is still admitted
    const opsFirst = await ensureSiteHostAllocationTransactional(client.db, {
      hostId: "hst_ops_1",
      organizationId: PLATFORM_OPS_ORG_ID,
    });
    expect(opsFirst.created).toBe(true);

    const alphaAfterOps = await ensureSiteHostAllocationTransactional(client.db, {
      hostId: "hst_ops_1",
      organizationId: "org_alpha",
    });
    expect(alphaAfterOps.created).toBe(true);

    // Customer org_alpha allocates first on hst_ops_2 -> PLATFORM_OPS_ORG_ID is still admitted
    await ensureSiteHostAllocationTransactional(client.db, {
      hostId: "hst_ops_2",
      organizationId: "org_alpha",
    });
    const opsAfterAlpha = await ensureSiteHostAllocationTransactional(client.db, {
      hostId: "hst_ops_2",
      organizationId: PLATFORM_OPS_ORG_ID,
    });
    expect(opsAfterAlpha.created).toBe(true);

    // Pinned dedicated pool for org_alpha still admits PLATFORM_OPS_ORG_ID
    const pinnedPool = await createNodePool(client.db, {
      clusterId: DEFAULT_CLUSTER_ID,
      name: "Pinned Pool Ops",
      slug: "pinned-pool-ops",
      isolationPolicy: "dedicated",
      dedicatedOrganizationId: "org_alpha",
    });
    await insertHost({
      id: "hst_ops_pinned",
      hostname: "ops-pinned.internal",
      nodePoolId: pinnedPool.id,
    });

    const opsOnPinned = await ensureSiteHostAllocationTransactional(client.db, {
      hostId: "hst_ops_pinned",
      organizationId: PLATFORM_OPS_ORG_ID,
    });
    expect(opsOnPinned.created).toBe(true);
  });

  it("6. handles standalone hosts (nodePoolId = null) and validates missing/deleted orgs, missing/non-ready/revoked hosts", async () => {
    await insertHost({
      id: "hst_standalone_ded",
      hostname: "standalone-ded.internal",
      nodePoolId: null,
      hostingMode: "dedicated",
    });
    await insertHost({
      id: "hst_standalone_shared_gated",
      hostname: "standalone-shared-gated.internal",
      nodePoolId: null,
      hostingMode: "shared",
      securityReviewed: false,
      sharedApproved: false,
    });
    await insertHost({
      id: "hst_standalone_shared_ok",
      hostname: "standalone-shared-ok.internal",
      nodePoolId: null,
      hostingMode: "shared",
      securityReviewed: true,
      sharedApproved: true,
    });
    await insertHost({
      id: "hst_drained",
      hostname: "drained.internal",
      status: "drained",
    });
    await insertHost({
      id: "hst_revoked",
      hostname: "revoked.internal",
      enrollmentStatus: "revoked",
    });

    // Standalone dedicated enforces AC-F1-01
    const dedOk = await ensureSiteHostAllocationTransactional(client.db, {
      hostId: "hst_standalone_ded",
      organizationId: "org_alpha",
    });
    expect(dedOk.allocation.hostingMode).toBe("dedicated");
    expect(dedOk.allocation.dedicatedScope).toBe(true);
    await expect(
      ensureSiteHostAllocationTransactional(client.db, {
        hostId: "hst_standalone_ded",
        organizationId: "org_beta",
      }),
    ).rejects.toMatchObject({ code: "DEDICATED_HOST_OCCUPIED", reason: "dedicated_host_occupied" });

    // Standalone shared without approval -> SHARED_MODE_GATED
    await expect(
      ensureSiteHostAllocationTransactional(client.db, {
        hostId: "hst_standalone_shared_gated",
        organizationId: "org_alpha",
      }),
    ).rejects.toMatchObject({ code: "SHARED_MODE_GATED", reason: "shared_mode_gated" });

    // Standalone shared with securityReviewed && sharedApproved -> admits multiple orgs
    const s1 = await ensureSiteHostAllocationTransactional(client.db, {
      hostId: "hst_standalone_shared_ok",
      organizationId: "org_alpha",
    });
    const s2 = await ensureSiteHostAllocationTransactional(client.db, {
      hostId: "hst_standalone_shared_ok",
      organizationId: "org_beta",
    });
    expect(s1.allocation.hostingMode).toBe("shared");
    expect(s1.allocation.dedicatedScope).toBe(false);
    expect(s2.allocation.hostingMode).toBe("shared");
    expect(s2.allocation.dedicatedScope).toBe(false);

    // Missing / deleted org and missing / draining / revoked host
    await expect(
      ensureSiteHostAllocationTransactional(client.db, {
        hostId: "hst_standalone_ded",
        organizationId: "org_missing",
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND", reason: "organization_not_found" });

    await expect(
      ensureSiteHostAllocationTransactional(client.db, {
        hostId: "hst_standalone_ded",
        organizationId: "org_deleted",
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND", reason: "organization_not_found" });

    await expect(
      ensureSiteHostAllocationTransactional(client.db, {
        hostId: "hst_missing",
        organizationId: "org_alpha",
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND", reason: "host_not_found" });

    await expect(
      ensureSiteHostAllocationTransactional(client.db, {
        hostId: "hst_drained",
        organizationId: "org_alpha",
      }),
    ).rejects.toMatchObject({ code: "HOST_POLICY_DENIED", reason: "host_not_ready" });

    await expect(
      ensureSiteHostAllocationTransactional(client.db, {
        hostId: "hst_revoked",
        organizationId: "org_alpha",
      }),
    ).rejects.toMatchObject({ code: "HOST_POLICY_DENIED", reason: "host_revoked" });
  });

  it("7. listOccupiedDedicatedHostIds tracks pending/active/suspended non-platform allocations and excludes target org", async () => {
    await insertHost({ id: "hst_active_alpha", hostname: "active-alpha.internal" });
    await insertHost({ id: "hst_pending_alpha", hostname: "pending-alpha.internal" });
    await insertHost({ id: "hst_suspended_beta", hostname: "suspended-beta.internal" });
    await insertHost({ id: "hst_released_beta", hostname: "released-beta.internal" });
    await insertHost({ id: "hst_ops_only", hostname: "ops-only.internal" });
    await insertHost({ id: "hst_free", hostname: "free.internal" });

    await client.db.insert(hostAllocations).values([
      {
        id: "alloc_1",
        hostId: "hst_active_alpha",
        organizationId: "org_alpha",
        status: "active",
        hostingMode: "dedicated",
        dedicatedScope: true,
      },
      {
        id: "alloc_2",
        hostId: "hst_pending_alpha",
        organizationId: "org_alpha",
        status: "pending",
        hostingMode: "dedicated",
        dedicatedScope: true,
      },
      {
        id: "alloc_3",
        hostId: "hst_suspended_beta",
        organizationId: "org_beta",
        status: "suspended",
        hostingMode: "dedicated",
        dedicatedScope: true,
      },
      {
        id: "alloc_4",
        hostId: "hst_released_beta",
        organizationId: "org_beta",
        status: "released",
        hostingMode: "dedicated",
        dedicatedScope: true,
      },
      {
        id: "alloc_5",
        hostId: "hst_ops_only",
        organizationId: PLATFORM_OPS_ORG_ID,
        status: "active",
        hostingMode: "dedicated",
        dedicatedScope: true,
      },
    ]);

    const occupiedForAlpha = await listOccupiedDedicatedHostIds(client.db, "org_alpha");
    expect([...occupiedForAlpha].sort()).toEqual(["hst_suspended_beta"]);

    const occupiedForBeta = await listOccupiedDedicatedHostIds(client.db, "org_beta");
    expect([...occupiedForBeta].sort()).toEqual(["hst_active_alpha", "hst_pending_alpha"]);

    const occupiedAll = await listOccupiedDedicatedHostIds(client.db);
    expect([...occupiedAll].sort()).toEqual([
      "hst_active_alpha",
      "hst_pending_alpha",
      "hst_suspended_beta",
    ]);
  });

  it("8. findSiteHostInfo and listSiteHostsBySiteIds join sites -> hostAllocations -> hosts -> leftJoin(faultDomains)", async () => {
    const euCluster = await createCluster(client.db, {
      name: "EU Cluster",
      slug: "eu-cluster",
    });
    const euFd = await createFaultDomain(client.db, {
      clusterId: euCluster.id,
      name: "Frankfurt AZ-1",
      slug: "fra-az1",
      providerLabel: "hetzner",
    });

    await insertHost({
      id: "hst_eu_1",
      hostname: "eu-worker-1.example.com",
      clusterId: euCluster.id,
      faultDomainId: euFd.id,
      transportMode: "remote-outbound",
      enrollmentStatus: "enrolled",
      status: "ready",
      nodePoolId: DEFAULT_NODE_POOL_ID,
    });
    await insertHost({
      id: "hst_no_fd",
      hostname: "local-cp.example.com",
      clusterId: DEFAULT_CLUSTER_ID,
      faultDomainId: null,
      transportMode: "local-uds",
      enrollmentStatus: "enrolled",
      status: "ready",
      nodePoolId: null,
    });

    const { allocation: allocEu } = await ensureSiteHostAllocationTransactional(client.db, {
      hostId: "hst_eu_1",
      organizationId: "org_alpha",
    });
    const { allocation: allocLocal } = await ensureSiteHostAllocationTransactional(client.db, {
      hostId: "hst_no_fd",
      organizationId: "org_alpha",
    });

    const { site: siteEu } = await createSiteTransactional(client.db, {
      organizationId: "org_alpha",
      hostAllocationId: allocEu.id,
      name: "EU Site",
      slug: "eu-site",
    });
    const { site: siteLocal } = await createSiteTransactional(client.db, {
      organizationId: "org_alpha",
      hostAllocationId: allocLocal.id,
      name: "Local Site",
      slug: "local-site",
    });

    const euInfo = await findSiteHostInfo(client.db, siteEu.id);
    expect(euInfo).toEqual({
      siteId: siteEu.id,
      hostId: "hst_eu_1",
      hostHostname: "eu-worker-1.example.com",
      transportMode: "remote-outbound",
      enrollmentStatus: "enrolled",
      status: "ready",
      nodePoolId: DEFAULT_NODE_POOL_ID,
      faultDomainName: "Frankfurt AZ-1",
    });

    const localInfo = await findSiteHostInfo(client.db, siteLocal.id);
    expect(localInfo).toEqual({
      siteId: siteLocal.id,
      hostId: "hst_no_fd",
      hostHostname: "local-cp.example.com",
      transportMode: "local-uds",
      enrollmentStatus: "enrolled",
      status: "ready",
      nodePoolId: null,
      faultDomainName: null,
    });

    expect(await findSiteHostInfo(client.db, "site_does_not_exist")).toBeNull();

    // Empty list short-circuits cleanly
    expect((await listSiteHostsBySiteIds(client.db, [])).size).toBe(0);

    // Batch lookup deduplicates IDs and omits unknown sites
    const batch = await listSiteHostsBySiteIds(client.db, [
      siteEu.id,
      siteLocal.id,
      siteEu.id,
      "site_does_not_exist",
    ]);
    expect(batch.size).toBe(2);
    expect(batch.get(siteEu.id)).toEqual(euInfo);
    expect(batch.get(siteLocal.id)).toEqual(localInfo);
    expect(batch.has("site_does_not_exist")).toBe(false);
  });

  it("9. enforces requireExistingAllocation (TOCTOU guard), requireWorkerRole, and pending/revoked enrollment before returning existing allocations", async () => {
    await insertHost({
      id: "hst_toctou",
      hostname: "toctou.internal",
      nodeRoles: ["worker"],
    });
    await insertHost({
      id: "hst_edge_only",
      hostname: "edge-only.internal",
      nodeRoles: ["edge"],
    });
    await insertHost({
      id: "hst_pending",
      hostname: "pending.internal",
      enrollmentStatus: "pending",
    });

    // Pending enrollment rejected with HOST_POLICY_DENIED / host_not_enrolled (and no raw hostId leak)
    await expect(
      ensureSiteHostAllocationTransactional(client.db, {
        hostId: "hst_pending",
        organizationId: "org_alpha",
      }),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof SiteHostAllocationError &&
        err.code === "HOST_POLICY_DENIED" &&
        err.reason === "host_not_enrolled" &&
        !err.message.includes("hst_pending"),
    );

    // requireWorkerRole: true rejects non-worker hosts even before creating/reusing an allocation
    await expect(
      ensureSiteHostAllocationTransactional(client.db, {
        hostId: "hst_edge_only",
        organizationId: "org_alpha",
        requireWorkerRole: true,
      }),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof SiteHostAllocationError &&
        err.code === "HOST_POLICY_DENIED" &&
        err.reason === "host_not_worker" &&
        !err.message.includes("hst_edge_only"),
    );

    // requireExistingAllocation: true refuses when no active allocation exists and creates zero rows
    await expect(
      ensureSiteHostAllocationTransactional(client.db, {
        hostId: "hst_toctou",
        organizationId: "org_alpha",
        requireExistingAllocation: true,
        requireWorkerRole: true,
      }),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof SiteHostAllocationError &&
        err.code === "HOST_POLICY_DENIED" &&
        err.reason === "placement_not_allowed",
    );
    expect(await client.db.select().from(hostAllocations)).toHaveLength(0);

    // Once allocated, requireExistingAllocation: true succeeds and reuses the allocation
    const created = await ensureSiteHostAllocationTransactional(client.db, {
      hostId: "hst_toctou",
      organizationId: "org_alpha",
      requireWorkerRole: true,
    });
    expect(created.created).toBe(true);

    const reused = await ensureSiteHostAllocationTransactional(client.db, {
      hostId: "hst_toctou",
      organizationId: "org_alpha",
      requireExistingAllocation: true,
      requireWorkerRole: true,
    });
    expect(reused.created).toBe(false);
    expect(reused.allocation.id).toBe(created.allocation.id);

    // If host loses worker role or enrollment is revoked/pending, even an existing active allocation is rejected
    await client.db
      .update(hosts)
      .set({ nodeRoles: ["edge"] })
      .where(eq(hosts.id, "hst_toctou"));
    await expect(
      ensureSiteHostAllocationTransactional(client.db, {
        hostId: "hst_toctou",
        organizationId: "org_alpha",
        requireExistingAllocation: true,
        requireWorkerRole: true,
      }),
    ).rejects.toMatchObject({ code: "HOST_POLICY_DENIED", reason: "host_not_worker" });

    await client.db
      .update(hosts)
      .set({ nodeRoles: ["worker"], enrollmentStatus: "pending" })
      .where(eq(hosts.id, "hst_toctou"));
    await expect(
      ensureSiteHostAllocationTransactional(client.db, {
        hostId: "hst_toctou",
        organizationId: "org_alpha",
        requireExistingAllocation: true,
      }),
    ).rejects.toMatchObject({ code: "HOST_POLICY_DENIED", reason: "host_not_enrolled" });

    await client.db
      .update(hosts)
      .set({ enrollmentStatus: "revoked" })
      .where(eq(hosts.id, "hst_toctou"));
    await expect(
      ensureSiteHostAllocationTransactional(client.db, {
        hostId: "hst_toctou",
        organizationId: "org_alpha",
        requireExistingAllocation: true,
      }),
    ).rejects.toMatchObject({ code: "HOST_POLICY_DENIED", reason: "host_revoked" });

    // Restore host, then release allocation -> requireExistingAllocation: true rejects with placement_not_allowed (TOCTOU closed)
    await client.db
      .update(hosts)
      .set({ enrollmentStatus: "enrolled" })
      .where(eq(hosts.id, "hst_toctou"));
    await client.db
      .update(hostAllocations)
      .set({ status: "released" })
      .where(eq(hostAllocations.id, created.allocation.id));
    await expect(
      ensureSiteHostAllocationTransactional(client.db, {
        hostId: "hst_toctou",
        organizationId: "org_alpha",
        requireExistingAllocation: true,
        requireWorkerRole: true,
      }),
    ).rejects.toMatchObject({ code: "HOST_POLICY_DENIED", reason: "placement_not_allowed" });
  });
});
