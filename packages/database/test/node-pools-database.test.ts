import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SHARED_READINESS_GATE_KEYS, type SharedReadinessReport } from "@hosting-panel/contracts";
import { scheduleWorkloadReplicas } from "@hosting-panel/policy-engine";
import {
  DEFAULT_CLUSTER_ID,
  DEFAULT_FAULT_DOMAIN_ID,
  DEFAULT_NODE_POOL_ID,
  assignHostToNodePool,
  createCluster,
  createDatabaseClient,
  createFaultDomain,
  createNodePool,
  createPoolAllocation,
  ensureDefaultNodePool,
  eq,
  findNodePoolById,
  findPoolAllocation,
  hostAllocations,
  hosts,
  listNodePools,
  listPoolAllocations,
  listPoolCandidateNodes,
  organizations,
  platformInstallations,
  quotaReservations,
  resolveMigrationsDirectory,
  resourceQuotas,
  sql,
  updateHostSharedReadiness,
  upsertHostAgentHeartbeat,
  type DatabaseClient,
} from "../src/index.js";

function getErrorCode(err: unknown): string | undefined {
  return (err as { code?: string } | null)?.code;
}

function makeReadiness(allPass: boolean = true): SharedReadinessReport {
  return {
    ready: allPass,
    checkedAt: "2026-12-17T12:00:00.000Z",
    diskQuotaBackend: allPass ? "xfs-pquota" : "none",
    gates: {
      diskQuota: { passed: allPass, detail: allPass ? "XFS pquota active" : "No pquota" },
      cgroupV2: { passed: true, detail: "cgroup v2 unified" },
      usernsAndHardening: { passed: true, detail: "userns-remap active" },
      isolatedNetworks: { passed: true, detail: "nftables isolation active" },
      catalogOnlyPolicy: { passed: true, detail: "catalog-only enforced" },
    },
  };
}

describe("@hosting-panel/database — Migration 0047 Backfill & Idempotency", () => {
  it("backfills pre-existing hosts to pool_default and re-runs idempotently", async () => {
    const pg = new PGlite();
    await pg.waitReady;
    try {
      const migrationsDir = resolveMigrationsDirectory();
      const files = readdirSync(migrationsDir)
        .filter((f) => f.endsWith(".sql"))
        .sort((a, b) => a.localeCompare(b));

      for (const file of files) {
        if (file === "0047_node_pools_and_pool_allocations.sql") break;
        await pg.exec(readFileSync(path.join(migrationsDir, file), "utf8"));
      }

      await pg.exec(`
        INSERT INTO platform_installations (id, name) VALUES ('pi_0046', 'Appliance 0046');
        INSERT INTO hosts (
          id, platform_installation_id, name, hostname, ipv4_address,
          total_cpu_milli, total_memory_bytes, total_storage_bytes
        ) VALUES (
          'hst_pre_0047', 'pi_0046', 'Legacy Host', 'legacy-0047.internal', '192.0.2.20',
          4000, '8589934592', '53687091200'
        );
      `);

      const migration0047 = readFileSync(
        path.join(migrationsDir, "0047_node_pools_and_pool_allocations.sql"),
        "utf8",
      );
      await pg.exec(migration0047);
      await pg.exec(migration0047);

      const poolRes = await pg.query<{ id: string; isolation_policy: string; allow_custom_compose: boolean }>(
        "SELECT id, isolation_policy, allow_custom_compose FROM node_pools WHERE id = 'pool_default'",
      );
      expect(poolRes.rows[0]).toEqual({
        id: "pool_default",
        isolation_policy: "dedicated",
        allow_custom_compose: false,
      });

      const hostRes = await pg.query<{
        node_pool_id: string | null;
        shared_readiness_snapshot: unknown;
        shared_readiness_checked_at: Date | null;
      }>("SELECT node_pool_id, shared_readiness_snapshot, shared_readiness_checked_at FROM hosts WHERE id = 'hst_pre_0047'");
      expect(hostRes.rows[0]).toEqual({
        node_pool_id: "pool_default",
        shared_readiness_snapshot: null,
        shared_readiness_checked_at: null,
      });

      // Rollback-compatible INSERT omitting new columns still works
      await pg.exec(`
        INSERT INTO hosts (
          id, platform_installation_id, name, hostname, ipv4_address,
          total_cpu_milli, total_memory_bytes, total_storage_bytes
        ) VALUES (
          'hst_rb_0047', 'pi_0046', 'Rollback Host', 'rb-0047.internal', '192.0.2.21',
          2000, '4294967296', '21474836480'
        );
      `);
      const rbRes = await pg.query<{ id: string }>("SELECT id FROM hosts WHERE id = 'hst_rb_0047'");
      expect(rbRes.rows).toHaveLength(1);
    } finally {
      await pg.close();
    }
  }, 60_000);
});

describe("@hosting-panel/database — Node Pools, Shared Readiness & Pool Allocations Repository", () => {
  let client: DatabaseClient;

  beforeAll(async () => {
    client = createDatabaseClient({ mode: "pglite" });
    await client.migrate();
  });

  afterAll(async () => {
    await client.close();
  });

  it("enforces SQL CHECK constraint refusing shared + allow_custom_compose=TRUE and manages pool CRUD", async () => {
    const defaultPool = await ensureDefaultNodePool(client.db);
    expect(defaultPool.id).toBe(DEFAULT_NODE_POOL_ID);
    expect(defaultPool.clusterId).toBe(DEFAULT_CLUSTER_ID);
    expect(defaultPool.isolationPolicy).toBe("dedicated");

    await expect(
      client.db.execute(sql`
        INSERT INTO node_pools (id, cluster_id, name, slug, isolation_policy, allow_custom_compose)
        VALUES ('pool_bad_sql', 'cluster_default', 'Bad SQL Pool', 'bad-sql', 'shared', TRUE)
      `),
    ).rejects.toThrow();

    await expect(
      createNodePool(client.db, {
        clusterId: DEFAULT_CLUSTER_ID,
        name: "Bad Repo Shared",
        slug: "bad-repo-shared",
        isolationPolicy: "shared",
        allowCustomCompose: true,
      }),
    ).rejects.toSatisfy((err: unknown) => getErrorCode(err) === "VALIDATION_ERROR");

    const sharedPool = await createNodePool(client.db, {
      clusterId: DEFAULT_CLUSTER_ID,
      name: "Shared EU Pool",
      slug: "shared-eu",
      isolationPolicy: "shared",
      allowCustomCompose: false,
    });
    expect(sharedPool.isolationPolicy).toBe("shared");
    expect(sharedPool.allowCustomCompose).toBe(false);
    expect(sharedPool.nodeCount).toBe(0);
    expect(sharedPool.sharedReadyNodeCount).toBe(0);

    await expect(
      createNodePool(client.db, {
        clusterId: DEFAULT_CLUSTER_ID,
        name: "Duplicate Slug",
        slug: "shared-eu",
        isolationPolicy: "shared",
      }),
    ).rejects.toSatisfy((err: unknown) => getErrorCode(err) === "ALREADY_EXISTS");

    expect((await findNodePoolById(client.db, sharedPool.id))?.slug).toBe("shared-eu");
    expect((await listNodePools(client.db, DEFAULT_CLUSTER_ID)).map((p) => p.slug)).toContain("shared-eu");
  });

  it("persists shared-readiness snapshots, gates shared pool admission, and counts ready nodes", async () => {
    await client.db.insert(platformInstallations).values({ id: "pi_pools", name: "Pools Test" });
    const cluster = await createCluster(client.db, {
      name: "Pool Cluster",
      slug: "pool-cluster",
    });
    const fd1 = await createFaultDomain(client.db, {
      clusterId: cluster.id,
      name: "FD 1",
      slug: "fd-1",
      providerLabel: "hetzner",
    });

    const sharedPool = await createNodePool(client.db, {
      clusterId: cluster.id,
      name: "Cluster Shared",
      slug: "cluster-shared",
      isolationPolicy: "shared",
    });

    await client.db.insert(hosts).values({
      id: "hst_shared_candidate",
      platformInstallationId: "pi_pools",
      name: "Shared Candidate",
      hostname: "shared-cand.internal",
      ipv4Address: "198.51.100.50",
      status: "ready",
      hostingMode: "dedicated",
      totalCpuMilli: 8000,
      totalMemoryBytes: "17179869184",
      totalStorageBytes: "107374182400",
      clusterId: cluster.id,
      faultDomainId: fd1.id,
      nodeRoles: ["worker"],
      enrollmentStatus: "enrolled",
      nodePoolId: DEFAULT_NODE_POOL_ID,
    });

    // Without shared readiness report -> SHARED_MODE_GATED
    await expect(
      assignHostToNodePool(client.db, {
        hostId: "hst_shared_candidate",
        nodePoolId: sharedPool.id,
      }),
    ).rejects.toSatisfy((err: unknown) => getErrorCode(err) === "SHARED_MODE_GATED");

    // Failing diskQuota gate -> still SHARED_MODE_GATED
    const failedUpdate = await updateHostSharedReadiness(client.db, {
      hostId: "hst_shared_candidate",
      snapshot: makeReadiness(false),
    });
    expect(failedUpdate.sharedReadinessSnapshot?.ready).toBe(false);
    expect(failedUpdate.sharedReadinessCheckedAt).toBeInstanceOf(Date);

    await expect(
      assignHostToNodePool(client.db, {
        hostId: "hst_shared_candidate",
        nodePoolId: sharedPool.id,
      }),
    ).rejects.toSatisfy((err: unknown) => getErrorCode(err) === "SHARED_MODE_GATED");

    // Passing all 5 gates -> admitted and counted in sharedReadyNodeCount
    const passing = makeReadiness(true);
    await updateHostSharedReadiness(client.db, {
      hostId: "hst_shared_candidate",
      snapshot: passing,
      checkedAt: "2026-12-17T13:00:00.000Z",
    });

    const assigned = await assignHostToNodePool(client.db, {
      hostId: "hst_shared_candidate",
      nodePoolId: sharedPool.id,
    });
    expect(assigned.nodePoolId).toBe(sharedPool.id);

    const poolAfter = await findNodePoolById(client.db, sharedPool.id);
    expect(poolAfter?.nodeCount).toBe(1);
    expect(poolAfter?.sharedReadyNodeCount).toBe(1);

    // Check every gate key is persisted faithfully
    for (const key of SHARED_READINESS_GATE_KEYS) {
      expect(assigned.sharedReadinessSnapshot?.gates[key].passed).toBe(true);
    }
  });

  it("manages pool allocations CRUD, unique (organization_id, node_pool_id), and dedicated pool isolation", async () => {
    await client.db
      .insert(platformInstallations)
      .values({ id: "pi_alloc", name: "Alloc Test" })
      .onConflictDoNothing();

    await client.db.insert(organizations).values([
      {
        id: "org_pool_a",
        platformInstallationId: "pi_alloc",
        name: "Org Pool A",
        slug: "org-pool-a",
      },
      {
        id: "org_pool_b",
        platformInstallationId: "pi_alloc",
        name: "Org Pool B",
        slug: "org-pool-b",
      },
    ]);

    const sharedPool = await createNodePool(client.db, {
      clusterId: DEFAULT_CLUSTER_ID,
      name: "Shared Allocation Pool",
      slug: "shared-alloc-pool",
      isolationPolicy: "shared",
    });

    const dedPool = await createNodePool(client.db, {
      clusterId: DEFAULT_CLUSTER_ID,
      name: "Dedicated Org A Pool",
      slug: "ded-org-a-pool",
      isolationPolicy: "dedicated",
      dedicatedOrganizationId: "org_pool_a",
    });

    const allocA = await createPoolAllocation(client.db, {
      organizationId: "org_pool_a",
      nodePoolId: sharedPool.id,
      maxWorkloads: 8,
      maxReplicas: 16,
      maxCpuMilli: 4000,
      maxMemoryBytes: 4294967296,
      maxStorageBytes: 53687091200,
    });
    expect(allocA.status).toBe("active");
    expect(allocA.maxMemoryBytes).toBe(4294967296);

    // Duplicate (organization_id, node_pool_id) rejected with ALREADY_EXISTS
    await expect(
      createPoolAllocation(client.db, {
        organizationId: "org_pool_a",
        nodePoolId: sharedPool.id,
        maxWorkloads: 10,
        maxReplicas: 20,
        maxCpuMilli: 4000,
        maxMemoryBytes: 4294967296,
        maxStorageBytes: 53687091200,
      }),
    ).rejects.toSatisfy((err: unknown) => getErrorCode(err) === "ALREADY_EXISTS");

    // Different org cannot allocate onto dedicated pool pinned to org_pool_a
    await expect(
      createPoolAllocation(client.db, {
        organizationId: "org_pool_b",
        nodePoolId: dedPool.id,
        maxWorkloads: 5,
        maxReplicas: 5,
        maxCpuMilli: 2000,
        maxMemoryBytes: 2147483648,
        maxStorageBytes: 10737418240,
      }),
    ).rejects.toSatisfy((err: unknown) => getErrorCode(err) === "DEDICATED_HOST_OCCUPIED");

    expect((await findPoolAllocation(client.db, "org_pool_a", sharedPool.id))?.id).toBe(allocA.id);
    expect(await listPoolAllocations(client.db, { nodePoolId: sharedPool.id })).toHaveLength(1);
    expect(await listPoolAllocations(client.db, { organizationId: "org_pool_a" })).toHaveLength(1);

    // Direct assignHostToNodePool enforces dedicated pool tenant occupancy inside FOR UPDATE transaction
    const unpinnedDedPool = await createNodePool(client.db, {
      clusterId: DEFAULT_CLUSTER_ID,
      name: "Unpinned Dedicated Pool",
      slug: "unpinned-ded-pool",
      isolationPolicy: "dedicated",
    });

    await client.db.insert(hosts).values([
      {
        id: "hst_ded_org_a",
        platformInstallationId: "pi_alloc",
        name: "Ded Host A",
        hostname: "ded-a.internal",
        ipv4Address: "198.51.100.81",
        status: "ready",
        hostingMode: "dedicated",
        totalCpuMilli: 4000,
        totalMemoryBytes: "8589934592",
        totalStorageBytes: "53687091200",
        clusterId: DEFAULT_CLUSTER_ID,
        faultDomainId: DEFAULT_FAULT_DOMAIN_ID,
        nodePoolId: DEFAULT_NODE_POOL_ID,
      },
      {
        id: "hst_ded_org_b",
        platformInstallationId: "pi_alloc",
        name: "Ded Host B",
        hostname: "ded-b.internal",
        ipv4Address: "198.51.100.82",
        status: "ready",
        hostingMode: "dedicated",
        totalCpuMilli: 4000,
        totalMemoryBytes: "8589934592",
        totalStorageBytes: "53687091200",
        clusterId: DEFAULT_CLUSTER_ID,
        faultDomainId: DEFAULT_FAULT_DOMAIN_ID,
        nodePoolId: DEFAULT_NODE_POOL_ID,
      },
    ]);

    await client.db.insert(hostAllocations).values([
      {
        id: "alloc_ded_a",
        hostId: "hst_ded_org_a",
        organizationId: "org_pool_a",
        status: "active",
        hostingMode: "dedicated",
        dedicatedScope: true,
      },
      {
        id: "alloc_ded_b",
        hostId: "hst_ded_org_b",
        organizationId: "org_pool_b",
        status: "active",
        hostingMode: "dedicated",
        dedicatedScope: true,
      },
    ]);

    // Concurrent assignment of two hosts owned by different orgs into an unpinned dedicated pool:
    // exactly one wins and the other fails with DEDICATED_HOST_OCCUPIED.
    const concurrentResults = await Promise.allSettled([
      assignHostToNodePool(client.db, { hostId: "hst_ded_org_a", nodePoolId: unpinnedDedPool.id }),
      assignHostToNodePool(client.db, { hostId: "hst_ded_org_b", nodePoolId: unpinnedDedPool.id }),
    ]);
    const fulfilled = concurrentResults.filter((r) => r.status === "fulfilled");
    const rejected = concurrentResults.filter((r): r is PromiseRejectedResult => r.status === "rejected");
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(getErrorCode(rejected[0]!.reason)).toBe("DEDICATED_HOST_OCCUPIED");

    // Existing pool_allocations on dedicated pool also blocks assigning a host occupied by a different org
    await expect(
      assignHostToNodePool(client.db, { hostId: "hst_ded_org_b", nodePoolId: dedPool.id }),
    ).rejects.toSatisfy((err: unknown) => getErrorCode(err) === "DEDICATED_HOST_OCCUPIED");
  });

  it("computes candidate node free capacity from allocations, pending reservations, and telemetry and schedules across FDs", async () => {
    await client.db
      .insert(platformInstallations)
      .values({ id: "pi_sched", name: "Sched Test" })
      .onConflictDoNothing();

    await client.db.insert(organizations).values({
      id: "org_sched",
      platformInstallationId: "pi_sched",
      name: "Org Sched",
      slug: "org-sched",
    });

    const cluster = await createCluster(client.db, {
      name: "Sched Cluster",
      slug: "sched-cluster",
    });
    const fdA = await createFaultDomain(client.db, {
      clusterId: cluster.id,
      name: "FD Alpha",
      slug: "fd-alpha",
      providerLabel: "hetzner",
    });
    const fdB = await createFaultDomain(client.db, {
      clusterId: cluster.id,
      name: "FD Beta",
      slug: "fd-beta",
      providerLabel: "ovh",
    });

    const pool = await createNodePool(client.db, {
      clusterId: cluster.id,
      name: "Sched Shared Pool",
      slug: "sched-shared-pool",
      isolationPolicy: "shared",
    });

    await client.db.insert(hosts).values([
      {
        id: "hst_sched_1",
        platformInstallationId: "pi_sched",
        name: "Sched Node 1",
        hostname: "sched-1.internal",
        ipv4Address: "198.51.100.61",
        status: "ready",
        hostingMode: "dedicated",
        totalCpuMilli: 8000,
        totalMemoryBytes: "8589934592", // 8 GiB
        totalStorageBytes: "107374182400", // 100 GiB
        clusterId: cluster.id,
        faultDomainId: fdA.id,
        nodeRoles: ["worker"],
        enrollmentStatus: "enrolled",
        nodePoolId: DEFAULT_NODE_POOL_ID,
      },
      {
        id: "hst_sched_2",
        platformInstallationId: "pi_sched",
        name: "Sched Node 2",
        hostname: "sched-2.internal",
        ipv4Address: "198.51.100.62",
        status: "ready",
        hostingMode: "dedicated",
        totalCpuMilli: 8000,
        totalMemoryBytes: "8589934592", // 8 GiB
        totalStorageBytes: "107374182400", // 100 GiB
        clusterId: cluster.id,
        faultDomainId: fdB.id,
        nodeRoles: ["worker"],
        enrollmentStatus: "enrolled",
        nodePoolId: DEFAULT_NODE_POOL_ID,
      },
    ]);

    for (const hostId of ["hst_sched_1", "hst_sched_2"]) {
      await updateHostSharedReadiness(client.db, { hostId, snapshot: makeReadiness(true) });
      await assignHostToNodePool(client.db, { hostId, nodePoolId: pool.id });
    }

    // Reserve 2000m CPU & 2 GiB on hst_sched_1 + pending 1000m CPU & 1 GiB
    await client.db.insert(hostAllocations).values({
      id: "alloc_sched_1",
      hostId: "hst_sched_1",
      organizationId: "org_sched",
      status: "active",
      hostingMode: "shared",
      dedicatedScope: false,
    });
    await client.db.insert(resourceQuotas).values({
      id: "qta_sched_1",
      organizationId: "org_sched",
      hostAllocationId: "alloc_sched_1",
      maxSites: 10,
      maxServices: 20,
      maxCpuMilli: 4000,
      maxMemoryBytes: "4294967296",
      maxStorageBytes: "53687091200",
      usedCpuMilli: 2000,
      usedMemoryBytes: String(2 * 1024 ** 3),
      usedStorageBytes: String(10 * 1024 ** 3),
    });
    await client.db.insert(quotaReservations).values({
      id: "qres_sched_1",
      organizationId: "org_sched",
      resourceQuotaId: "qta_sched_1",
      sites: 0,
      services: 1,
      cpuMilli: 1000,
      memoryBytes: String(1 * 1024 ** 3),
      storageBytes: String(5 * 1024 ** 3),
      status: "pending",
      idempotencyKey: "idem_sched_1",
      expiresAt: new Date(Date.now() + 60_000),
    });

    // Telemetry on hst_sched_2 reports 50% CPU (4000m), 4 GiB memory, 20 GiB storage used
    await upsertHostAgentHeartbeat(client.db, {
      hostId: "hst_sched_2",
      component: "host_agent",
      status: "online",
      version: "0.22.0",
      telemetrySnapshot: {
        cpuUsagePercent: 50,
        memoryUsedBytes: String(4 * 1024 ** 3),
        storageUsedBytes: String(20 * 1024 ** 3),
      },
    });

    const candidates = await listPoolCandidateNodes(client.db, pool.id);
    expect(candidates).toHaveLength(2);

    const node1 = candidates.find((c) => c.hostId === "hst_sched_1")!;
    expect(node1.freeCpuMilli).toBe(5000); // 8000 - (2000 + 1000)
    expect(node1.freeMemoryBytes).toBe(5 * 1024 ** 3);
    expect(node1.freeStorageBytes).toBe(85 * 1024 ** 3);
    expect(node1.sharedReadinessReady).toBe(true);

    const node2 = candidates.find((c) => c.hostId === "hst_sched_2")!;
    expect(node2.freeCpuMilli).toBe(4000); // 8000 - 50%
    expect(node2.freeMemoryBytes).toBe(4 * 1024 ** 3);
    expect(node2.freeStorageBytes).toBe(80 * 1024 ** 3);

    const plan = scheduleWorkloadReplicas({
      poolIsolationPolicy: "shared",
      nodes: candidates,
      request: {
        replicas: 2,
        perReplicaCpuMilli: 1000,
        perReplicaMemoryBytes: 1024 ** 3,
        perReplicaStorageBytes: 1024 ** 3,
        requireDistinctFaultDomains: true,
      },
    });
    expect(plan.scheduled).toBe(true);
    expect(plan.distinctFaultDomains).toBe(2);
    expect(plan.distinctNodes).toBe(2);
    // Clean up unused import warning check
    expect(DEFAULT_FAULT_DOMAIN_ID).toBe("fd_default");
    expect(eq(hosts.id, "hst_sched_1")).toBeDefined();
  });
});
