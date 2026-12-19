import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  HOST_UPSTREAM_PORT_MAX,
  HOST_UPSTREAM_PORT_MIN,
  WORDPRESS_TEMPLATE_ID,
  allocateHostUpstreamPort,
  appStackComponents,
  appStackDomains,
  appStacks,
  appTemplateVersions,
  appTemplates,
  clusters,
  createDatabaseClient,
  domains,
  ensureWordpressTemplate,
  eq,
  getHostUpstreamPort,
  hostAllocations,
  hostUpstreamPorts,
  hosts,
  listClusterEdgeWorkloads,
  listHostUpstreamPortsForHost,
  listHostUpstreamPortsForWorkload,
  organizations,
  platformInstallations,
  releaseHostUpstreamPortsForWorkload,
  resolveMigrationsDirectory,
  serviceInstances,
  sites,
  sql,
  type DatabaseClient,
} from "../src/index.js";

function expectedHashPort(
  workloadKind: "site" | "app_stack",
  workloadId: string,
  componentKey = "main",
  internalPort = 80,
): number {
  const span = HOST_UPSTREAM_PORT_MAX - HOST_UPSTREAM_PORT_MIN + 1;
  const offset =
    createHash("sha256")
      .update(`${workloadKind}:${workloadId}:${componentKey}:${internalPort}`, "utf8")
      .digest()
      .readUInt32BE(0) % span;
  return HOST_UPSTREAM_PORT_MIN + offset;
}

describe("@hosting-panel/database — 0053 host_upstream_ports migration & repository (FEAT-76)", () => {
  let client: DatabaseClient;
  const db = () => client.db;

  beforeAll(async () => {
    client = createDatabaseClient({ mode: "pglite" });
    await client.migrate();
    await ensureWordpressTemplate(db());

    await db().insert(platformInstallations).values({ id: "pin_hup", name: "HUP Test" });
    await db().insert(clusters).values([
      { id: "cls_hup_a", name: "Cluster A", slug: "cluster-hup-a" },
      { id: "cls_hup_b", name: "Cluster B", slug: "cluster-hup-b" },
      { id: "cls_hup_empty", name: "Empty Cluster", slug: "cluster-hup-empty" },
    ]);
    await db().insert(organizations).values({
      id: "org_hup",
      platformInstallationId: "pin_hup",
      name: "HUP Org",
      slug: "hup-org",
    });
    await db().insert(hosts).values([
      {
        id: "hst_hup_1",
        platformInstallationId: "pin_hup",
        clusterId: "cls_hup_a",
        name: "edge-1",
        hostname: "edge-1.hup.local",
        ipv4Address: "203.0.113.10",
        totalCpuMilli: 4000,
        totalMemoryBytes: "4294967296",
        totalStorageBytes: "53687091200",
        nodeRoles: ["edge", "worker"],
        transportMode: "local-uds",
        networkExposure: "public-direct",
        wireguardIp: "10.200.0.1",
      },
      {
        id: "hst_hup_2",
        platformInstallationId: "pin_hup",
        clusterId: "cls_hup_a",
        name: "worker-2",
        hostname: "worker-2.hup.local",
        ipv4Address: "10.10.0.2",
        totalCpuMilli: 4000,
        totalMemoryBytes: "4294967296",
        totalStorageBytes: "53687091200",
        nodeRoles: ["worker"],
        transportMode: "remote-outbound",
        networkExposure: "nat-outbound",
        wireguardIp: "10.200.0.2",
      },
      {
        id: "hst_hup_other",
        platformInstallationId: "pin_hup",
        clusterId: "cls_hup_b",
        name: "other-1",
        hostname: "other-1.hup.local",
        ipv4Address: "203.0.113.99",
        totalCpuMilli: 4000,
        totalMemoryBytes: "4294967296",
        totalStorageBytes: "53687091200",
        nodeRoles: ["edge", "worker"],
        wireguardIp: "10.200.1.1",
      },
    ]);
    await db().insert(hostAllocations).values([
      { id: "hal_hup_1", hostId: "hst_hup_1", organizationId: "org_hup", status: "active" },
      { id: "hal_hup_2", hostId: "hst_hup_2", organizationId: "org_hup", status: "active" },
      { id: "hal_hup_other", hostId: "hst_hup_other", organizationId: "org_hup", status: "active" },
    ]);
  });

  afterAll(async () => {
    await client.close();
  });

  it("applies 0053_edge_upstream_ports.sql idempotently and enforces table CHECK constraints", async () => {
    const migrationSql = await readFile(
      path.join(resolveMigrationsDirectory(), "0053_edge_upstream_ports.sql"),
      "utf8",
    );
    const statements = migrationSql
      .split(";")
      .map((s) => s.trim())
      .filter((s) => s.replace(/--.*$/gm, "").trim().length > 0);
    expect(statements.length).toBe(3);
    for (let run = 0; run < 2; run += 1) {
      for (const stmt of statements) {
        await expect(db().execute(sql.raw(stmt))).resolves.toBeDefined();
      }
    }

    // Invalid workload_kind
    await expect(
      db().execute(sql`
        INSERT INTO host_upstream_ports (id, host_id, workload_kind, workload_id, published_port)
        VALUES ('hup_bad_kind', 'hst_hup_1', 'database', 'db_1', 18001)
      `),
    ).rejects.toThrow();

    // Invalid internal_port
    await expect(
      db().execute(sql`
        INSERT INTO host_upstream_ports (id, host_id, workload_kind, workload_id, internal_port, published_port)
        VALUES ('hup_bad_internal', 'hst_hup_1', 'site', 'site_x', 0, 18002)
      `),
    ).rejects.toThrow();

    // Out-of-range published_port
    await expect(
      db().execute(sql`
        INSERT INTO host_upstream_ports (id, host_id, workload_kind, workload_id, published_port)
        VALUES ('hup_bad_pub_low', 'hst_hup_1', 'site', 'site_x', 17999)
      `),
    ).rejects.toThrow();
    await expect(
      db().execute(sql`
        INSERT INTO host_upstream_ports (id, host_id, workload_kind, workload_id, published_port)
        VALUES ('hup_bad_pub_high', 'hst_hup_1', 'site', 'site_x', 28000)
      `),
    ).rejects.toThrow();
  });

  it("allocates deterministically and idempotently, returning the exact same row on repeat calls", async () => {
    const expectedPort = expectedHashPort("site", "site_det_1");

    const first = await allocateHostUpstreamPort(db(), {
      hostId: "hst_hup_1",
      workloadKind: "site",
      workloadId: "site_det_1",
    });
    expect(first.id).toMatch(/^hup_/);
    expect(first.hostId).toBe("hst_hup_1");
    expect(first.workloadKind).toBe("site");
    expect(first.workloadId).toBe("site_det_1");
    expect(first.componentKey).toBe("main");
    expect(first.internalPort).toBe(80);
    expect(first.publishedPort).toBe(expectedPort);
    expect(first.createdAt).toBeInstanceOf(Date);

    const second = await allocateHostUpstreamPort(db(), {
      hostId: "hst_hup_1",
      workloadKind: "site",
      workloadId: "site_det_1",
      componentKey: "main",
      internalPort: 80,
    });
    expect(second).toEqual(first);

    expect(
      await getHostUpstreamPort(db(), {
        hostId: "hst_hup_1",
        workloadKind: "site",
        workloadId: "site_det_1",
      }),
    ).toEqual(first);

    expect(
      await getHostUpstreamPort(db(), {
        hostId: "hst_hup_1",
        workloadKind: "site",
        workloadId: "site_missing",
      }),
    ).toBeNull();
  });

  it("resolves hash collisions without overlap and wraps around the [18000, 27999] range", async () => {
    // Occupy the hashed port and 27999 to prove wrap-around linear probing works cleanly.
    const targetPort = expectedHashPort("app_stack", "stk_col_1", "web", 3000);
    await db().insert(hostUpstreamPorts).values({
      id: "hup_blocker_1",
      hostId: "hst_hup_1",
      workloadKind: "site",
      workloadId: "site_blocker_1",
      componentKey: "main",
      internalPort: 80,
      publishedPort: targetPort,
    });

    const allocated = await allocateHostUpstreamPort(db(), {
      hostId: "hst_hup_1",
      workloadKind: "app_stack",
      workloadId: "stk_col_1",
      componentKey: "web",
      internalPort: 3000,
    });
    const expectedNext =
      targetPort === HOST_UPSTREAM_PORT_MAX ? HOST_UPSTREAM_PORT_MIN : targetPort + 1;
    expect(allocated.publishedPort).toBe(expectedNext);
    expect(allocated.publishedPort).not.toBe(targetPort);

    // Explicitly verify wrap-around at upper bound 27999 -> 18000.
    // Find a workloadId whose hash lands on 27999.
    let wrapWorkloadId = "";
    for (let i = 0; i < 200_000; i += 1) {
      const candidate = `site_wrap_${i}`;
      if (expectedHashPort("site", candidate) === HOST_UPSTREAM_PORT_MAX) {
        wrapWorkloadId = candidate;
        break;
      }
    }
    expect(wrapWorkloadId).not.toBe("");

    await db().insert(hostUpstreamPorts).values({
      id: "hup_blocker_max",
      hostId: "hst_hup_2",
      workloadKind: "site",
      workloadId: "site_blocker_max",
      componentKey: "main",
      internalPort: 80,
      publishedPort: HOST_UPSTREAM_PORT_MAX,
    });

    const wrapped = await allocateHostUpstreamPort(db(), {
      hostId: "hst_hup_2",
      workloadKind: "site",
      workloadId: wrapWorkloadId,
    });
    expect(wrapped.publishedPort).toBe(HOST_UPSTREAM_PORT_MIN);

    // All ports allocated on hst_hup_1 are unique and ordered when listed.
    const host1Ports = await listHostUpstreamPortsForHost(db(), "hst_hup_1");
    const uniquePorts = new Set(host1Ports.map((row) => row.publishedPort));
    expect(uniquePorts.size).toBe(host1Ports.length);
  });

  it("allocates independent rows for the same workload on two hosts and releases per-host or fully", async () => {
    const onHost2 = await allocateHostUpstreamPort(db(), {
      hostId: "hst_hup_2",
      workloadKind: "app_stack",
      workloadId: "stk_shared",
      componentKey: "web",
      internalPort: 8080,
    });
    const onHost1 = await allocateHostUpstreamPort(db(), {
      hostId: "hst_hup_1",
      workloadKind: "app_stack",
      workloadId: "stk_shared",
      componentKey: "web",
      internalPort: 8080,
    });
    const onHost1Api = await allocateHostUpstreamPort(db(), {
      hostId: "hst_hup_1",
      workloadKind: "app_stack",
      workloadId: "stk_shared",
      componentKey: "api",
      internalPort: 3000,
    });

    expect(onHost1.id).not.toBe(onHost2.id);
    expect(onHost1.hostId).toBe("hst_hup_1");
    expect(onHost2.hostId).toBe("hst_hup_2");

    // Ordered by componentKey, internalPort, hostId.
    const listed = await listHostUpstreamPortsForWorkload(db(), "app_stack", "stk_shared");
    expect(listed.map((r) => [r.componentKey, r.internalPort, r.hostId])).toEqual([
      ["api", 3000, "hst_hup_1"],
      ["web", 8080, "hst_hup_1"],
      ["web", 8080, "hst_hup_2"],
    ]);

    // Release only on hst_hup_1 leaves hst_hup_2 intact.
    const releasedHost1 = await releaseHostUpstreamPortsForWorkload(
      db(),
      "app_stack",
      "stk_shared",
      "hst_hup_1",
    );
    expect(releasedHost1).toBe(2);
    expect(await listHostUpstreamPortsForWorkload(db(), "app_stack", "stk_shared")).toEqual([onHost2]);
    expect(await getHostUpstreamPort(db(), {
      hostId: "hst_hup_1",
      workloadKind: "app_stack",
      workloadId: "stk_shared",
      componentKey: "api",
      internalPort: 3000,
    })).toBeNull();
    expect(onHost1Api.componentKey).toBe("api");

    // Release across all remaining hosts.
    const releasedAll = await releaseHostUpstreamPortsForWorkload(db(), "app_stack", "stk_shared");
    expect(releasedAll).toBe(1);
    expect(await listHostUpstreamPortsForWorkload(db(), "app_stack", "stk_shared")).toEqual([]);
  });

  it("throws NOT_FOUND for unknown hosts, VALIDATION_ERROR for bad inputs, HOST_UPSTREAM_PORTS_EXHAUSTED when full, and cascades on host delete", async () => {
    await expect(
      allocateHostUpstreamPort(db(), {
        hostId: "hst_does_not_exist",
        workloadKind: "site",
        workloadId: "site_x",
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });

    await expect(
      allocateHostUpstreamPort(db(), {
        hostId: "hst_hup_1",
        workloadKind: "site",
        workloadId: "site_x",
        internalPort: 70000,
      }),
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });

    await expect(
      allocateHostUpstreamPort(db(), {
        hostId: "hst_hup_1",
        workloadKind: "site",
        workloadId: "site_x",
        componentKey: "   ",
      }),
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });

    await db().insert(hosts).values({
      id: "hst_hup_ephemeral",
      platformInstallationId: "pin_hup",
      name: "ephemeral",
      hostname: "ephemeral.hup.local",
      ipv4Address: "10.10.0.250",
      totalCpuMilli: 1000,
      totalMemoryBytes: "1073741824",
      totalStorageBytes: "10737418240",
    });

    await db().execute(sql`
      INSERT INTO host_upstream_ports (id, host_id, workload_kind, workload_id, component_key, internal_port, published_port)
      SELECT 'hup_full_' || g, 'hst_hup_ephemeral', 'site', 'site_full_' || g, 'main', 80, g
      FROM generate_series(${HOST_UPSTREAM_PORT_MIN}::int, ${HOST_UPSTREAM_PORT_MAX}::int) AS g
    `);

    await expect(
      allocateHostUpstreamPort(db(), {
        hostId: "hst_hup_ephemeral",
        workloadKind: "site",
        workloadId: "site_overflow",
      }),
    ).rejects.toMatchObject({ code: "HOST_UPSTREAM_PORTS_EXHAUSTED" });

    // Deleting the host cascades all its host_upstream_ports rows.
    await db().delete(hosts).where(eq(hosts.id, "hst_hup_ephemeral"));
    expect(await listHostUpstreamPortsForHost(db(), "hst_hup_ephemeral")).toEqual([]);
  });

  it("lists cluster edge workloads for sites and non-deleted app stacks without leaking unrelated clusters or secrets", async () => {
    expect(await listClusterEdgeWorkloads(db(), "cls_hup_empty")).toEqual({
      hosts: [],
      sites: [],
      appStacks: [],
    });

    await db().insert(sites).values([
      {
        id: "site_edge_a",
        organizationId: "org_hup",
        hostAllocationId: "hal_hup_2",
        name: "Site Edge A",
        slug: "site-edge-a",
        status: "ready",
        appliedRoutes: [
          {
            hostname: "alpha.example.test",
            tls: true,
            httpsRedirect: true,
            redirectTo: null,
          },
        ],
      },
      {
        id: "site_edge_other",
        organizationId: "org_hup",
        hostAllocationId: "hal_hup_other",
        name: "Site Other Cluster",
        slug: "site-other-cluster",
        status: "ready",
      },
    ]);

    const tEarly = new Date("2026-12-01T00:00:00.000Z");
    const tLate = new Date("2026-12-02T00:00:00.000Z");
    await db().insert(serviceInstances).values([
      {
        id: "svc_edge_late",
        siteId: "site_edge_a",
        organizationId: "org_hup",
        serviceTemplateId: WORDPRESS_TEMPLATE_ID,
        name: "wp-late",
        desiredStatus: "stopped",
        createdAt: tLate,
      },
      {
        id: "svc_edge_early",
        siteId: "site_edge_a",
        organizationId: "org_hup",
        serviceTemplateId: WORDPRESS_TEMPLATE_ID,
        name: "wp-early",
        desiredStatus: "running",
        createdAt: tEarly,
      },
    ]);

    await db().insert(domains).values([
      {
        id: "dom_edge_www",
        siteId: "site_edge_a",
        organizationId: "org_hup",
        hostname: "www.alpha.example.test",
        isPrimary: false,
        status: "active",
        certStatus: "active",
        certMode: "acme",
      },
      {
        id: "dom_edge_apex",
        siteId: "site_edge_a",
        organizationId: "org_hup",
        hostname: "alpha.example.test",
        isPrimary: true,
        status: "active",
        certStatus: "active",
        certMode: "acme",
      },
      {
        id: "dom_edge_pending",
        siteId: "site_edge_a",
        organizationId: "org_hup",
        hostname: "pending.alpha.example.test",
        isPrimary: false,
        status: "pending",
        certStatus: "none",
        certMode: "acme",
      },
      {
        id: "dom_edge_failed",
        siteId: "site_edge_a",
        organizationId: "org_hup",
        hostname: "failed.alpha.example.test",
        isPrimary: false,
        status: "failed",
        certStatus: "failed",
        certMode: "acme",
      },
    ]);

    const sitePort = await allocateHostUpstreamPort(db(), {
      hostId: "hst_hup_2",
      workloadKind: "site",
      workloadId: "site_edge_a",
    });
    // Allocate a stale row for the same site on hst_hup_1 to confirm hostId pairing.
    await allocateHostUpstreamPort(db(), {
      hostId: "hst_hup_1",
      workloadKind: "site",
      workloadId: "site_edge_a",
    });

    await db().insert(appTemplates).values({
      id: "atpl_hup",
      slug: "node-hup",
      name: "Node HUP",
      category: "web",
    });
    await db().insert(appTemplateVersions).values({
      id: "atv_hup_1",
      templateId: "atpl_hup",
      versionNumber: 1,
      source: "services: {}",
      specVersion: 1,
      compiledSchema: {},
      specHash: "c".repeat(64),
    });
    await db().insert(appStacks).values([
      {
        id: "stk_edge_live",
        organizationId: "org_hup",
        hostAllocationId: "hal_hup_2",
        templateId: "atpl_hup",
        templateVersionId: "atv_hup_1",
        name: "live-app",
        status: "running",
      },
      {
        id: "stk_edge_deleted",
        organizationId: "org_hup",
        hostAllocationId: "hal_hup_2",
        templateId: "atpl_hup",
        templateVersionId: "atv_hup_1",
        name: "deleted-app",
        status: "deleted",
        deletedAt: new Date("2026-12-03T00:00:00.000Z"),
      },
      {
        id: "stk_edge_other_cluster",
        organizationId: "org_hup",
        hostAllocationId: "hal_hup_other",
        templateId: "atpl_hup",
        templateVersionId: "atv_hup_1",
        name: "other-cluster-app",
        status: "running",
      },
    ]);
    await db().insert(appStackComponents).values({
      stackId: "stk_edge_live",
      organizationId: "org_hup",
      componentKey: "web",
    });
    const removalAt = new Date("2026-12-04T12:00:00.000Z");
    await db().insert(appStackDomains).values({
      id: "asd_edge_live",
      stackId: "stk_edge_live",
      organizationId: "org_hup",
      componentKey: "web",
      internalPort: 3000,
      hostname: "app.example.test",
      certStatus: "active",
      accessUsername: "ops",
      accessPasswordHash: "$apr1$saltsalt$neverleak1234567890123",
      removalRequestedAt: removalAt,
    });
    const stackPort = await allocateHostUpstreamPort(db(), {
      hostId: "hst_hup_2",
      workloadKind: "app_stack",
      workloadId: "stk_edge_live",
      componentKey: "web",
      internalPort: 3000,
    });

    const result = await listClusterEdgeWorkloads(db(), "cls_hup_a");
    expect(result.hosts.map((h) => h.id)).toEqual(["hst_hup_1", "hst_hup_2"]);
    expect(result.hosts[1]).toEqual({
      id: "hst_hup_2",
      hostname: "worker-2.hup.local",
      status: "ready",
      enrollmentStatus: "enrolled",
      transportMode: "remote-outbound",
      nodeRoles: ["worker"],
      networkExposure: "nat-outbound",
      wireguardIp: "10.200.0.2",
      clusterId: "cls_hup_a",
    });

    expect(result.sites).toEqual([
      {
        hostId: "hst_hup_2",
        siteId: "site_edge_a",
        haTier: "single",
        status: "ready",
        serviceDesiredStatus: "running",
        appliedRoutes: [
          {
            hostname: "alpha.example.test",
            tls: true,
            httpsRedirect: true,
            redirectTo: null,
          },
        ],
        domains: [
          {
            hostname: "alpha.example.test",
            status: "active",
            certStatus: "active",
            certMode: "acme",
            isPrimary: true,
          },
          {
            hostname: "www.alpha.example.test",
            status: "active",
            certStatus: "active",
            certMode: "acme",
            isPrimary: false,
          },
        ],
        upstreamPorts: [sitePort],
      },
    ]);

    expect(result.appStacks).toEqual([
      {
        hostId: "hst_hup_2",
        stackId: "stk_edge_live",
        status: "running",
        appStackDomains: [
          {
            hostname: "app.example.test",
            componentKey: "web",
            internalPort: 3000,
            certStatus: "active",
            removalRequestedAt: removalAt,
          },
        ],
        upstreamPorts: [stackPort],
      },
    ]);
    expect(JSON.stringify(result.appStacks)).not.toContain("neverleak");
    expect(JSON.stringify(result.appStacks)).not.toContain("accessPasswordHash");
  });
});
