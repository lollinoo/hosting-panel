import { generateKeyPairSync } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { PGlite } from "@electric-sql/pglite";
import type { ErrorDetail } from "@hosting-panel/contracts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  DEFAULT_CLUSTER_ID,
  DEFAULT_FAULT_DOMAIN_ID,
  DEFAULT_NODE_POOL_ID,
  appStackComponents,
  appStackDomains,
  appStacks,
  appTemplateVersions,
  appTemplates,
  checkHostDeletionBlockers,
  consumeNodeEnrollmentTransactional,
  createCluster,
  createDatabaseClient,
  createFaultDomain,
  createNodeEnrollment,
  createNodePool,
  deleteCluster,
  deleteFaultDomain,
  deleteHostTransactional,
  dnsFailoverRecords,
  ensureDefaultClusterAndFaultDomain,
  eq,
  findClusterById,
  findFaultDomainById,
  findHostById,
  formatHostDeletionBlockerMessage,
  hostAllocations,
  hosts,
  listClusterWireguardPeers,
  listClustersWithCounts,
  listEdgeNodes,
  managedServices,
  nodeEnrollments,
  nodePools,
  organizations,
  platformInstallations,
  prepareHostForDecommissionTransactional,
  resolveMigrationsDirectory,
  revokeNodeEnrollment,
  sites,
  updateCluster,
  updateFaultDomain,
  updateHostTopology,
  workloadReplicas,
  type DatabaseClient,
} from "../src/index.js";

const WG_KEY_1 = Buffer.alloc(32, 41).toString("base64");
const WG_KEY_2 = Buffer.alloc(32, 42).toString("base64");
const WG_KEY_3 = Buffer.alloc(32, 43).toString("base64");
const WG_KEY_4 = Buffer.alloc(32, 44).toString("base64");
const WG_KEY_5 = Buffer.alloc(32, 45).toString("base64");

const { publicKey: ED25519_PEM_1 } = generateKeyPairSync("ed25519", {
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
});
const { publicKey: ED25519_PEM_2 } = generateKeyPairSync("ed25519", {
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
});

function getRepoError(err: unknown): { code?: string; details?: readonly ErrorDetail[]; message?: string } {
  return (err ?? {}) as { code?: string; details?: readonly ErrorDetail[]; message?: string };
}

describe("@hosting-panel/database — Migration 0050 Backfill, Pool Cleanup & Idempotency", () => {
  it("backfills NAT exposure profiles, cleans cross-cluster node_pool_id mismatches, backfills null cluster_id, and re-runs idempotently", async () => {
    const pg = new PGlite();
    await pg.waitReady;
    try {
      const migrationsDir = resolveMigrationsDirectory();
      const files = readdirSync(migrationsDir)
        .filter((f) => f.endsWith(".sql"))
        .sort((a, b) => a.localeCompare(b));

      for (const file of files) {
        if (file === "0050_cluster_params_and_host_nat_profiles.sql") break;
        await pg.exec(readFileSync(path.join(migrationsDir, file), "utf8"));
      }

      await pg.exec(`
        INSERT INTO platform_installations (id, name) VALUES ('pi_0050', 'Appliance 0050');
        INSERT INTO clusters (id, name, slug, wireguard_cidr) VALUES ('cls_custom_0050', 'Custom 0050', 'custom-0050', '10.215.0.0/24');
        INSERT INTO fault_domains (id, cluster_id, name, slug, provider_label) VALUES ('fd_custom_0050', 'cls_custom_0050', 'Custom FD', 'custom-fd', 'hetzner');

        INSERT INTO hosts (
          id, platform_installation_id, name, hostname, ipv4_address,
          total_cpu_milli, total_memory_bytes, total_storage_bytes,
          cluster_id, fault_domain_id, node_pool_id
        ) VALUES
        ('hst_rfc10', 'pi_0050', 'RFC10', 'rfc10.internal', '10.10.0.5', 4000, '8589934592', '53687091200', 'cluster_default', 'fd_default', 'pool_default'),
        ('hst_rfc172', 'pi_0050', 'RFC172', 'rfc172.internal', '172.16.4.20', 4000, '8589934592', '53687091200', 'cluster_default', 'fd_default', 'pool_default'),
        ('hst_rfc172_hi', 'pi_0050', 'RFC172Hi', 'rfc172hi.internal', '172.31.255.1', 4000, '8589934592', '53687091200', 'cluster_default', 'fd_default', 'pool_default'),
        ('hst_rfc192', 'pi_0050', 'RFC192', 'rfc192.internal', '192.168.10.2', 4000, '8589934592', '53687091200', 'cluster_default', 'fd_default', 'pool_default'),
        ('hst_cgnat_lo', 'pi_0050', 'CGNATLo', 'cgnat-lo.internal', '100.64.0.1', 4000, '8589934592', '53687091200', 'cluster_default', 'fd_default', 'pool_default'),
        ('hst_cgnat_hi', 'pi_0050', 'CGNATHi', 'cgnat-hi.internal', '100.127.0.9', 4000, '8589934592', '53687091200', 'cluster_default', 'fd_default', 'pool_default'),
        ('hst_loopback', 'pi_0050', 'Loopback', 'loopback.internal', '127.0.0.1', 4000, '8589934592', '53687091200', 'cluster_default', 'fd_default', 'pool_default'),
        ('hst_linklocal', 'pi_0050', 'LinkLocal', 'linklocal.internal', '169.254.1.10', 4000, '8589934592', '53687091200', 'cluster_default', 'fd_default', 'pool_default'),
        ('hst_mcast_224', 'pi_0050', 'Multicast224', 'mcast224.internal', '224.0.0.1', 4000, '8589934592', '53687091200', 'cluster_default', 'fd_default', 'pool_default'),
        ('hst_mcast_239', 'pi_0050', 'Multicast239', 'mcast239.internal', '239.255.255.250', 4000, '8589934592', '53687091200', 'cluster_default', 'fd_default', 'pool_default'),
        ('hst_resv_240', 'pi_0050', 'Reserved240', 'resv240.internal', '240.0.0.1', 4000, '8589934592', '53687091200', 'cluster_default', 'fd_default', 'pool_default'),
        ('hst_bcast_255', 'pi_0050', 'Broadcast255', 'bcast255.internal', '255.255.255.255', 4000, '8589934592', '53687091200', 'cluster_default', 'fd_default', 'pool_default'),
        ('hst_pub_1', 'pi_0050', 'Public1', 'pub1.example.com', '198.51.100.10', 4000, '8589934592', '53687091200', 'cluster_default', 'fd_default', 'pool_default'),
        ('hst_pub_172_32', 'pi_0050', 'Public17232', 'pub17232.example.com', '172.32.0.1', 4000, '8589934592', '53687091200', 'cluster_default', 'fd_default', 'pool_default'),
        ('hst_pub_100_63', 'pi_0050', 'Public10063', 'pub10063.example.com', '100.63.0.1', 4000, '8589934592', '53687091200', 'cluster_default', 'fd_default', 'pool_default'),
        ('hst_pub_100_128', 'pi_0050', 'Public100128', 'pub100128.example.com', '100.128.0.1', 4000, '8589934592', '53687091200', 'cluster_default', 'fd_default', 'pool_default'),
        ('hst_pub_223', 'pi_0050', 'Public223', 'pub223.example.com', '223.255.255.254', 4000, '8589934592', '53687091200', 'cluster_default', 'fd_default', 'pool_default'),
        ('hst_null_cls', 'pi_0050', 'NullClsCP', 'cp-null.example.com', '203.0.113.5', 4000, '8589934592', '53687091200', NULL, NULL, 'pool_default'),
        ('hst_cross_pool', 'pi_0050', 'CrossPool', 'cross-pool.example.com', '203.0.113.20', 4000, '8589934592', '53687091200', 'cls_custom_0050', 'fd_custom_0050', 'pool_default');
      `);

      const migration0050 = readFileSync(
        path.join(migrationsDir, "0050_cluster_params_and_host_nat_profiles.sql"),
        "utf8",
      );
      await pg.exec(migration0050);

      const rows = (
        await pg.query<{
          id: string;
          cluster_id: string | null;
          fault_domain_id: string | null;
          node_pool_id: string | null;
          network_exposure: string;
          private_ipv4: string | null;
          public_ipv4: string | null;
        }>(
          "SELECT id, cluster_id, fault_domain_id, node_pool_id, network_exposure, private_ipv4, public_ipv4 FROM hosts ORDER BY id",
        )
      ).rows;
      const byId = new Map(rows.map((r) => [r.id, r]));

      for (const [id, ip] of [
        ["hst_rfc10", "10.10.0.5"],
        ["hst_rfc172", "172.16.4.20"],
        ["hst_rfc172_hi", "172.31.255.1"],
        ["hst_rfc192", "192.168.10.2"],
        ["hst_cgnat_lo", "100.64.0.1"],
        ["hst_cgnat_hi", "100.127.0.9"],
        ["hst_loopback", "127.0.0.1"],
        ["hst_linklocal", "169.254.1.10"],
        ["hst_mcast_224", "224.0.0.1"],
        ["hst_mcast_239", "239.255.255.250"],
        ["hst_resv_240", "240.0.0.1"],
        ["hst_bcast_255", "255.255.255.255"],
      ] as const) {
        expect(byId.get(id)).toMatchObject({
          network_exposure: "nat-outbound",
          private_ipv4: ip,
          public_ipv4: null,
        });
      }

      for (const [id, ip] of [
        ["hst_pub_1", "198.51.100.10"],
        ["hst_pub_172_32", "172.32.0.1"],
        ["hst_pub_100_63", "100.63.0.1"],
        ["hst_pub_100_128", "100.128.0.1"],
        ["hst_pub_223", "223.255.255.254"],
      ] as const) {
        expect(byId.get(id)).toMatchObject({
          network_exposure: "public-direct",
          private_ipv4: null,
          public_ipv4: ip,
          node_pool_id: "pool_default",
        });
      }

      // Null cluster_id/fault_domain_id host was backfilled to cluster_default/fd_default
      expect(byId.get("hst_null_cls")).toMatchObject({
        cluster_id: "cluster_default",
        fault_domain_id: "fd_default",
        node_pool_id: "pool_default",
        network_exposure: "public-direct",
        public_ipv4: "203.0.113.5",
      });

      // Cross-cluster pool mismatch was cleared on custom-cluster host
      expect(byId.get("hst_cross_pool")).toMatchObject({
        cluster_id: "cls_custom_0050",
        fault_domain_id: "fd_custom_0050",
        node_pool_id: null,
        network_exposure: "public-direct",
        public_ipv4: "203.0.113.20",
      });

      // Modify a backfilled row, then re-run 0050: must be completely idempotent and preserve manual changes
      await pg.exec(`
        UPDATE hosts
        SET network_exposure = 'nat-port-forwarded', public_ipv4 = '203.0.113.99', wireguard_endpoint = '203.0.113.99:51820'
        WHERE id = 'hst_rfc10';
      `);
      await pg.exec(migration0050);

      const preserved = (
        await pg.query<{
          network_exposure: string;
          private_ipv4: string | null;
          public_ipv4: string | null;
          wireguard_endpoint: string | null;
        }>(
          "SELECT network_exposure, private_ipv4, public_ipv4, wireguard_endpoint FROM hosts WHERE id = 'hst_rfc10'",
        )
      ).rows[0];
      expect(preserved).toEqual({
        network_exposure: "nat-port-forwarded",
        private_ipv4: "10.10.0.5",
        public_ipv4: "203.0.113.99",
        wireguard_endpoint: "203.0.113.99:51820",
      });

      // Rollback-compatible INSERTs omitting new columns still succeed with defaults
      await pg.exec(`
        INSERT INTO clusters (id, name, slug, wireguard_cidr) VALUES ('cls_rb_0050', 'Rollback Cluster', 'rb-0050', '10.216.0.0/24');
        INSERT INTO hosts (
          id, platform_installation_id, name, hostname, ipv4_address,
          total_cpu_milli, total_memory_bytes, total_storage_bytes
        ) VALUES ('hst_rb_0050', 'pi_0050', 'Rollback Host', 'rb-0050.internal', '198.51.100.88', 2000, '4294967296', '21474836480');
      `);
      const rbCluster = (
        await pg.query<{ wireguard_listen_port: number; wireguard_mtu: number; default_node_pool_id: string | null }>(
          "SELECT wireguard_listen_port, wireguard_mtu, default_node_pool_id FROM clusters WHERE id = 'cls_rb_0050'",
        )
      ).rows[0];
      expect(rbCluster).toEqual({
        wireguard_listen_port: 51820,
        wireguard_mtu: 1420,
        default_node_pool_id: null,
      });

      // CHECK constraints enforce valid bounds
      await expect(
        pg.exec("INSERT INTO clusters (id, name, slug, wireguard_listen_port) VALUES ('cls_bad_port', 'Bad', 'bad-port', 80)"),
      ).rejects.toThrow();
      await expect(
        pg.exec("INSERT INTO clusters (id, name, slug, wireguard_mtu) VALUES ('cls_bad_mtu', 'Bad', 'bad-mtu', 1200)"),
      ).rejects.toThrow();
      await expect(
        pg.exec(`
          INSERT INTO hosts (
            id, platform_installation_id, name, hostname, ipv4_address,
            total_cpu_milli, total_memory_bytes, total_storage_bytes, network_exposure
          ) VALUES ('hst_bad_exp', 'pi_0050', 'BadExp', 'bad-exp.internal', '198.51.100.89', 2000, '4294967296', '21474836480', 'dmz')
        `),
      ).rejects.toThrow();
    } finally {
      await pg.close();
    }
  }, 60_000);
});

describe("@hosting-panel/database — Cluster Lifecycle, Fault Domain CRUD, NAT Profiles & Safe Host Deletion", () => {
  let client: DatabaseClient;

  beforeAll(async () => {
    client = createDatabaseClient({ mode: "pglite" });
    await client.migrate();
    await ensureDefaultClusterAndFaultDomain(client.db);

    await client.db
      .insert(platformInstallations)
      .values({ id: "pi_feat72", name: "FEAT-72 Test Appliance" })
      .onConflictDoNothing();
    await client.db
      .insert(organizations)
      .values({
        id: "org_feat72",
        platformInstallationId: "pi_feat72",
        name: "FEAT-72 Org",
        slug: "org-feat72",
      })
      .onConflictDoNothing();
  });

  afterAll(async () => {
    await client.close();
  });

  it("supports cluster CRUD, WireGuard param validation, CIDR lock, defaultNodePoolId validation, counts, and deletion guards", async () => {
    // Reject out-of-range WireGuard listen port & MTU
    await expect(
      createCluster(client.db, {
        name: "Bad Port",
        slug: "bad-port-cls",
        wireguardListenPort: 500,
      }),
    ).rejects.toSatisfy((err: unknown) => {
      const e = getRepoError(err);
      return e.code === "VALIDATION_ERROR" && e.details?.[0]?.field === "wireguardListenPort";
    });

    await expect(
      createCluster(client.db, {
        name: "Bad MTU",
        slug: "bad-mtu-cls",
        wireguardMtu: 1600,
      }),
    ).rejects.toSatisfy((err: unknown) => {
      const e = getRepoError(err);
      return e.code === "VALIDATION_ERROR" && e.details?.[0]?.field === "wireguardMtu";
    });

    // Create custom cluster with full parameters
    const cls = await createCluster(client.db, {
      name: "EU Edge",
      slug: "eu-edge-lifecycle",
      description: "European production cluster",
      region: "eu-central",
      wireguardCidr: "10.230.0.0/24",
      wireguardListenPort: 51825,
      wireguardMtu: 1380,
    });
    expect(cls).toMatchObject({
      name: "EU Edge",
      slug: "eu-edge-lifecycle",
      description: "European production cluster",
      region: "eu-central",
      wireguardCidr: "10.230.0.0/24",
      wireguardListenPort: 51825,
      wireguardMtu: 1380,
      defaultNodePoolId: null,
    });

    // Update empty cluster including changing CIDR (allowed because no nodes have wireguardIp yet)
    const updatedEmpty = await updateCluster(client.db, cls.id, {
      name: "EU Edge Primary",
      description: "Updated desc",
      region: "eu-west",
      wireguardCidr: "10.231.0.0/24",
      wireguardListenPort: 51830,
      wireguardMtu: 1400,
    });
    expect(updatedEmpty).toMatchObject({
      name: "EU Edge Primary",
      description: "Updated desc",
      region: "eu-west",
      wireguardCidr: "10.231.0.0/24",
      wireguardListenPort: 51830,
      wireguardMtu: 1400,
    });

    // Create pool in same cluster and pool in another cluster
    const samePool = await createNodePool(client.db, {
      clusterId: cls.id,
      name: "EU Workers",
      slug: "eu-workers",
      isolationPolicy: "dedicated",
    });
    const otherPool = await createNodePool(client.db, {
      clusterId: DEFAULT_CLUSTER_ID,
      name: "Default Extra Pool",
      slug: "default-extra",
      isolationPolicy: "dedicated",
    });

    // defaultNodePoolId validation: missing pool -> NOT_FOUND, wrong cluster -> VALIDATION_ERROR
    await expect(
      updateCluster(client.db, cls.id, { defaultNodePoolId: "pool_missing" }),
    ).rejects.toSatisfy((err: unknown) => {
      const e = getRepoError(err);
      return e.code === "NOT_FOUND" && e.details?.[0]?.reason === "node_pool_not_found";
    });

    await expect(
      updateCluster(client.db, cls.id, { defaultNodePoolId: otherPool.id }),
    ).rejects.toSatisfy((err: unknown) => {
      const e = getRepoError(err);
      return (
        e.code === "VALIDATION_ERROR" &&
        e.details?.[0]?.field === "defaultNodePoolId" &&
        e.details?.[0]?.reason === "cluster_default_pool_mismatch"
      );
    });

    // Valid same-cluster defaultNodePoolId succeeds
    const withDefaultPool = await updateCluster(client.db, cls.id, {
      defaultNodePoolId: samePool.id,
    });
    expect(withDefaultPool.defaultNodePoolId).toBe(samePool.id);

    // Create fault domain and enroll a worker -> receives samePool.id and locks cluster CIDR
    const fd = await createFaultDomain(client.db, {
      clusterId: cls.id,
      name: "Hetzner HEL1",
      slug: "hetzner-hel1",
      providerLabel: "hetzner",
    });
    const enr = await createNodeEnrollment(client.db, {
      clusterId: cls.id,
      faultDomainId: fd.id,
      label: "EU Worker 1",
      intendedRoles: ["worker"],
    });
    const enrolled = await consumeNodeEnrollmentTransactional(client.db, {
      token: enr.enrollmentToken,
      hostname: "eu-worker-1.example.com",
      ipv4Address: "198.51.100.101",
      wireguardPublicKey: WG_KEY_1,
      ipcEd25519PublicKey: ED25519_PEM_1,
      totalCpuMilli: 4000,
      totalMemoryBytes: "8589934592",
      totalStorageBytes: "53687091200",
    });
    expect(enrolled.host.nodePoolId).toBe(samePool.id);
    expect(enrolled.host.wireguardIp).toBe("10.231.0.2");

    // Counts reflect 1 node, 1 pool, 1 fault domain
    const withCounts = await listClustersWithCounts(client.db);
    const clsSummary = withCounts.find((c) => c.id === cls.id);
    expect(clsSummary).toMatchObject({
      nodeCount: 1,
      poolCount: 1,
      faultDomainCount: 1,
    });

    // Changing CIDR while node has wireguardIp is blocked with cluster_cidr_locked
    await expect(
      updateCluster(client.db, cls.id, { wireguardCidr: "10.232.0.0/24" }),
    ).rejects.toSatisfy((err: unknown) => {
      const e = getRepoError(err);
      return (
        e.code === "RESOURCE_LOCKED" &&
        e.details?.[0]?.field === "wireguardCidr" &&
        e.details?.[0]?.reason === "cluster_cidr_locked"
      );
    });

    // Delete guards: default cluster protected, cluster with nodes, cluster with pools
    await expect(deleteCluster(client.db, DEFAULT_CLUSTER_ID)).rejects.toSatisfy((err: unknown) => {
      const e = getRepoError(err);
      return e.code === "RESOURCE_LOCKED" && e.details?.[0]?.reason === "cluster_default_protected";
    });
    await expect(deleteCluster(client.db, "cls_missing")).rejects.toSatisfy(
      (err: unknown) => getRepoError(err).code === "NOT_FOUND",
    );
    await expect(deleteCluster(client.db, cls.id)).rejects.toSatisfy((err: unknown) => {
      const e = getRepoError(err);
      return e.code === "RESOURCE_LOCKED" && e.details?.[0]?.reason === "cluster_has_nodes";
    });

    // Delete node -> cluster still has pool -> blocked with cluster_has_pools
    await deleteHostTransactional(client.db, enrolled.host.id);
    await expect(deleteCluster(client.db, cls.id)).rejects.toSatisfy((err: unknown) => {
      const e = getRepoError(err);
      return e.code === "RESOURCE_LOCKED" && e.details?.[0]?.reason === "cluster_has_pools";
    });

    // Remove pool -> cluster now deletes cleanly (even with fault domain + historical enrollment)
    await client.db.delete(nodePools).where(eq(nodePools.id, samePool.id));
    const deletedCls = await deleteCluster(client.db, cls.id);
    expect(deletedCls.id).toBe(cls.id);
    expect(await findClusterById(client.db, cls.id)).toBeNull();
    expect(await findFaultDomainById(client.db, fd.id)).toBeNull();

    // Clean up extra pool on default cluster
    await client.db.delete(nodePools).where(eq(nodePools.id, otherPool.id));
  });

  it("supports fault domain update and deletion guards (default protected, nodes, pending enrollments vs historical enrollments)", async () => {
    const cls = await createCluster(client.db, {
      name: "FD Lifecycle Cluster",
      slug: "fd-lifecycle",
      wireguardCidr: "10.233.0.0/24",
    });
    const fd = await createFaultDomain(client.db, {
      clusterId: cls.id,
      name: "Rack A",
      slug: "rack-a",
      providerLabel: "ovh",
    });

    const updatedFd = await updateFaultDomain(client.db, fd.id, {
      name: "Rack A-1",
      providerLabel: "hetzner",
    });
    expect(updatedFd.name).toBe("Rack A-1");
    expect(updatedFd.providerLabel).toBe("hetzner");

    await expect(
      updateFaultDomain(client.db, "fd_missing", { name: "Nope" }),
    ).rejects.toSatisfy((err: unknown) => getRepoError(err).code === "NOT_FOUND");

    // Default fault domain cannot be deleted
    await expect(deleteFaultDomain(client.db, DEFAULT_FAULT_DOMAIN_ID)).rejects.toSatisfy(
      (err: unknown) => {
        const e = getRepoError(err);
        return (
          e.code === "RESOURCE_LOCKED" && e.details?.[0]?.reason === "fault_domain_default_protected"
        );
      },
    );

    // Pending enrollment blocks deletion
    const pending = await createNodeEnrollment(client.db, {
      clusterId: cls.id,
      faultDomainId: fd.id,
      label: "Pending Worker",
      intendedRoles: ["worker"],
    });
    await expect(deleteFaultDomain(client.db, fd.id)).rejects.toSatisfy((err: unknown) => {
      const e = getRepoError(err);
      return (
        e.code === "RESOURCE_LOCKED" && e.details?.[0]?.reason === "fault_domain_has_enrollments"
      );
    });

    // Enrolled host blocks deletion
    const enrolled = await consumeNodeEnrollmentTransactional(client.db, {
      token: pending.enrollmentToken,
      hostname: "fd-guard-worker.example.com",
      ipv4Address: "198.51.100.110",
      wireguardPublicKey: WG_KEY_2,
      ipcEd25519PublicKey: ED25519_PEM_1,
      totalCpuMilli: 4000,
      totalMemoryBytes: "8589934592",
      totalStorageBytes: "53687091200",
    });
    await expect(deleteFaultDomain(client.db, fd.id)).rejects.toSatisfy((err: unknown) => {
      const e = getRepoError(err);
      return e.code === "RESOURCE_LOCKED" && e.details?.[0]?.reason === "fault_domain_has_nodes";
    });

    // Also create a revoked enrollment on the same fault domain
    const revokedEnr = await createNodeEnrollment(client.db, {
      clusterId: cls.id,
      faultDomainId: fd.id,
      label: "Revoked Worker",
      intendedRoles: ["worker"],
    });
    await revokeNodeEnrollment(client.db, revokedEnr.enrollment.id);

    // Once host is removed and no pending enrollments remain, historical enrollments are cleaned up and FD deletes cleanly
    await deleteHostTransactional(client.db, enrolled.host.id);
    const deletedFd = await deleteFaultDomain(client.db, fd.id);
    expect(deletedFd.id).toBe(fd.id);
    expect(await findFaultDomainById(client.db, fd.id)).toBeNull();

    await deleteCluster(client.db, cls.id);
  });

  it("enforces custom-cluster pool assignment fix, NAT auto-detection, and Edge+NAT guard during enrollment", async () => {
    const customCls = await createCluster(client.db, {
      name: "NAT Test Cluster",
      slug: "nat-test-cls",
      wireguardCidr: "10.234.0.0/24",
    });
    const customFd = await createFaultDomain(client.db, {
      clusterId: customCls.id,
      name: "Home Lab",
      slug: "home-lab",
      providerLabel: "self-hosted",
    });

    // 1. Default cluster without defaultNodePoolId still assigns pool_default
    const defEnr = await createNodeEnrollment(client.db, {
      clusterId: DEFAULT_CLUSTER_ID,
      faultDomainId: DEFAULT_FAULT_DOMAIN_ID,
      label: "Default Cluster Worker",
      intendedRoles: ["worker"],
    });
    const defEnrolled = await consumeNodeEnrollmentTransactional(client.db, {
      token: defEnr.enrollmentToken,
      hostname: "default-cls-worker.example.com",
      ipv4Address: "198.51.100.120",
      wireguardPublicKey: WG_KEY_1,
      ipcEd25519PublicKey: ED25519_PEM_1,
      totalCpuMilli: 4000,
      totalMemoryBytes: "8589934592",
      totalStorageBytes: "53687091200",
    });
    expect(defEnrolled.host.nodePoolId).toBe(DEFAULT_NODE_POOL_ID);
    expect(defEnrolled.host.networkExposure).toBe("public-direct");
    expect(defEnrolled.host.publicIpv4).toBe("198.51.100.120");
    expect(defEnrolled.host.privateIpv4).toBeNull();

    // 2. Custom cluster without defaultNodePoolId assigns nodePoolId = null AND auto-detects nat-outbound on RFC1918 IP
    const natWorkerEnr = await createNodeEnrollment(client.db, {
      clusterId: customCls.id,
      faultDomainId: customFd.id,
      label: "NAT Worker",
      intendedRoles: ["worker", "data"],
    });
    const natWorker = await consumeNodeEnrollmentTransactional(client.db, {
      token: natWorkerEnr.enrollmentToken,
      hostname: "nat-worker.lan",
      ipv4Address: "192.168.50.10",
      wireguardPublicKey: WG_KEY_2,
      ipcEd25519PublicKey: ED25519_PEM_1,
      totalCpuMilli: 4000,
      totalMemoryBytes: "8589934592",
      totalStorageBytes: "53687091200",
    });
    expect(natWorker.host.nodePoolId).toBeNull();
    expect(natWorker.host.networkExposure).toBe("nat-outbound");
    expect(natWorker.host.privateIpv4).toBe("192.168.50.10");
    expect(natWorker.host.publicIpv4).toBeNull();
    expect(natWorker.host.wireguardEndpoint).toBeNull();

    // 3. Reject enrolling an Edge node behind outbound-only NAT (private IP, no public IPv4)
    const badEdgeEnr = await createNodeEnrollment(client.db, {
      clusterId: customCls.id,
      faultDomainId: customFd.id,
      label: "Bad NAT Edge",
      intendedRoles: ["edge", "worker"],
    });
    await expect(
      consumeNodeEnrollmentTransactional(client.db, {
        token: badEdgeEnr.enrollmentToken,
        hostname: "bad-nat-edge.lan",
        ipv4Address: "10.0.5.12",
        wireguardPublicKey: WG_KEY_3,
        ipcEd25519PublicKey: ED25519_PEM_2,
        totalCpuMilli: 4000,
        totalMemoryBytes: "8589934592",
        totalStorageBytes: "53687091200",
      }),
    ).rejects.toSatisfy((err: unknown) => {
      const e = getRepoError(err);
      return (
        e.code === "VALIDATION_ERROR" &&
        e.details?.[0]?.field === "intendedRoles" &&
        e.details?.[0]?.reason === "nat_node_cannot_be_public_edge"
      );
    });

    // 4. Same enrollment succeeds when nat-port-forwarded with a public routable IPv4 + WireGuard endpoint
    const forwardedEdge = await consumeNodeEnrollmentTransactional(client.db, {
      token: badEdgeEnr.enrollmentToken,
      hostname: "forwarded-edge.lan",
      ipv4Address: "10.0.5.12",
      networkExposure: "nat-port-forwarded",
      publicIpv4: "203.0.113.45",
      wireguardEndpoint: "203.0.113.45:51820",
      wireguardPublicKey: WG_KEY_3,
      ipcEd25519PublicKey: ED25519_PEM_2,
      totalCpuMilli: 4000,
      totalMemoryBytes: "8589934592",
      totalStorageBytes: "53687091200",
    });
    expect(forwardedEdge.host.networkExposure).toBe("nat-port-forwarded");
    expect(forwardedEdge.host.privateIpv4).toBe("10.0.5.12");
    expect(forwardedEdge.host.publicIpv4).toBe("203.0.113.45");
    expect(forwardedEdge.host.wireguardEndpoint).toBe("203.0.113.45:51820");

    // Verify listClusterWireguardPeers and listEdgeNodes expose NAT/WG fields
    const peers = await listClusterWireguardPeers(client.db, customCls.id);
    expect(peers).toHaveLength(2);
    expect(peers.map((p) => ({ id: p.id, exposure: p.networkExposure, pub: p.publicIpv4, ep: p.wireguardEndpoint }))).toEqual([
      { id: natWorker.host.id, exposure: "nat-outbound", pub: null, ep: null },
      { id: forwardedEdge.host.id, exposure: "nat-port-forwarded", pub: "203.0.113.45", ep: "203.0.113.45:51820" },
    ]);

    const edgeNodes = await listEdgeNodes(client.db, customCls.id);
    expect(edgeNodes).toHaveLength(1);
    expect(edgeNodes[0]).toMatchObject({
      id: forwardedEdge.host.id,
      networkExposure: "nat-port-forwarded",
      privateIpv4: "10.0.5.12",
      publicIpv4: "203.0.113.45",
    });

    // Clean up
    await deleteHostTransactional(client.db, defEnrolled.host.id);
    await deleteHostTransactional(client.db, natWorker.host.id);
    await deleteHostTransactional(client.db, forwardedEdge.host.id);
    await deleteCluster(client.db, customCls.id);
  });

  it("updates host topology: attaches local-uds host, enforces NAT/Edge rules, and reallocates WG IP + clears cross-cluster pool on cluster move", async () => {
    const clsA = await createCluster(client.db, {
      name: "Topology Cluster A",
      slug: "topo-a",
      wireguardCidr: "10.235.0.0/24",
    });
    const fdA = await createFaultDomain(client.db, {
      clusterId: clsA.id,
      name: "FD A",
      slug: "fd-a",
      providerLabel: "hetzner",
    });
    const poolA = await createNodePool(client.db, {
      clusterId: clsA.id,
      name: "Pool A",
      slug: "pool-a",
      isolationPolicy: "dedicated",
    });
    await updateCluster(client.db, clsA.id, { defaultNodePoolId: poolA.id });

    const clsB = await createCluster(client.db, {
      name: "Topology Cluster B",
      slug: "topo-b",
      wireguardCidr: "10.236.0.0/24",
    });
    const fdB = await createFaultDomain(client.db, {
      clusterId: clsB.id,
      name: "FD B",
      slug: "fd-b",
      providerLabel: "ovh",
    });

    // 1. Insert local-uds Control Plane host with null cluster/faultDomain and attach it to clsA/fdA
    await client.db.insert(hosts).values({
      id: "hst_local_cp_topo",
      platformInstallationId: "pi_feat72",
      name: "Local Control Plane",
      hostname: "cp-topo.example.com",
      ipv4Address: "203.0.113.10",
      publicIpv4: "203.0.113.10",
      networkExposure: "public-direct",
      transportMode: "local-uds",
      nodeRoles: ["control-plane", "edge", "worker", "data"],
      totalCpuMilli: 4000,
      totalMemoryBytes: "8589934592",
      totalStorageBytes: "53687091200",
      clusterId: null,
      faultDomainId: null,
    });

    const attachedCp = await updateHostTopology(client.db, "hst_local_cp_topo", {
      clusterId: clsA.id,
      faultDomainId: fdA.id,
      wireguardEndpoint: "203.0.113.10:51820",
    });
    expect(attachedCp.cluster?.id).toBe(clsA.id);
    expect(attachedCp.faultDomain?.id).toBe(fdA.id);
    expect(attachedCp.host.wireguardIp).toBeNull();
    expect(attachedCp.host.wireguardEndpoint).toBe("203.0.113.10:51820");

    // 2. Enroll remote worker into clsA (gets poolA and 10.235.0.2)
    const workerEnr = await createNodeEnrollment(client.db, {
      clusterId: clsA.id,
      faultDomainId: fdA.id,
      label: "Movable Worker",
      intendedRoles: ["worker"],
    });
    const worker = await consumeNodeEnrollmentTransactional(client.db, {
      token: workerEnr.enrollmentToken,
      hostname: "movable-worker.example.com",
      ipv4Address: "198.51.100.140",
      wireguardPublicKey: WG_KEY_4,
      ipcEd25519PublicKey: ED25519_PEM_2,
      totalCpuMilli: 4000,
      totalMemoryBytes: "8589934592",
      totalStorageBytes: "53687091200",
    });
    expect(worker.host.nodePoolId).toBe(poolA.id);
    expect(worker.host.wireguardIp).toBe("10.235.0.2");

    // Mismatched faultDomainId (clsB + fdA) must fail
    await expect(
      updateHostTopology(client.db, worker.host.id, {
        clusterId: clsB.id,
        faultDomainId: fdA.id,
      }),
    ).rejects.toSatisfy((err: unknown) => {
      const e = getRepoError(err);
      return (
        e.code === "VALIDATION_ERROR" &&
        e.details?.[0]?.field === "faultDomainId" &&
        e.details?.[0]?.reason === "fault_domain_cluster_mismatch"
      );
    });

    // Switch worker to nat-outbound -> clears publicIpv4 & wireguardEndpoint, sets privateIpv4
    const switchedToNat = await updateHostTopology(client.db, worker.host.id, {
      networkExposure: "nat-outbound",
      privateIpv4: "10.0.99.5",
    });
    expect(switchedToNat.host.networkExposure).toBe("nat-outbound");
    expect(switchedToNat.host.privateIpv4).toBe("10.0.99.5");
    expect(switchedToNat.host.publicIpv4).toBeNull();
    expect(switchedToNat.host.wireguardEndpoint).toBeNull();

    // Adding edge role while nat-outbound is rejected
    await expect(
      updateHostTopology(client.db, worker.host.id, {
        nodeRoles: ["edge", "worker"],
      }),
    ).rejects.toSatisfy((err: unknown) => {
      const e = getRepoError(err);
      return (
        e.code === "VALIDATION_ERROR" &&
        e.details?.[0]?.field === "nodeRoles" &&
        e.details?.[0]?.reason === "nat_node_cannot_be_public_edge"
      );
    });

    // Switching to nat-port-forwarded with private IP in publicIpv4 is rejected
    await expect(
      updateHostTopology(client.db, worker.host.id, {
        networkExposure: "nat-port-forwarded",
        publicIpv4: "192.168.1.5",
      }),
    ).rejects.toSatisfy((err: unknown) => {
      const e = getRepoError(err);
      return (
        e.code === "VALIDATION_ERROR" &&
        e.details?.[0]?.field === "publicIpv4" &&
        e.details?.[0]?.reason === "public_ipv4_required"
      );
    });

    // Move worker to clsB/fdB AND switch to nat-port-forwarded with public IPv4 + edge role
    const moved = await updateHostTopology(client.db, worker.host.id, {
      clusterId: clsB.id,
      faultDomainId: fdB.id,
      nodeRoles: ["edge", "worker"],
      networkExposure: "nat-port-forwarded",
      publicIpv4: "203.0.113.140",
      wireguardEndpoint: "203.0.113.140:51820",
    });
    expect(moved.cluster?.id).toBe(clsB.id);
    expect(moved.faultDomain?.id).toBe(fdB.id);
    expect(moved.host.nodePoolId).toBeNull(); // poolA belonged to clsA so it was cleared
    expect(moved.host.wireguardIp).toBe("10.236.0.2"); // reallocated from clsB's CIDR
    expect(moved.host.networkExposure).toBe("nat-port-forwarded");
    expect(moved.host.privateIpv4).toBe("10.0.99.5");
    expect(moved.host.publicIpv4).toBe("203.0.113.140");
    expect(moved.host.wireguardEndpoint).toBe("203.0.113.140:51820");

    // Clean up
    await deleteHostTransactional(client.db, worker.host.id);
    await client.db.delete(hosts).where(eq(hosts.id, "hst_local_cp_topo"));
    await client.db.delete(nodePools).where(eq(nodePools.id, poolA.id));
    await deleteCluster(client.db, clsA.id);
    await deleteCluster(client.db, clsB.id);
  });

  it("blocks deletion of local-uds hosts and hosts with active workloads, and deletes clean remote workers nullifying enrollment consumedHostId", async () => {
    // 1. Control Plane host (local-uds) is blocked
    await client.db.insert(hosts).values({
      id: "hst_cp_protected",
      platformInstallationId: "pi_feat72",
      name: "Protected CP",
      hostname: "cp-protected.example.com",
      ipv4Address: "203.0.113.2",
      publicIpv4: "203.0.113.2",
      transportMode: "local-uds",
      totalCpuMilli: 4000,
      totalMemoryBytes: "8589934592",
      totalStorageBytes: "53687091200",
      clusterId: DEFAULT_CLUSTER_ID,
      faultDomainId: DEFAULT_FAULT_DOMAIN_ID,
    });

    const cpBlockers = await checkHostDeletionBlockers(client.db, "hst_cp_protected");
    expect(cpBlockers).toMatchObject({
      isControlPlane: true,
      hasBlockers: true,
    });
    await expect(deleteHostTransactional(client.db, "hst_cp_protected")).rejects.toSatisfy(
      (err: unknown) => {
        const e = getRepoError(err);
        return e.code === "RESOURCE_LOCKED" && e.details?.[0]?.reason === "host_is_control_plane";
      },
    );

    // 2. Enroll a remote worker and attach active allocation, site, app stack, and HA workload replica
    const enr = await createNodeEnrollment(client.db, {
      clusterId: DEFAULT_CLUSTER_ID,
      faultDomainId: DEFAULT_FAULT_DOMAIN_ID,
      label: "Busy Worker",
      intendedRoles: ["worker"],
    });
    const worker = await consumeNodeEnrollmentTransactional(client.db, {
      token: enr.enrollmentToken,
      hostname: "busy-worker.example.com",
      ipv4Address: "198.51.100.200",
      wireguardPublicKey: WG_KEY_5,
      ipcEd25519PublicKey: ED25519_PEM_2,
      totalCpuMilli: 4000,
      totalMemoryBytes: "8589934592",
      totalStorageBytes: "53687091200",
    });

    await client.db.insert(hostAllocations).values({
      id: "alloc_busy_worker",
      hostId: worker.host.id,
      organizationId: "org_feat72",
      status: "active",
    });
    await client.db.insert(sites).values({
      id: "site_busy_worker",
      organizationId: "org_feat72",
      hostAllocationId: "alloc_busy_worker",
      name: "Busy Site",
      slug: "busy-site",
    });
    await client.db
      .insert(appTemplates)
      .values({
        id: "atpl_feat72",
        slug: "feat72-app",
        name: "FEAT-72 App",
        category: "utility",
      })
      .onConflictDoNothing();
    await client.db
      .insert(appTemplateVersions)
      .values({
        id: "atplv_feat72",
        templateId: "atpl_feat72",
        versionNumber: 1,
        source: "name: feat72\n",
        specVersion: 1,
        compiledSchema: {},
        specHash: "a".repeat(64),
      })
      .onConflictDoNothing();
    await client.db.insert(appStacks).values({
      id: "stk_feat72_busy",
      organizationId: "org_feat72",
      hostAllocationId: "alloc_busy_worker",
      templateId: "atpl_feat72",
      templateVersionId: "atplv_feat72",
      name: "Busy Stack",
      status: "running",
    });
    await client.db.insert(workloadReplicas).values({
      id: "wrep_feat72_busy",
      stackId: "stk_feat72_busy",
      organizationId: "org_feat72",
      hostId: worker.host.id,
      replicaIndex: 0,
      role: "primary",
      status: "running",
    });

    const busyBlockers = await checkHostDeletionBlockers(client.db, worker.host.id);
    expect(busyBlockers).toEqual({
      hostId: worker.host.id,
      isControlPlane: false,
      siteCount: 1,
      appStackCount: 1,
      activeAllocationCount: 1,
      workloadReplicaCount: 1,
      siteReplicaCount: 0,
      hasBlockers: true,
    });

    await expect(deleteHostTransactional(client.db, worker.host.id)).rejects.toSatisfy(
      (err: unknown) => {
        const e = getRepoError(err);
        return (
          e.code === "RESOURCE_LOCKED" &&
          e.details?.[0]?.reason === "host_has_active_workloads" &&
          (e.message ?? "").includes("1 site(s)") &&
          (e.message ?? "").includes("1 app stack(s)") &&
          (e.message ?? "").includes("1 active allocation(s)") &&
          (e.message ?? "").includes("1 HA workload replica(s)")
        );
      },
    );

    // 3. Remove active workloads and mark allocation as released (keeping soft-deleted stack row to test FK cleanup)
    await client.db.delete(workloadReplicas).where(eq(workloadReplicas.id, "wrep_feat72_busy"));
    await client.db.delete(sites).where(eq(sites.id, "site_busy_worker"));
    await client.db
      .update(appStacks)
      .set({ status: "deleted", deletedAt: new Date() })
      .where(eq(appStacks.id, "stk_feat72_busy"));
    await client.db
      .update(hostAllocations)
      .set({ status: "released" })
      .where(eq(hostAllocations.id, "alloc_busy_worker"));

    const cleanBlockers = await checkHostDeletionBlockers(client.db, worker.host.id);
    expect(cleanBlockers).toEqual({
      hostId: worker.host.id,
      isControlPlane: false,
      siteCount: 0,
      appStackCount: 0,
      activeAllocationCount: 0,
      workloadReplicaCount: 0,
      siteReplicaCount: 0,
      hasBlockers: false,
    });

    const deleted = await deleteHostTransactional(client.db, worker.host.id);
    expect(deleted.id).toBe(worker.host.id);
    expect(await findHostById(client.db, worker.host.id)).toBeNull();

    // Consumed enrollment row survives with consumedHostId nullified (ON DELETE SET NULL)
    const [enrAfter] = await client.db
      .select({ id: nodeEnrollments.id, consumedHostId: nodeEnrollments.consumedHostId })
      .from(nodeEnrollments)
      .where(eq(nodeEnrollments.id, worker.enrollment.id));
    expect(enrAfter).toEqual({
      id: worker.enrollment.id,
      consumedHostId: null,
    });

    // Clean up protected CP host directly
    await client.db.delete(hosts).where(eq(hosts.id, "hst_cp_protected"));
  });

  it("enforces review-fix guards: shared/inactive defaultNodePoolId, app_stack_domains soft-delete cleanup, cluster dependency guards, decommission prep, topology guards, and structured repo error details", async () => {
    const cls = await createCluster(client.db, {
      name: "Review Guards Cluster",
      slug: "review-guards-cls",
      wireguardCidr: "10.240.0.0/24",
    });
    const fd = await createFaultDomain(client.db, {
      clusterId: cls.id,
      name: "Guards FD",
      slug: "guards-fd",
      providerLabel: "hetzner",
    });
    const cls2 = await createCluster(client.db, {
      name: "Review Guards Cluster 2",
      slug: "review-guards-cls-2",
      wireguardCidr: "10.241.0.0/24",
    });
    const fd2 = await createFaultDomain(client.db, {
      clusterId: cls2.id,
      name: "Guards FD 2",
      slug: "guards-fd-2",
      providerLabel: "ovh",
    });

    // 1. defaultNodePoolId rejects shared pools and non-active pools
    const sharedPool = await createNodePool(client.db, {
      clusterId: cls.id,
      name: "Shared Pool",
      slug: "shared-pool",
      isolationPolicy: "shared",
    });
    await expect(
      updateCluster(client.db, cls.id, { defaultNodePoolId: sharedPool.id }),
    ).rejects.toSatisfy((err: unknown) => {
      const e = getRepoError(err);
      return (
        e.code === "VALIDATION_ERROR" &&
        e.details?.[0]?.field === "defaultNodePoolId" &&
        e.details?.[0]?.reason === "cluster_default_pool_must_be_dedicated"
      );
    });

    const drainingPool = await createNodePool(client.db, {
      clusterId: cls.id,
      name: "Draining Pool",
      slug: "draining-pool",
      isolationPolicy: "dedicated",
      status: "draining",
    });
    await expect(
      updateCluster(client.db, cls.id, { defaultNodePoolId: drainingPool.id }),
    ).rejects.toSatisfy((err: unknown) => {
      const e = getRepoError(err);
      return (
        e.code === "VALIDATION_ERROR" &&
        e.details?.[0]?.field === "defaultNodePoolId" &&
        e.details?.[0]?.reason === "pool_not_active"
      );
    });

    // If a configured default pool later becomes disabled/draining, consumeNodeEnrollmentTransactional leaves nodePoolId = null
    const activeDedicatedPool = await createNodePool(client.db, {
      clusterId: cls.id,
      name: "Active Dedicated Pool",
      slug: "active-ded-pool",
      isolationPolicy: "dedicated",
    });
    await updateCluster(client.db, cls.id, { defaultNodePoolId: activeDedicatedPool.id });
    await client.db
      .update(nodePools)
      .set({ status: "disabled" })
      .where(eq(nodePools.id, activeDedicatedPool.id));

    const enrDisabledPool = await createNodeEnrollment(client.db, {
      clusterId: cls.id,
      faultDomainId: fd.id,
      label: "Disabled Default Pool Worker",
      intendedRoles: ["worker"],
    });

    // 2. Enrollment rejects explicit non-public publicIpv4 even when networkExposure is omitted
    await expect(
      consumeNodeEnrollmentTransactional(client.db, {
        token: enrDisabledPool.enrollmentToken,
        hostname: "bad-pub-ip.lan",
        ipv4Address: "10.0.88.5",
        publicIpv4: "192.168.1.50",
        wireguardPublicKey: WG_KEY_1,
        ipcEd25519PublicKey: ED25519_PEM_1,
        totalCpuMilli: 4000,
        totalMemoryBytes: "8589934592",
        totalStorageBytes: "53687091200",
      }),
    ).rejects.toSatisfy((err: unknown) => {
      const e = getRepoError(err);
      return (
        e.code === "VALIDATION_ERROR" &&
        e.details?.[0]?.field === "publicIpv4" &&
        e.details?.[0]?.reason === "public_ipv4_required"
      );
    });

    // Enrollment rejects private/non-public wireguardEndpoint with reason "wireguard_endpoint_invalid"
    await expect(
      consumeNodeEnrollmentTransactional(client.db, {
        token: enrDisabledPool.enrollmentToken,
        hostname: "bad-wg-ep.example.com",
        ipv4Address: "198.51.100.150",
        wireguardEndpoint: "192.168.1.50:51820",
        wireguardPublicKey: WG_KEY_1,
        ipcEd25519PublicKey: ED25519_PEM_1,
        totalCpuMilli: 4000,
        totalMemoryBytes: "8589934592",
        totalStorageBytes: "53687091200",
      }),
    ).rejects.toSatisfy((err: unknown) => {
      const e = getRepoError(err);
      return (
        e.code === "VALIDATION_ERROR" &&
        e.details?.[0]?.field === "wireguardEndpoint" &&
        e.details?.[0]?.reason === "wireguard_endpoint_invalid"
      );
    });

    const worker = await consumeNodeEnrollmentTransactional(client.db, {
      token: enrDisabledPool.enrollmentToken,
      hostname: "disabled-pool-worker.example.com",
      ipv4Address: "198.51.100.151",
      wireguardPublicKey: WG_KEY_1,
      ipcEd25519PublicKey: ED25519_PEM_1,
      totalCpuMilli: 4000,
      totalMemoryBytes: "8589934592",
      totalStorageBytes: "53687091200",
    });
    expect(worker.host.nodePoolId).toBeNull();

    // 3. Switching a host with public ipv4Address to nat-outbound without explicit privateIpv4 sets privateIpv4 = null (never copies public IP!)
    const switchedNatNoPriv = await updateHostTopology(client.db, worker.host.id, {
      networkExposure: "nat-outbound",
    });
    expect(switchedNatNoPriv.host.networkExposure).toBe("nat-outbound");
    expect(switchedNatNoPriv.host.publicIpv4).toBeNull();
    expect(switchedNatNoPriv.host.privateIpv4).toBeNull();

    // 4. Moving a host to another cluster while it has active allocations is refused with host_has_active_workloads
    await client.db.insert(hostAllocations).values({
      id: "alloc_review_guard",
      hostId: worker.host.id,
      organizationId: "org_feat72",
      status: "active",
    });
    await expect(
      updateHostTopology(client.db, worker.host.id, {
        clusterId: cls2.id,
        faultDomainId: fd2.id,
      }),
    ).rejects.toSatisfy((err: unknown) => {
      const e = getRepoError(err);
      return (
        e.code === "RESOURCE_LOCKED" &&
        e.details?.[0]?.field === "clusterId" &&
        e.details?.[0]?.reason === "host_has_active_workloads"
      );
    });

    // 5. prepareHostForDecommissionTransactional refuses active workloads, then marks clean host drained
    await expect(
      prepareHostForDecommissionTransactional(client.db, worker.host.id),
    ).rejects.toSatisfy((err: unknown) => {
      const e = getRepoError(err);
      return e.code === "RESOURCE_LOCKED" && e.details?.[0]?.reason === "host_has_active_workloads";
    });
    expect(
      formatHostDeletionBlockerMessage(await checkHostDeletionBlockers(client.db, worker.host.id)),
    ).toContain("1 active allocation(s)");

    // Attach a soft-deleted stack with BOTH app_stack_components and redirecting app_stack_domains to released allocation
    await client.db.insert(appStacks).values({
      id: "stk_feat72_dom",
      organizationId: "org_feat72",
      hostAllocationId: "alloc_review_guard",
      templateId: "atpl_feat72",
      templateVersionId: "atplv_feat72",
      name: "Soft Deleted Stack With Domains",
      status: "deleted",
      deletedAt: new Date(),
    });
    await client.db.insert(appStackComponents).values({
      stackId: "stk_feat72_dom",
      organizationId: "org_feat72",
      componentKey: "web",
    });
    await client.db.insert(appStackDomains).values([
      {
        id: "asd_primary",
        stackId: "stk_feat72_dom",
        organizationId: "org_feat72",
        componentKey: "web",
        internalPort: 8080,
        hostname: "softdel-primary.example.com",
      },
      {
        id: "asd_redirect",
        stackId: "stk_feat72_dom",
        organizationId: "org_feat72",
        componentKey: "web",
        internalPort: 8080,
        hostname: "www.softdel-primary.example.com",
        redirectToDomainId: "asd_primary",
      },
    ]);
    await client.db
      .update(hostAllocations)
      .set({ status: "released" })
      .where(eq(hostAllocations.id, "alloc_review_guard"));

    const drained = await prepareHostForDecommissionTransactional(client.db, worker.host.id);
    expect(drained.status).toBe("drained");
    expect(drained.enrollmentStatus).toBe("enrolled");

    // deleteHostTransactional removes soft-deleted app_stack_domains + components + stack + released allocation cleanly
    const deletedWorker = await deleteHostTransactional(client.db, worker.host.id);
    expect(deletedWorker.id).toBe(worker.host.id);

    // 6. local-uds Control Plane host: refuses removing 'control-plane' role, and moving with non-null wireguardIp allocates .1
    await client.db.insert(hosts).values({
      id: "hst_cp_wg_move",
      platformInstallationId: "pi_feat72",
      name: "CP WG Move",
      hostname: "cp-wg-move.example.com",
      ipv4Address: "203.0.113.11",
      publicIpv4: "203.0.113.11",
      networkExposure: "public-direct",
      transportMode: "local-uds",
      nodeRoles: ["control-plane", "edge", "worker"],
      wireguardIp: "10.240.0.1",
      totalCpuMilli: 4000,
      totalMemoryBytes: "8589934592",
      totalStorageBytes: "53687091200",
      clusterId: cls.id,
      faultDomainId: fd.id,
    });

    await expect(
      updateHostTopology(client.db, "hst_cp_wg_move", {
        nodeRoles: ["edge", "worker"],
      }),
    ).rejects.toSatisfy((err: unknown) => {
      const e = getRepoError(err);
      return (
        e.code === "VALIDATION_ERROR" &&
        e.details?.[0]?.field === "nodeRoles" &&
        e.details?.[0]?.reason === "control_plane_role_required"
      );
    });

    const movedCp = await updateHostTopology(client.db, "hst_cp_wg_move", {
      clusterId: cls2.id,
      faultDomainId: fd2.id,
    });
    expect(movedCp.host.wireguardIp).toBe("10.241.0.1");
    await client.db.delete(hosts).where(eq(hosts.id, "hst_cp_wg_move"));

    // 7. deleteCluster guards for managed_services, dns_failover_records, and pending node_enrollments
    await client.db.delete(nodePools).where(eq(nodePools.clusterId, cls.id));

    await client.db.insert(managedServices).values({
      id: "msvc_guard_1",
      organizationId: "org_feat72",
      clusterId: cls.id,
      kind: "postgres-ha",
      name: "guard-pg",
      endpointHost: "10.240.0.50",
      endpointPort: 5432,
      credentialsCiphertextBase64: "AAAA",
      credentialsIvBase64: "AAAA",
      credentialsAuthTagBase64: "AAAA",
    });
    await expect(deleteCluster(client.db, cls.id)).rejects.toSatisfy((err: unknown) => {
      const e = getRepoError(err);
      return (
        e.code === "RESOURCE_LOCKED" &&
        e.details?.[0]?.field === "clusterId" &&
        e.details?.[0]?.reason === "cluster_has_managed_services"
      );
    });
    await client.db.delete(managedServices).where(eq(managedServices.id, "msvc_guard_1"));

    await client.db.insert(dnsFailoverRecords).values({
      id: "dfr_guard_1",
      clusterId: cls.id,
      organizationId: "org_feat72",
      hostname: "ha-guard.example.com",
    });
    await expect(deleteCluster(client.db, cls.id)).rejects.toSatisfy((err: unknown) => {
      const e = getRepoError(err);
      return (
        e.code === "RESOURCE_LOCKED" &&
        e.details?.[0]?.field === "clusterId" &&
        e.details?.[0]?.reason === "cluster_has_dns_failover_records"
      );
    });
    await client.db.delete(dnsFailoverRecords).where(eq(dnsFailoverRecords.id, "dfr_guard_1"));

    const pendingEnr = await createNodeEnrollment(client.db, {
      clusterId: cls.id,
      faultDomainId: fd.id,
      label: "Blocking Pending Enrollment",
      intendedRoles: ["worker"],
    });
    await expect(deleteCluster(client.db, cls.id)).rejects.toSatisfy((err: unknown) => {
      const e = getRepoError(err);
      return (
        e.code === "RESOURCE_LOCKED" &&
        e.details?.[0]?.field === "clusterId" &&
        e.details?.[0]?.reason === "cluster_has_pending_enrollments"
      );
    });

    // Revoking pending enrollment allows deleting cluster (historical revoked + enrolled rows cleaned up)
    await revokeNodeEnrollment(client.db, pendingEnr.enrollment.id);
    const deletedCls = await deleteCluster(client.db, cls.id);
    expect(deletedCls.id).toBe(cls.id);

    // 8. Structured details on adjacent repo errors
    await expect(
      createFaultDomain(client.db, {
        clusterId: "cls_nonexistent",
        name: "Orphan",
        slug: "orphan-fd",
      }),
    ).rejects.toSatisfy((err: unknown) => {
      const e = getRepoError(err);
      return (
        e.code === "NOT_FOUND" &&
        e.details?.[0]?.field === "clusterId" &&
        e.details?.[0]?.reason === "cluster_not_found"
      );
    });

    await expect(
      createNodeEnrollment(client.db, {
        clusterId: "cls_nonexistent",
        faultDomainId: fd2.id,
        label: "Bad Cluster",
        intendedRoles: ["worker"],
      }),
    ).rejects.toSatisfy((err: unknown) => {
      const e = getRepoError(err);
      return (
        e.code === "NOT_FOUND" &&
        e.details?.[0]?.field === "clusterId" &&
        e.details?.[0]?.reason === "cluster_not_found"
      );
    });

    await expect(
      createNodeEnrollment(client.db, {
        clusterId: cls2.id,
        faultDomainId: "fd_nonexistent",
        label: "Bad FD",
        intendedRoles: ["worker"],
      }),
    ).rejects.toSatisfy((err: unknown) => {
      const e = getRepoError(err);
      return (
        e.code === "NOT_FOUND" &&
        e.details?.[0]?.field === "faultDomainId" &&
        e.details?.[0]?.reason === "fault_domain_not_found"
      );
    });

    await expect(
      createNodeEnrollment(client.db, {
        clusterId: cls2.id,
        faultDomainId: DEFAULT_FAULT_DOMAIN_ID,
        label: "Mismatched FD",
        intendedRoles: ["worker"],
      }),
    ).rejects.toSatisfy((err: unknown) => {
      const e = getRepoError(err);
      return (
        e.code === "VALIDATION_ERROR" &&
        e.details?.[0]?.field === "faultDomainId" &&
        e.details?.[0]?.reason === "fault_domain_cluster_mismatch"
      );
    });

    await expect(revokeNodeEnrollment(client.db, "enr_nonexistent")).rejects.toSatisfy(
      (err: unknown) => {
        const e = getRepoError(err);
        return (
          e.code === "NOT_FOUND" &&
          e.details?.[0]?.field === "enrollmentId" &&
          e.details?.[0]?.reason === "enrollment_not_found"
        );
      },
    );

    // Exhaust /30 CIDR to verify structured wireguard_cidr_exhausted detail, and verify enrollment_not_pending on enrolled token
    const tinyCls = await createCluster(client.db, {
      name: "Tiny CIDR Check",
      slug: "tiny-cidr-check",
      wireguardCidr: "10.242.0.0/30",
    });
    const tinyFd = await createFaultDomain(client.db, {
      clusterId: tinyCls.id,
      name: "Tiny FD",
      slug: "tiny-fd-check",
    });
    const tEnr1 = await createNodeEnrollment(client.db, {
      clusterId: tinyCls.id,
      faultDomainId: tinyFd.id,
      label: "Tiny 1",
      intendedRoles: ["worker"],
    });
    const tEnr2 = await createNodeEnrollment(client.db, {
      clusterId: tinyCls.id,
      faultDomainId: tinyFd.id,
      label: "Tiny 2",
      intendedRoles: ["worker"],
    });
    const tHost1 = await consumeNodeEnrollmentTransactional(client.db, {
      token: tEnr1.enrollmentToken,
      hostname: "tiny-check-1.example.com",
      ipv4Address: "203.0.113.201",
      wireguardPublicKey: WG_KEY_2,
      ipcEd25519PublicKey: ED25519_PEM_1,
      totalCpuMilli: 2000,
      totalMemoryBytes: "4294967296",
      totalStorageBytes: "21474836480",
    });
    await expect(revokeNodeEnrollment(client.db, tEnr1.enrollment.id)).rejects.toSatisfy(
      (err: unknown) => {
        const e = getRepoError(err);
        return (
          e.code === "VALIDATION_ERROR" &&
          e.details?.[0]?.field === "status" &&
          e.details?.[0]?.reason === "enrollment_not_pending"
        );
      },
    );
    await expect(
      consumeNodeEnrollmentTransactional(client.db, {
        token: tEnr2.enrollmentToken,
        hostname: "tiny-check-2.example.com",
        ipv4Address: "203.0.113.202",
        wireguardPublicKey: WG_KEY_3,
        ipcEd25519PublicKey: ED25519_PEM_2,
        totalCpuMilli: 2000,
        totalMemoryBytes: "4294967296",
        totalStorageBytes: "21474836480",
      }),
    ).rejects.toSatisfy((err: unknown) => {
      const e = getRepoError(err);
      return (
        e.code === "QUOTA_EXCEEDED" &&
        e.details?.[0]?.field === "wireguardCidr" &&
        e.details?.[0]?.reason === "wireguard_cidr_exhausted"
      );
    });

    // Clean up
    await revokeNodeEnrollment(client.db, tEnr2.enrollment.id);
    await deleteHostTransactional(client.db, tHost1.host.id);
    await deleteCluster(client.db, tinyCls.id);
    await deleteCluster(client.db, cls2.id);
  });
});
