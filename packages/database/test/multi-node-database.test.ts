import { generateKeyPairSync } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  DEFAULT_CLUSTER_ID,
  DEFAULT_FAULT_DOMAIN_ID,
  acquireOrRenewControlPlaneLease,
  consumeNodeEnrollmentTransactional,
  createCluster,
  createDatabaseClient,
  createFaultDomain,
  createNodeEnrollment,
  enqueueOperationTransactional,
  ensureDefaultClusterAndFaultDomain,
  eq,
  findClusterById,
  findFaultDomainById,
  findHostById,
  hashEnrollmentToken,
  isAuthRateLimited,
  listClusters,
  listFaultDomains,
  listNodeEnrollments,
  nodeEnrollments,
  organizations,
  platformInstallations,
  pruneExpiredAuthRateLimits,
  recordAuthRateLimitHit,
  releaseControlPlaneLease,
  resolveMigrationsDirectory,
  revokeNodeEnrollment,
  type DatabaseClient,
} from "../src/index.js";

const SAMPLE_WG_PUB_1 = Buffer.alloc(32, 11).toString("base64");
const SAMPLE_WG_PUB_2 = Buffer.alloc(32, 22).toString("base64");
const SAMPLE_WG_PUB_3 = Buffer.alloc(32, 33).toString("base64");
const { publicKey: SAMPLE_ED25519_PEM_1 } = generateKeyPairSync("ed25519", {
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
});
const { publicKey: SAMPLE_ED25519_PEM_2 } = generateKeyPairSync("ed25519", {
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
});

function getErrorCode(err: unknown): string | undefined {
  return (err as { code?: string } | null)?.code;
}

describe("@hosting-panel/database — Migration 0046 Backfill & Idempotency", () => {
  it("backfills pre-existing hosts to cluster_default/fd_default and re-runs idempotently", async () => {
    const pg = new PGlite();
    await pg.waitReady;
    try {
      const migrationsDir = resolveMigrationsDirectory();
      const files = readdirSync(migrationsDir)
        .filter((f) => f.endsWith(".sql"))
        .sort((a, b) => a.localeCompare(b));

      for (const file of files) {
        if (file === "0046_multi_node_control_plane.sql") break;
        await pg.exec(readFileSync(path.join(migrationsDir, file), "utf8"));
      }

      await pg.exec(`
        INSERT INTO platform_installations (id, name) VALUES ('pi_legacy', 'Legacy Appliance');
        INSERT INTO hosts (
          id, platform_installation_id, name, hostname, ipv4_address,
          total_cpu_milli, total_memory_bytes, total_storage_bytes
        ) VALUES (
          'hst_legacy', 'pi_legacy', 'Legacy Host', 'legacy.internal', '192.0.2.10',
          4000, '8589934592', '53687091200'
        );
      `);

      const migration0046 = readFileSync(
        path.join(migrationsDir, "0046_multi_node_control_plane.sql"),
        "utf8",
      );
      await pg.exec(migration0046);
      // Second execution must remain completely idempotent
      await pg.exec(migration0046);

      const hostRes = await pg.query<{
        cluster_id: string;
        fault_domain_id: string;
        node_roles: string[];
        transport_mode: string;
        enrollment_status: string;
        fencing_epoch: string | number;
      }>("SELECT cluster_id, fault_domain_id, node_roles, transport_mode, enrollment_status, fencing_epoch FROM hosts WHERE id = 'hst_legacy'");

      expect(hostRes.rows[0]).toEqual({
        cluster_id: "cluster_default",
        fault_domain_id: "fd_default",
        node_roles: ["control-plane", "edge", "worker", "data"],
        transport_mode: "local-uds",
        enrollment_status: "enrolled",
        fencing_epoch: expect.anything(),
      });
      expect(Number(hostRes.rows[0]!.fencing_epoch)).toBe(1);

      // Rollback-compatible INSERT omitting new columns still works
      await pg.exec(`
        INSERT INTO hosts (
          id, platform_installation_id, name, hostname, ipv4_address,
          total_cpu_milli, total_memory_bytes, total_storage_bytes
        ) VALUES (
          'hst_rollback', 'pi_legacy', 'Rollback Host', 'rollback.internal', '192.0.2.11',
          2000, '4294967296', '21474836480'
        );
      `);
      const rollbackRes = await pg.query<{ id: string }>("SELECT id FROM hosts WHERE id = 'hst_rollback'");
      expect(rollbackRes.rows).toHaveLength(1);
    } finally {
      await pg.close();
    }
  }, 60_000);
});

describe("@hosting-panel/database — Multi-Node Repository, Leases & Auth Rate Limits", () => {
  let client: DatabaseClient;

  beforeAll(async () => {
    client = createDatabaseClient({ mode: "pglite" });
    await client.migrate();
  });

  afterAll(async () => {
    await client.close();
  });

  it("manages default and custom clusters and fault domains with conflict checks", async () => {
    const defaults = await ensureDefaultClusterAndFaultDomain(client.db);
    expect(defaults.cluster.id).toBe(DEFAULT_CLUSTER_ID);
    expect(defaults.cluster.wireguardCidr).toBe("10.200.0.0/16");
    expect(defaults.faultDomain.id).toBe(DEFAULT_FAULT_DOMAIN_ID);
    expect(defaults.faultDomain.clusterId).toBe(DEFAULT_CLUSTER_ID);

    const euCluster = await createCluster(client.db, {
      name: "EU Production",
      slug: "eu-prod",
      wireguardCidr: "10.201.0.0/24",
    });
    expect(euCluster.wireguardCidr).toBe("10.201.0.0/24");
    expect((await findClusterById(client.db, euCluster.id))?.slug).toBe("eu-prod");
    expect((await listClusters(client.db)).map((c) => c.slug)).toContain("eu-prod");

    await expect(
      createCluster(client.db, { name: "Duplicate", slug: "eu-prod" }),
    ).rejects.toSatisfy((err: unknown) => getErrorCode(err) === "ALREADY_EXISTS");

    await expect(
      createCluster(client.db, { name: "Bad CIDR", slug: "bad-cidr", wireguardCidr: "10.0.0.1/24" }),
    ).rejects.toSatisfy((err: unknown) => getErrorCode(err) === "VALIDATION_ERROR");

    const hetznerFd = await createFaultDomain(client.db, {
      clusterId: euCluster.id,
      name: "Hetzner Falkenstein",
      slug: "hetzner-fsn1",
      providerLabel: "hetzner",
    });
    expect(hetznerFd.providerLabel).toBe("hetzner");
    expect((await findFaultDomainById(client.db, hetznerFd.id))?.slug).toBe("hetzner-fsn1");
    expect(await listFaultDomains(client.db, euCluster.id)).toHaveLength(1);

    await expect(
      createFaultDomain(client.db, {
        clusterId: "cluster_missing",
        name: "Orphan",
        slug: "orphan",
      }),
    ).rejects.toSatisfy((err: unknown) => getErrorCode(err) === "NOT_FOUND");

    await expect(
      createFaultDomain(client.db, {
        clusterId: euCluster.id,
        name: "Duplicate Slug",
        slug: "hetzner-fsn1",
      }),
    ).rejects.toSatisfy((err: unknown) => getErrorCode(err) === "ALREADY_EXISTS");
  });

  it("handles enrollment creation, SHA-256 token hashing, sequential WireGuard IP allocation, replay rejection, revocation, and expiry", async () => {
    const cluster = await createCluster(client.db, {
      name: "Mesh Cluster",
      slug: "mesh-cluster",
      wireguardCidr: "10.210.0.0/24",
    });
    const fd = await createFaultDomain(client.db, {
      clusterId: cluster.id,
      name: "OVH Gravelines",
      slug: "ovh-gra",
      providerLabel: "ovh",
    });

    const created1 = await createNodeEnrollment(client.db, {
      clusterId: cluster.id,
      faultDomainId: fd.id,
      label: "Worker 1",
      intendedRoles: ["worker", "data"],
      ttlMinutes: 30,
    });
    expect(created1.enrollmentToken.length).toBeGreaterThanOrEqual(32);
    expect("tokenHash" in created1.enrollment).toBe(false);
    expect("token" in created1.enrollment).toBe(false);

    // Stored row must hold SHA-256 hash, never plaintext
    const [rawRow] = await client.db
      .select({ tokenHash: nodeEnrollments.tokenHash })
      .from(nodeEnrollments)
      .where(eq(nodeEnrollments.id, created1.enrollment.id));
    expect(rawRow?.tokenHash).toBe(hashEnrollmentToken(created1.enrollmentToken));
    expect(rawRow?.tokenHash).not.toBe(created1.enrollmentToken);

    const listed = await listNodeEnrollments(client.db, cluster.id);
    expect(listed).toHaveLength(1);
    expect("tokenHash" in listed[0]!).toBe(false);

    // Consume first enrollment -> gets .2 (.1 reserved for Control Plane)
    const enrolled1 = await consumeNodeEnrollmentTransactional(client.db, {
      token: created1.enrollmentToken,
      hostname: "worker-mesh-01.internal",
      ipv4Address: "198.51.100.10",
      wireguardPublicKey: SAMPLE_WG_PUB_1,
      ipcEd25519PublicKey: SAMPLE_ED25519_PEM_1,
      totalCpuMilli: 8000,
      totalMemoryBytes: "17179869184",
      totalStorageBytes: "107374182400",
    });

    expect(enrolled1.host.wireguardIp).toBe("10.210.0.2");
    expect(enrolled1.host.transportMode).toBe("remote-outbound");
    expect(enrolled1.host.status).toBe("ready");
    expect(enrolled1.host.hostingMode).toBe("dedicated");
    expect(enrolled1.host.nodePoolId).toBeNull();
    expect(enrolled1.host.networkExposure).toBe("public-direct");
    expect(enrolled1.host.publicIpv4).toBe("198.51.100.10");
    expect(enrolled1.host.privateIpv4).toBeNull();
    expect(enrolled1.host.nodeRoles).toEqual(["worker", "data"]);
    expect(enrolled1.host.enrollmentStatus).toBe("enrolled");
    expect(enrolled1.host.fencingEpoch).toBe(1);
    expect(enrolled1.cluster.id).toBe(cluster.id);
    expect(enrolled1.faultDomain.id).toBe(fd.id);
    expect(enrolled1.enrollment.status).toBe("enrolled");
    expect(enrolled1.enrollment.consumedHostId).toBe(enrolled1.host.id);
    expect(enrolled1.enrollment.consumedAt).not.toBeNull();

    const foundHost = await findHostById(client.db, enrolled1.host.id);
    expect(foundHost?.host.id).toBe(enrolled1.host.id);
    expect(foundHost?.cluster?.slug).toBe("mesh-cluster");
    expect(foundHost?.faultDomain?.providerLabel).toBe("ovh");

    // Replay of consumed token must be rejected
    await expect(
      consumeNodeEnrollmentTransactional(client.db, {
        token: created1.enrollmentToken,
        hostname: "worker-mesh-replay.internal",
        ipv4Address: "198.51.100.11",
        wireguardPublicKey: SAMPLE_WG_PUB_2,
        ipcEd25519PublicKey: SAMPLE_ED25519_PEM_2,
        totalCpuMilli: 4000,
        totalMemoryBytes: "8589934592",
        totalStorageBytes: "53687091200",
      }),
    ).rejects.toSatisfy((err: unknown) => getErrorCode(err) === "NODE_ENROLLMENT_INVALID");

    // Unknown token rejected
    await expect(
      consumeNodeEnrollmentTransactional(client.db, {
        token: "non-existent-enrollment-token-1234567890",
        hostname: "worker-unknown.internal",
        ipv4Address: "198.51.100.12",
        wireguardPublicKey: SAMPLE_WG_PUB_2,
        ipcEd25519PublicKey: SAMPLE_ED25519_PEM_2,
        totalCpuMilli: 4000,
        totalMemoryBytes: "8589934592",
        totalStorageBytes: "53687091200",
      }),
    ).rejects.toSatisfy((err: unknown) => getErrorCode(err) === "NODE_ENROLLMENT_INVALID");

    // Second worker in same cluster gets .3
    const created2 = await createNodeEnrollment(client.db, {
      clusterId: cluster.id,
      faultDomainId: fd.id,
      label: "Worker 2",
      intendedRoles: ["edge"],
    });
    const enrolled2 = await consumeNodeEnrollmentTransactional(client.db, {
      token: created2.enrollmentToken,
      hostname: "edge-mesh-02.internal",
      ipv4Address: "198.51.100.20",
      wireguardPublicKey: SAMPLE_WG_PUB_2,
      ipcEd25519PublicKey: SAMPLE_ED25519_PEM_2,
      totalCpuMilli: 4000,
      totalMemoryBytes: "8589934592",
      totalStorageBytes: "53687091200",
    });
    expect(enrolled2.host.wireguardIp).toBe("10.210.0.3");

    // Revoked enrollment cannot be consumed
    const toRevoke = await createNodeEnrollment(client.db, {
      clusterId: cluster.id,
      faultDomainId: fd.id,
      label: "Revoked Worker",
      intendedRoles: ["worker"],
    });
    const revoked = await revokeNodeEnrollment(client.db, toRevoke.enrollment.id);
    expect(revoked.status).toBe("revoked");
    await expect(
      consumeNodeEnrollmentTransactional(client.db, {
        token: toRevoke.enrollmentToken,
        hostname: "worker-revoked.internal",
        ipv4Address: "198.51.100.30",
        wireguardPublicKey: SAMPLE_WG_PUB_3,
        ipcEd25519PublicKey: SAMPLE_ED25519_PEM_1,
        totalCpuMilli: 4000,
        totalMemoryBytes: "8589934592",
        totalStorageBytes: "53687091200",
      }),
    ).rejects.toSatisfy((err: unknown) => getErrorCode(err) === "NODE_ENROLLMENT_INVALID");

    // Expired enrollment fails with NODE_ENROLLMENT_EXPIRED
    const now = new Date("2026-12-17T12:00:00.000Z");
    const expired = await createNodeEnrollment(client.db, {
      clusterId: cluster.id,
      faultDomainId: fd.id,
      label: "Expired Worker",
      intendedRoles: ["worker"],
      expiresAt: new Date(now.getTime() - 1000),
      now,
    });
    await expect(
      consumeNodeEnrollmentTransactional(client.db, {
        token: expired.enrollmentToken,
        hostname: "worker-expired.internal",
        ipv4Address: "198.51.100.40",
        wireguardPublicKey: SAMPLE_WG_PUB_3,
        ipcEd25519PublicKey: SAMPLE_ED25519_PEM_1,
        totalCpuMilli: 4000,
        totalMemoryBytes: "8589934592",
        totalStorageBytes: "53687091200",
        now,
      }),
    ).rejects.toSatisfy((err: unknown) => getErrorCode(err) === "NODE_ENROLLMENT_EXPIRED");
  });

  it("enforces /30 CIDR exhaustion when allocating WireGuard IPs", async () => {
    const tinyCluster = await createCluster(client.db, {
      name: "Tiny /30",
      slug: "tiny-30",
      wireguardCidr: "10.250.0.0/30",
    });
    const fd = await createFaultDomain(client.db, {
      clusterId: tinyCluster.id,
      name: "Tiny FD",
      slug: "tiny-fd",
    });
    const e1 = await createNodeEnrollment(client.db, {
      clusterId: tinyCluster.id,
      faultDomainId: fd.id,
      label: "Only Worker",
      intendedRoles: ["worker"],
    });
    const e2 = await createNodeEnrollment(client.db, {
      clusterId: tinyCluster.id,
      faultDomainId: fd.id,
      label: "Overflow Worker",
      intendedRoles: ["worker"],
    });

    const first = await consumeNodeEnrollmentTransactional(client.db, {
      token: e1.enrollmentToken,
      hostname: "tiny-1.internal",
      ipv4Address: "203.0.113.1",
      wireguardPublicKey: SAMPLE_WG_PUB_1,
      ipcEd25519PublicKey: SAMPLE_ED25519_PEM_1,
      totalCpuMilli: 2000,
      totalMemoryBytes: "4294967296",
      totalStorageBytes: "21474836480",
    });
    expect(first.host.wireguardIp).toBe("10.250.0.2");

    await expect(
      consumeNodeEnrollmentTransactional(client.db, {
        token: e2.enrollmentToken,
        hostname: "tiny-2.internal",
        ipv4Address: "203.0.113.2",
        wireguardPublicKey: SAMPLE_WG_PUB_2,
        ipcEd25519PublicKey: SAMPLE_ED25519_PEM_2,
        totalCpuMilli: 2000,
        totalMemoryBytes: "4294967296",
        totalStorageBytes: "21474836480",
      }),
    ).rejects.toSatisfy((err: unknown) => getErrorCode(err) === "QUOTA_EXCEEDED");
  });

  it("persists optional targetHostId on operations and outbox_events without breaking existing callers", async () => {
    await client.db
      .insert(platformInstallations)
      .values({ id: "inst_op_test", name: "Op Test" })
      .onConflictDoNothing();
    await client.db
      .insert(organizations)
      .values({
        id: "org_op_test",
        platformInstallationId: "inst_op_test",
        name: "Org Op",
        slug: "org-op-test",
      })
      .onConflictDoNothing();

    const defaults = await ensureDefaultClusterAndFaultDomain(client.db);
    const enrollment = await createNodeEnrollment(client.db, {
      clusterId: defaults.cluster.id,
      faultDomainId: defaults.faultDomain.id,
      label: "Op Target Host",
      intendedRoles: ["worker"],
    });
    const enrolled = await consumeNodeEnrollmentTransactional(client.db, {
      token: enrollment.enrollmentToken,
      hostname: "op-target.internal",
      ipv4Address: "198.51.100.77",
      wireguardPublicKey: SAMPLE_WG_PUB_3,
      ipcEd25519PublicKey: SAMPLE_ED25519_PEM_1,
      totalCpuMilli: 4000,
      totalMemoryBytes: "8589934592",
      totalStorageBytes: "53687091200",
    });

    const withoutTarget = await enqueueOperationTransactional(client.db, {
      organizationId: "org_op_test",
      kind: "site.provision",
      resourceType: "site",
      resourceId: "site_no_target",
    });
    expect(withoutTarget.operation.targetHostId).toBeNull();
    expect(withoutTarget.outbox?.targetHostId).toBeNull();

    const withTarget = await enqueueOperationTransactional(client.db, {
      organizationId: "org_op_test",
      kind: "site.provision",
      resourceType: "site",
      resourceId: "site_with_target",
      targetHostId: enrolled.host.id,
    });
    expect(withTarget.operation.targetHostId).toBe(enrolled.host.id);
    expect(withTarget.outbox?.targetHostId).toBe(enrolled.host.id);
  });

  it("handles control_plane_leases contention, renewal, expiry takeover, self-reacquisition, and release with monotonic fencing tokens", async () => {
    const t0 = new Date("2026-12-17T12:00:00.000Z");

    // 1. First holder acquires -> fencingToken = 1
    const a1 = await acquireOrRenewControlPlaneLease(client.db, {
      leaseKey: "reconciler:leader",
      holderId: "api-1",
      ttlMs: 10_000,
      now: t0,
    });
    expect(a1.acquired).toBe(true);
    expect(a1.lease.holderId).toBe("api-1");
    expect(a1.lease.fencingToken).toBe(1);
    expect(a1.lease.expiresAt.toISOString()).toBe("2026-12-17T12:00:10.000Z");

    // 2. Same holder renews before expiry -> fencingToken stays 1, acquiredAt unchanged
    const t1 = new Date(t0.getTime() + 4_000);
    const a1Renew = await acquireOrRenewControlPlaneLease(client.db, {
      leaseKey: "reconciler:leader",
      holderId: "api-1",
      ttlMs: 10_000,
      now: t1,
    });
    expect(a1Renew.acquired).toBe(true);
    expect(a1Renew.lease.fencingToken).toBe(1);
    expect(a1Renew.lease.acquiredAt.getTime()).toBe(t0.getTime());
    expect(a1Renew.lease.expiresAt.getTime()).toBe(t1.getTime() + 10_000);

    // 3. Contender tries while active -> loses, fencingToken still 1
    const b1 = await acquireOrRenewControlPlaneLease(client.db, {
      leaseKey: "reconciler:leader",
      holderId: "api-2",
      ttlMs: 10_000,
      now: new Date(t1.getTime() + 5_000),
    });
    expect(b1.acquired).toBe(false);
    expect(b1.lease.holderId).toBe("api-1");
    expect(b1.lease.fencingToken).toBe(1);

    // 4. Lease expires -> contender takes over -> fencingToken increments to 2
    const tExpired = new Date(t1.getTime() + 10_000);
    const b2 = await acquireOrRenewControlPlaneLease(client.db, {
      leaseKey: "reconciler:leader",
      holderId: "api-2",
      ttlMs: 10_000,
      now: tExpired,
    });
    expect(b2.acquired).toBe(true);
    expect(b2.lease.holderId).toBe("api-2");
    expect(b2.lease.fencingToken).toBe(2);

    // 5. Same holder (api-2) returns AFTER its own lease expired -> fencingToken increments to 3
    const tExpired2 = new Date(tExpired.getTime() + 15_000);
    const b3 = await acquireOrRenewControlPlaneLease(client.db, {
      leaseKey: "reconciler:leader",
      holderId: "api-2",
      ttlMs: 10_000,
      now: tExpired2,
    });
    expect(b3.acquired).toBe(true);
    expect(b3.lease.holderId).toBe("api-2");
    expect(b3.lease.fencingToken).toBe(3);

    // 6. Release by non-holder returns false; release by holder succeeds and allows immediate takeover at fencingToken 4
    expect(await releaseControlPlaneLease(client.db, "reconciler:leader", "api-1")).toBe(false);
    expect(await releaseControlPlaneLease(client.db, "reconciler:leader", "api-2")).toBe(true);
    expect(await releaseControlPlaneLease(client.db, "reconciler:leader", "api-2")).toBe(false);

    const a2 = await acquireOrRenewControlPlaneLease(client.db, {
      leaseKey: "reconciler:leader",
      holderId: "api-1",
      ttlMs: 10_000,
      now: new Date(tExpired2.getTime() + 1_000),
    });
    expect(a2.acquired).toBe(true);
    expect(a2.lease.holderId).toBe("api-1");
    expect(a2.lease.fencingToken).toBe(4);
  });

  it("enforces distributed auth_rate_limits windowing, lockouts, resets, and safe pruning", async () => {
    const t0 = new Date("2026-12-17T12:00:00.000Z");
    const bucket = "login:unknown:attacker@example.com";

    // Hits 1..3 are allowed (shared across stateless API replicas hitting same DB)
    for (let i = 1; i <= 3; i += 1) {
      const res = await recordAuthRateLimitHit(client.db, {
        bucketKey: bucket,
        windowMs: 60_000,
        maxHits: 3,
        lockMs: 300_000,
        now: new Date(t0.getTime() + i * 100),
      });
      expect(res).toEqual({ allowed: true, hitCount: i, lockedUntil: null });
      expect(await isAuthRateLimited(client.db, bucket, new Date(t0.getTime() + i * 100))).toBe(false);
    }

    // 4th hit exceeds maxHits -> locked until now + lockMs
    const t4 = new Date(t0.getTime() + 1_000);
    const blocked = await recordAuthRateLimitHit(client.db, {
      bucketKey: bucket,
      windowMs: 60_000,
      maxHits: 3,
      lockMs: 300_000,
      now: t4,
    });
    expect(blocked.allowed).toBe(false);
    expect(blocked.hitCount).toBe(4);
    expect(blocked.lockedUntil?.getTime()).toBe(t4.getTime() + 300_000);
    expect(await isAuthRateLimited(client.db, bucket, new Date(t4.getTime() + 1_000))).toBe(true);

    // Hit during active lockout stays denied and keeps original lockedUntil
    const duringLock = await recordAuthRateLimitHit(client.db, {
      bucketKey: bucket,
      windowMs: 60_000,
      maxHits: 3,
      lockMs: 300_000,
      now: new Date(t4.getTime() + 60_000),
    });
    expect(duringLock.allowed).toBe(false);
    expect(duringLock.lockedUntil?.getTime()).toBe(t4.getTime() + 300_000);

    // Prune while locked must NOT remove active lockout even if updated_at is older than olderThanMs
    const prunedLocked = await pruneExpiredAuthRateLimits(
      client.db,
      1_000,
      new Date(t4.getTime() + 120_000),
    );
    expect(prunedLocked).toBe(0);
    expect(await isAuthRateLimited(client.db, bucket, new Date(t4.getTime() + 120_000))).toBe(true);

    // After lockout expires, bucket unlocks and resets cleanly on next hit
    const afterLock = new Date(t4.getTime() + 300_000);
    expect(await isAuthRateLimited(client.db, bucket, afterLock)).toBe(false);
    const resetHit = await recordAuthRateLimitHit(client.db, {
      bucketKey: bucket,
      windowMs: 60_000,
      maxHits: 3,
      lockMs: 300_000,
      now: afterLock,
    });
    expect(resetHit).toEqual({ allowed: true, hitCount: 1, lockedUntil: null });

    // Window-only bucket (no lockMs) resets after windowMs and can be pruned once stale
    const winBucket = "reset:ip:198.51.100.5";
    expect(
      (await recordAuthRateLimitHit(client.db, { bucketKey: winBucket, windowMs: 10_000, maxHits: 1, now: t0 }))
        .allowed,
    ).toBe(true);
    expect(
      (await recordAuthRateLimitHit(client.db, { bucketKey: winBucket, windowMs: 10_000, maxHits: 1, now: new Date(t0.getTime() + 1_000) }))
        .allowed,
    ).toBe(false);
    expect(
      (await recordAuthRateLimitHit(client.db, { bucketKey: winBucket, windowMs: 10_000, maxHits: 1, now: new Date(t0.getTime() + 10_000) }))
        .allowed,
    ).toBe(true);

    const prunedStale = await pruneExpiredAuthRateLimits(
      client.db,
      5_000,
      new Date(afterLock.getTime() + 60_000),
    );
    expect(prunedStale).toBeGreaterThanOrEqual(2);
  });
});
