import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  acmeAccountSecretAad,
  createDatabaseClient,
  decryptAcmeAccountKey,
  deleteAcmeChallenge,
  deleteDnsFailoverRecord,
  encryptSecretAesGcm,
  eq,
  findAcmeAccountByDirectory,
  findDnsFailoverRecordById,
  generateSecretsMasterKeyHex,
  getAcmeChallenge,
  hosts,
  listDnsFailoverRecords,
  listEdgeNodes,
  listEdgeTlsPublishStates,
  organizations,
  platformInstallations,
  pruneExpiredAcmeChallenges,
  putAcmeChallenge,
  resolveMigrationsDirectory,
  sql,
  tlsCertificates,
  updateDnsFailoverSyncResult,
  upsertAcmeAccount,
  upsertDnsFailoverRecord,
  upsertEdgeTlsPublishState,
  type DatabaseClient,
} from "../src/index.js";

function getErrorCode(err: unknown): string | undefined {
  return (err as { code?: string } | null)?.code;
}

describe("@hosting-panel/database — Migration 0048 Backfill & Idempotency", () => {
  it("backfills edge_tls_publish_state only for hosts with edge role using tls_publish_state generations and re-runs idempotently", async () => {
    const pg = new PGlite();
    await pg.waitReady;
    try {
      const migrationsDir = resolveMigrationsDirectory();
      const files = readdirSync(migrationsDir)
        .filter((f) => f.endsWith(".sql"))
        .sort((a, b) => a.localeCompare(b));

      for (const file of files) {
        if (file === "0048_edge_tls_and_dns_failover.sql") break;
        await pg.exec(readFileSync(path.join(migrationsDir, file), "utf8"));
      }

      await pg.exec(`
        UPDATE tls_publish_state SET desired_generation = 7, confirmed_generation = 6 WHERE id = 'default';
        INSERT INTO platform_installations (id, name) VALUES ('pi_0048', 'Appliance 0048');
        INSERT INTO hosts (
          id, platform_installation_id, name, hostname, ipv4_address,
          total_cpu_milli, total_memory_bytes, total_storage_bytes, node_roles
        ) VALUES
        (
          'hst_edge_0048', 'pi_0048', 'Edge Host', 'edge-0048.internal', '192.0.2.30',
          4000, '8589934592', '53687091200', '["edge"]'::jsonb
        ),
        (
          'hst_combo_0048', 'pi_0048', 'Combo Host', 'combo-0048.internal', '192.0.2.31',
          4000, '8589934592', '53687091200', '["control-plane","edge","worker"]'::jsonb
        ),
        (
          'hst_worker_0048', 'pi_0048', 'Worker Host', 'worker-0048.internal', '192.0.2.32',
          4000, '8589934592', '53687091200', '["worker","data"]'::jsonb
        );
      `);

      const migration0048 = readFileSync(
        path.join(migrationsDir, "0048_edge_tls_and_dns_failover.sql"),
        "utf8",
      );
      await pg.exec(migration0048);

      const states = await pg.query<{
        host_id: string;
        desired_generation: number;
        confirmed_generation: number;
      }>("SELECT host_id, desired_generation, confirmed_generation FROM edge_tls_publish_state ORDER BY host_id");

      expect(states.rows).toEqual([
        { host_id: "hst_combo_0048", desired_generation: 7, confirmed_generation: 6 },
        { host_id: "hst_edge_0048", desired_generation: 7, confirmed_generation: 6 },
      ]);

      // Modify state, then re-run migration 0048: ON CONFLICT DO NOTHING must preserve updated row
      await pg.exec(
        "UPDATE edge_tls_publish_state SET desired_generation = 10, confirmed_generation = 10 WHERE host_id = 'hst_edge_0048'",
      );
      await pg.exec(migration0048);

      const afterRerun = await pg.query<{
        host_id: string;
        desired_generation: number;
        confirmed_generation: number;
      }>("SELECT host_id, desired_generation, confirmed_generation FROM edge_tls_publish_state WHERE host_id = 'hst_edge_0048'");
      expect(afterRerun.rows[0]).toEqual({
        host_id: "hst_edge_0048",
        desired_generation: 10,
        confirmed_generation: 10,
      });

      // Verify tls_certificates defaults and CHECK constraints for rollback compatibility
      await pg.exec(`
        INSERT INTO organizations (id, platform_installation_id, name, slug) VALUES ('org_0048', 'pi_0048', 'Org 0048', 'org-0048');
        INSERT INTO tls_certificates (id, organization_id, name) VALUES ('cti_rb_0048', 'org_0048', 'Manual Default');
      `);
      const certRow = await pg.query<{ source: string; auto_renew: boolean }>(
        "SELECT source, auto_renew FROM tls_certificates WHERE id = 'cti_rb_0048'",
      );
      expect(certRow.rows[0]).toEqual({ source: "manual", auto_renew: false });

      await expect(
        pg.exec("INSERT INTO tls_certificates (id, organization_id, name, source) VALUES ('cti_bad_src', 'org_0048', 'Bad', 'selfsigned')"),
      ).rejects.toThrow();
    } finally {
      await pg.close();
    }
  }, 60_000);
});

describe("@hosting-panel/database — Edge TLS Fleet, ACME Broker & DNS Failover Repository", () => {
  let client: DatabaseClient;
  const masterKey = generateSecretsMasterKeyHex();

  beforeAll(async () => {
    client = createDatabaseClient({ mode: "pglite" });
    await client.migrate();

    await client.db.insert(platformInstallations).values({ id: "pi_edgetls", name: "Edge TLS PI" });
    await client.db.insert(organizations).values([
      { id: "org_edge_a", platformInstallationId: "pi_edgetls", name: "Org A", slug: "org-edge-a" },
      { id: "org_edge_b", platformInstallationId: "pi_edgetls", name: "Org B", slug: "org-edge-b" },
    ]);

    await client.db.insert(hosts).values([
      {
        id: "hst_edge_enrolled_1",
        platformInstallationId: "pi_edgetls",
        name: "Edge 1",
        hostname: "edge1.cluster.local",
        ipv4Address: "198.51.100.1",
        totalCpuMilli: 4000,
        totalMemoryBytes: "8589934592",
        totalStorageBytes: "53687091200",
        clusterId: "cluster_default",
        faultDomainId: "fd_default",
        nodeRoles: ["edge"],
        enrollmentStatus: "enrolled",
      },
      {
        id: "hst_edge_revoked",
        platformInstallationId: "pi_edgetls",
        name: "Edge Revoked",
        hostname: "edge-revoked.cluster.local",
        ipv4Address: "198.51.100.2",
        totalCpuMilli: 4000,
        totalMemoryBytes: "8589934592",
        totalStorageBytes: "53687091200",
        clusterId: "cluster_default",
        faultDomainId: "fd_default",
        nodeRoles: ["edge"],
        enrollmentStatus: "revoked",
      },
      {
        id: "hst_worker_only",
        platformInstallationId: "pi_edgetls",
        name: "Worker Only",
        hostname: "worker1.cluster.local",
        ipv4Address: "198.51.100.3",
        totalCpuMilli: 4000,
        totalMemoryBytes: "8589934592",
        totalStorageBytes: "53687091200",
        clusterId: "cluster_default",
        faultDomainId: "fd_default",
        nodeRoles: ["worker"],
        enrollmentStatus: "enrolled",
      },
    ]);
  });

  afterAll(async () => {
    await client.close();
  });

  it("lists enrolled edge nodes and manages edge_tls_publish_state", async () => {
    const edges = await listEdgeNodes(client.db, "cluster_default");
    expect(edges.map((e) => e.id)).toEqual(["hst_edge_enrolled_1"]);
    expect(edges[0]?.networkExposure).toBe("public-direct");
    expect(edges[0]?.privateIpv4).toBeNull();
    expect(edges[0]?.publicIpv4).toBeNull();

    const allEdges = await listEdgeNodes(client.db);
    expect(allEdges.map((e) => e.id)).toEqual(["hst_edge_enrolled_1"]);

    const initialStates = await listEdgeTlsPublishStates(client.db, "cluster_default");
    expect(initialStates).toEqual([]);

    const upserted1 = await upsertEdgeTlsPublishState(client.db, {
      hostId: "hst_edge_enrolled_1",
      desiredGeneration: 3,
      confirmedGeneration: 2,
      lastError: "tunnel timeout",
    });
    expect(upserted1.hostId).toBe("hst_edge_enrolled_1");
    expect(upserted1.desiredGeneration).toBe(3);
    expect(upserted1.confirmedGeneration).toBe(2);
    expect(upserted1.lastError).toBe("tunnel timeout");

    const listed1 = await listEdgeTlsPublishStates(client.db, "cluster_default");
    expect(listed1).toHaveLength(1);
    expect(listed1[0]).toMatchObject({
      hostId: "hst_edge_enrolled_1",
      hostname: "edge1.cluster.local",
      clusterId: "cluster_default",
      faultDomainId: "fd_default",
      desiredGeneration: 3,
      confirmedGeneration: 2,
      lastError: "tunnel timeout",
    });

    const converged = await upsertEdgeTlsPublishState(client.db, {
      hostId: "hst_edge_enrolled_1",
      desiredGeneration: 3,
      confirmedGeneration: 3,
    });
    expect(converged.confirmedGeneration).toBe(3);
    expect(converged.lastError).toBeNull();

    await expect(
      upsertEdgeTlsPublishState(client.db, {
        hostId: "hst_missing",
        desiredGeneration: 1,
        confirmedGeneration: 0,
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });

    await expect(
      upsertEdgeTlsPublishState(client.db, {
        hostId: "hst_edge_enrolled_1",
        desiredGeneration: -1,
        confirmedGeneration: 0,
      }),
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
  });

  it("manages acme_challenges with TTL lookup and pruning", async () => {
    const baseNow = new Date("2026-12-17T12:00:00.000Z");
    const liveExp = new Date("2026-12-17T12:10:00.000Z");
    const expiredExp = new Date("2026-12-17T11:59:00.000Z");

    await putAcmeChallenge(client.db, {
      token: "tok_live_1",
      domain: "app.example.com",
      keyAuthorization: "tok_live_1.thumbprint",
      expiresAt: liveExp,
    });
    await putAcmeChallenge(client.db, {
      token: "tok_expired_1",
      domain: "old.example.com",
      keyAuthorization: "tok_expired_1.thumbprint",
      expiresAt: expiredExp,
    });

    const live = await getAcmeChallenge(client.db, "tok_live_1", baseNow);
    expect(live).toMatchObject({
      token: "tok_live_1",
      domain: "app.example.com",
      keyAuthorization: "tok_live_1.thumbprint",
    });

    // Expired challenge is not returned by getAcmeChallenge
    expect(await getAcmeChallenge(client.db, "tok_expired_1", baseNow)).toBeNull();
    // Exact boundary (expiresAt === now) is also expired
    expect(await getAcmeChallenge(client.db, "tok_live_1", liveExp)).toBeNull();

    // Update existing token
    await putAcmeChallenge(client.db, {
      token: "tok_live_1",
      domain: "app2.example.com",
      keyAuthorization: "tok_live_1.thumbprint2",
      expiresAt: new Date("2026-12-17T12:20:00.000Z"),
    });
    expect((await getAcmeChallenge(client.db, "tok_live_1", baseNow))?.domain).toBe("app2.example.com");

    // Prune expired rows only
    const pruned = await pruneExpiredAcmeChallenges(client.db, baseNow);
    expect(pruned).toBe(1);
    expect(await getAcmeChallenge(client.db, "tok_live_1", baseNow)).not.toBeNull();

    // Delete live challenge
    expect(await deleteAcmeChallenge(client.db, "tok_live_1")).toBe(true);
    expect(await deleteAcmeChallenge(client.db, "tok_live_1")).toBe(false);
    expect(await getAcmeChallenge(client.db, "tok_live_1", baseNow)).toBeNull();
  });

  it("stores and retrieves encrypted acme_accounts per directory_url", async () => {
    const dirUrl = "https://acme-v02.api.letsencrypt.org/directory";
    const keyPem = "-----BEGIN PRIVATE KEY-----\nMC4CAQAwBQYDK2VwBCIEINotARealKey\n-----END PRIVATE KEY-----\n";

    expect(await findAcmeAccountByDirectory(client.db, dirUrl)).toBeNull();

    const created = await upsertAcmeAccount(client.db, {
      directoryUrl: dirUrl,
      accountUrl: "https://acme-v02.api.letsencrypt.org/acme/acct/100",
      contactEmail: "tls@example.com",
      privateKeyPem: keyPem,
      masterKey,
    });
    expect(created.directoryUrl).toBe(dirUrl);
    expect(created.accountUrl).toBe("https://acme-v02.api.letsencrypt.org/acme/acct/100");
    expect(created.contactEmail).toBe("tls@example.com");
    expect(created.keyVersion).toBe(1);
    expect(created.keyCiphertextBase64).not.toContain("PRIVATE KEY");
    expect(decryptAcmeAccountKey(created, masterKey)).toBe(keyPem);

    // Upsert updates existing directoryUrl row via pre-encrypted envelope
    const updatedKeyPem = "-----BEGIN PRIVATE KEY-----\nMC4CAQAwBQYDK2VwBCIEIRotatedKey\n-----END PRIVATE KEY-----\n";
    const env = encryptSecretAesGcm({
      ...acmeAccountSecretAad(dirUrl),
      plaintext: updatedKeyPem,
      masterKey,
    });
    const updated = await upsertAcmeAccount(client.db, {
      directoryUrl: dirUrl,
      accountUrl: "https://acme-v02.api.letsencrypt.org/acme/acct/101",
      contactEmail: null,
      keyCiphertextBase64: env.ciphertextBase64,
      keyIvBase64: env.ivBase64,
      keyAuthTagBase64: env.authTagBase64,
      keyVersion: 2,
    });
    expect(updated.id).toBe(created.id);
    expect(updated.accountUrl).toBe("https://acme-v02.api.letsencrypt.org/acme/acct/101");
    expect(updated.contactEmail).toBeNull();
    expect(updated.keyVersion).toBe(2);

    const found = await findAcmeAccountByDirectory(client.db, dirUrl);
    expect(found).not.toBeNull();
    expect(decryptAcmeAccountKey(found!, masterKey)).toBe(updatedKeyPem);
  });

  it("manages dns_failover_records CRUD, sync results, and (cluster_id, hostname) unique constraint", async () => {
    const created = await upsertDnsFailoverRecord(client.db, {
      clusterId: "cluster_default",
      organizationId: "org_edge_a",
      hostname: "App.Example.COM",
      mode: "managed-multi-a",
      ttlSeconds: 30,
      targetEdgeHostIds: ["hst_edge_enrolled_1"],
    });
    expect(created.hostname).toBe("app.example.com");
    expect(created.mode).toBe("managed-multi-a");
    expect(created.ttlSeconds).toBe(30);
    expect(created.targetEdgeHostIds).toEqual(["hst_edge_enrolled_1"]);
    expect(created.healthStatus).toBe("unknown");
    expect(created.activeIps).toEqual([]);
    expect(created.providerRecordIds).toEqual({});

    // Upsert by same org & (clusterId, hostname) updates in place
    const updated = await upsertDnsFailoverRecord(client.db, {
      clusterId: "cluster_default",
      organizationId: "org_edge_a",
      hostname: "app.example.com",
      mode: "static-single-a",
      ttlSeconds: 60,
      targetEdgeHostIds: ["hst_edge_enrolled_1"],
    });
    expect(updated.id).toBe(created.id);
    expect(updated.mode).toBe("static-single-a");
    expect(updated.ttlSeconds).toBe(60);

    // Different organization cannot hijack the same (clusterId, hostname)
    let conflictErr: unknown;
    try {
      await upsertDnsFailoverRecord(client.db, {
        clusterId: "cluster_default",
        organizationId: "org_edge_b",
        hostname: "app.example.com",
        mode: "managed-multi-a",
      });
    } catch (err) {
      conflictErr = err;
    }
    expect(getErrorCode(conflictErr)).toBe("DOMAIN_CONFLICT");

    // Raw SQL enforces UNIQUE (cluster_id, hostname)
    await expect(
      client.db.execute(sql`
        INSERT INTO dns_failover_records (id, cluster_id, organization_id, hostname)
        VALUES ('dfr_dup_sql', 'cluster_default', 'org_edge_b', 'app.example.com')
      `),
    ).rejects.toThrow();

    // Sync result update
    const syncedAt = new Date("2026-12-17T12:30:00.000Z");
    const synced = await updateDnsFailoverSyncResult(client.db, {
      id: created.id,
      activeIps: ["198.51.100.1"],
      providerRecordIds: { "198.51.100.1": "cf_rec_1" },
      healthStatus: "healthy",
      lastSyncedAt: syncedAt,
      lastError: null,
    });
    expect(synced.activeIps).toEqual(["198.51.100.1"]);
    expect(synced.providerRecordIds).toEqual({ "198.51.100.1": "cf_rec_1" });
    expect(synced.healthStatus).toBe("healthy");
    expect(synced.lastSyncedAt?.toISOString()).toBe(syncedAt.toISOString());
    expect(synced.lastError).toBeNull();

    // Find and list filters
    const byId = await findDnsFailoverRecordById(client.db, created.id);
    expect(byId?.id).toBe(created.id);
    expect(await listDnsFailoverRecords(client.db, { organizationId: "org_edge_a" })).toHaveLength(1);
    expect(await listDnsFailoverRecords(client.db, { organizationId: "org_edge_b" })).toHaveLength(0);
    expect(await listDnsFailoverRecords(client.db, { clusterId: "cluster_default" })).toHaveLength(1);

    // Missing sync target fails with NOT_FOUND
    await expect(
      updateDnsFailoverSyncResult(client.db, {
        id: "dfr_missing",
        activeIps: [],
        providerRecordIds: {},
        healthStatus: "unknown",
        lastSyncedAt: null,
        lastError: null,
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });

    // Delete
    expect(await deleteDnsFailoverRecord(client.db, created.id)).toBe(true);
    expect(await deleteDnsFailoverRecord(client.db, created.id)).toBe(false);
    expect(await findDnsFailoverRecordById(client.db, created.id)).toBeNull();

    // Verify tls_certificates Drizzle column mapping works for acme/autoRenew
    await client.db.insert(tlsCertificates).values({
      id: "cti_acme_test",
      organizationId: "org_edge_a",
      name: "ACME Cert",
      source: "acme",
      autoRenew: true,
    });
    const [certRow] = await client.db
      .select()
      .from(tlsCertificates)
      .where(eq(tlsCertificates.id, "cti_acme_test"));
    expect(certRow?.source).toBe("acme");
    expect(certRow?.autoRenew).toBe(true);
  });
});
