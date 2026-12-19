import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  ManagedServiceDtoSchema,
  SiteManagedServiceBindingDtoSchema,
  SiteReplicaDtoSchema,
  findForbiddenPublicDtoKeys,
} from "@hosting-panel/contracts";
import {
  allocateHostUpstreamPort,
  appStacks,
  appTemplateVersions,
  appTemplates,
  backupTargets,
  bindManagedServiceToSite,
  checkHostDeletionBlockers,
  clusters,
  createDatabaseClient,
  createManagedService,
  deleteHostTransactional,
  deleteManagedService,
  eq,
  faultDomains,
  fenceHostSiteReplicasAndBumpEpoch,
  findLatestSucceededS3BackupCopyForSite,
  generateSecretsMasterKeyHex,
  hostAllocations,
  hosts,
  listClusterEdgeWorkloads,
  listSiteManagedServiceBindings,
  listSiteReplicas,
  moveSiteToOrganizationTransactional,
  organizations,
  platformInstallations,
  prepareHostForDecommissionTransactional,
  replaceSiteReplicas,
  replaceWorkloadReplicas,
  resolveMigrationsDirectory,
  rotateManagedServiceCredentials,
  siteBackupCopies,
  siteBackups,
  siteReplicas,
  sites,
  sql,
  toManagedServiceDto,
  unbindManagedServiceFromSite,
  type DatabaseClient,
} from "../src/index.js";

function getErrorCode(err: unknown): string | undefined {
  return (err as { code?: string } | null)?.code;
}

describe("@hosting-panel/database — Migration 0055 Idempotency & Constraints (FEAT-79 / M3-B)", () => {
  it("applies 0055 cleanly on top of 0054 and re-runs idempotently twice", async () => {
    const pg = new PGlite();
    await pg.waitReady;
    try {
      const migrationsDir = resolveMigrationsDirectory();
      const files = readdirSync(migrationsDir)
        .filter((entry) => entry.endsWith(".sql"))
        .sort((a, b) => a.localeCompare(b));

      for (const file of files) {
        if (file === "0055_external_managed_services_and_active_active.sql") break;
        await pg.exec(readFileSync(path.join(migrationsDir, file), "utf8"));
      }

      const migration0055 = readFileSync(
        path.join(migrationsDir, "0055_external_managed_services_and_active_active.sql"),
        "utf8",
      );
      await pg.exec(migration0055);
      await pg.exec(migration0055);

      await pg.exec(`
        INSERT INTO platform_installations (id, name) VALUES ('pi_0055', 'PI 0055');
        INSERT INTO clusters (id, name, slug) VALUES ('cls_0055', 'Cluster 0055', 'cluster-0055');
        INSERT INTO organizations (id, platform_installation_id, name, slug)
          VALUES ('org_0055', 'pi_0055', 'Org 0055', 'org-0055');
        INSERT INTO managed_services (
          id, organization_id, cluster_id, kind, name, endpoint_host, endpoint_port,
          credentials_ciphertext_base64, credentials_iv_base64, credentials_auth_tag_base64
        ) VALUES (
          'msv_0055_default', 'org_0055', 'cls_0055', 'mariadb-ha', 'legacy-db', 'db.local', 3306,
          'cipher', 'iv', 'tag'
        );
      `);

      const defaultRow = await pg.query<{ mode: string }>(
        "SELECT mode FROM managed_services WHERE id = 'msv_0055_default'",
      );
      expect(defaultRow.rows[0]?.mode).toBe("managed");

      // Invalid mode rejected by ck_managed_services_mode
      await expect(
        pg.exec("UPDATE managed_services SET mode = 'hybrid' WHERE id = 'msv_0055_default'"),
      ).rejects.toThrow();

      // Valid external mode accepted
      await expect(
        pg.exec("UPDATE managed_services SET mode = 'external' WHERE id = 'msv_0055_default'"),
      ).resolves.toBeDefined();
    } finally {
      await pg.close();
    }
  }, 60_000);
});

describe("@hosting-panel/database — External Managed Services, Site Bindings, Site Replicas, S3 Copy Lookup & Edge Ports", () => {
  let client: DatabaseClient;
  const masterKey = generateSecretsMasterKeyHex();
  const db = () => client.db;

  beforeAll(async () => {
    client = createDatabaseClient({ mode: "pglite" });
    await client.migrate();

    await db().insert(platformInstallations).values({ id: "pi_m3b", name: "M3B PI" });
    await db().insert(clusters).values({
      id: "cls_m3b",
      name: "M3B Cluster",
      slug: "m3b-cluster",
      wireguardCidr: "10.210.0.0/16",
    });
    await db().insert(faultDomains).values([
      { id: "fd_m3b_1", clusterId: "cls_m3b", name: "FD Alpha", slug: "fd-alpha", providerLabel: "hetzner" },
      { id: "fd_m3b_2", clusterId: "cls_m3b", name: "FD Beta", slug: "fd-beta", providerLabel: "ovh" },
      { id: "fd_m3b_3", clusterId: "cls_m3b", name: "FD Gamma", slug: "fd-gamma", providerLabel: "scaleway" },
    ]);
    await db().insert(organizations).values([
      { id: "org_m3b_a", platformInstallationId: "pi_m3b", name: "Org M3B A", slug: "org-m3b-a" },
      { id: "org_m3b_b", platformInstallationId: "pi_m3b", name: "Org M3B B", slug: "org-m3b-b" },
    ]);
    await db().insert(hosts).values([
      {
        id: "hst_m3b_1",
        platformInstallationId: "pi_m3b",
        clusterId: "cls_m3b",
        faultDomainId: "fd_m3b_1",
        name: "node-1",
        hostname: "node-1.m3b.local",
        ipv4Address: "198.51.100.21",
        wireguardIp: "10.210.0.2",
        totalCpuMilli: 4000,
        totalMemoryBytes: "8589934592",
        totalStorageBytes: "53687091200",
      },
      {
        id: "hst_m3b_2",
        platformInstallationId: "pi_m3b",
        clusterId: "cls_m3b",
        faultDomainId: "fd_m3b_2",
        name: "node-2",
        hostname: "node-2.m3b.local",
        ipv4Address: "198.51.100.22",
        wireguardIp: "10.210.0.3",
        totalCpuMilli: 4000,
        totalMemoryBytes: "8589934592",
        totalStorageBytes: "53687091200",
      },
      {
        id: "hst_m3b_3",
        platformInstallationId: "pi_m3b",
        clusterId: "cls_m3b",
        faultDomainId: "fd_m3b_3",
        name: "node-3",
        hostname: "node-3.m3b.local",
        ipv4Address: "198.51.100.23",
        wireguardIp: "10.210.0.4",
        totalCpuMilli: 4000,
        totalMemoryBytes: "8589934592",
        totalStorageBytes: "53687091200",
      },
    ]);
    await db().insert(hostAllocations).values([
      { id: "hal_m3b_a1", hostId: "hst_m3b_1", organizationId: "org_m3b_a", status: "active" },
      { id: "hal_m3b_b1", hostId: "hst_m3b_2", organizationId: "org_m3b_b", status: "active" },
    ]);
    await db().insert(sites).values([
      {
        id: "site_m3b_aa",
        organizationId: "org_m3b_a",
        hostAllocationId: "hal_m3b_a1",
        name: "Active Active Site",
        slug: "active-active-site",
        haTier: "active-active",
        status: "ready",
      },
      {
        id: "site_m3b_aa2",
        organizationId: "org_m3b_a",
        hostAllocationId: "hal_m3b_a1",
        name: "Second AA Site",
        slug: "second-aa-site",
        haTier: "active-active",
        status: "ready",
      },
      {
        id: "site_m3b_single",
        organizationId: "org_m3b_a",
        hostAllocationId: "hal_m3b_a1",
        name: "Single Site",
        slug: "single-site",
        haTier: "single",
        status: "ready",
      },
      {
        id: "site_m3b_b",
        organizationId: "org_m3b_b",
        hostAllocationId: "hal_m3b_b1",
        name: "Tenant B Site",
        slug: "tenant-b-site",
        haTier: "single",
        status: "ready",
      },
    ]);

    await db().insert(appTemplates).values({
      id: "atpl_m3b",
      slug: "tpl-m3b",
      name: "M3B App",
      category: "web",
    });
    await db().insert(appTemplateVersions).values({
      id: "atv_m3b_1",
      templateId: "atpl_m3b",
      versionNumber: 1,
      source: "services: {}",
      specVersion: 1,
      compiledSchema: {},
      specHash: "d".repeat(64),
    });
    await db().insert(appStacks).values([
      {
        id: "stk_m3b_aa",
        organizationId: "org_m3b_a",
        hostAllocationId: "hal_m3b_a1",
        templateId: "atpl_m3b",
        templateVersionId: "atv_m3b_1",
        name: "aa-app",
        haTier: "active-active",
        desiredReplicas: 2,
        status: "running",
      },
      {
        id: "stk_m3b_single",
        organizationId: "org_m3b_a",
        hostAllocationId: "hal_m3b_a1",
        templateId: "atpl_m3b",
        templateVersionId: "atv_m3b_1",
        name: "single-app",
        haTier: "single",
        desiredReplicas: 1,
        status: "running",
      },
    ]);
  });

  afterAll(async () => {
    await client.close();
  });

  it("supports managed_services.mode defaults, external mode validation, and safe externalConfig DTO projection", async () => {
    const managedDefault = await createManagedService(db(), {
      organizationId: "org_m3b_a",
      clusterId: "cls_m3b",
      kind: "valkey-ha",
      name: "cache-default",
      masterKey,
    });
    expect(managedDefault.mode).toBe("managed");
    const defaultDto = toManagedServiceDto(managedDefault);
    expect(ManagedServiceDtoSchema.parse(defaultDto)).toEqual(defaultDto);
    expect(defaultDto.mode).toBe("managed");
    expect(defaultDto.externalConfig).toBeNull();
    expect("metadata" in defaultDto).toBe(false);

    const externalSvc = await createManagedService(db(), {
      organizationId: "org_m3b_a",
      clusterId: "cls_m3b",
      kind: "mariadb-ha",
      mode: "external",
      name: "ext-mariadb",
      endpointHost: "db.external.example",
      endpointPort: 3306,
      metadata: {
        externalConfig: {
          databaseName: "wp_prod",
          tlsRequired: true,
        },
        secretToken: "must-never-leak",
      },
      masterKey,
    });
    expect(externalSvc.mode).toBe("external");
    const externalDto = toManagedServiceDto(externalSvc);
    expect(ManagedServiceDtoSchema.parse(externalDto)).toEqual(externalDto);
    expect(externalDto.externalConfig).toEqual({
      databaseName: "wp_prod",
      tlsRequired: true,
    });
    expect(JSON.stringify(externalDto)).not.toContain("must-never-leak");
    expect(JSON.stringify(externalDto)).not.toContain("secretToken");
    expect(findForbiddenPublicDtoKeys(externalDto)).toEqual([]);

    // Tampered externalConfig containing unexpected secret field must be dropped to null by strict schema
    const pollutedDto = toManagedServiceDto({
      ...externalSvc,
      metadata: {
        externalConfig: {
          databaseName: "wp_prod",
          password: "leaked-password",
        },
      },
    });
    expect(pollutedDto.externalConfig).toBeNull();
    expect(JSON.stringify(pollutedDto)).not.toContain("leaked-password");

    await expect(
      createManagedService(db(), {
        organizationId: "org_m3b_a",
        clusterId: "cls_m3b",
        kind: "valkey-ha",
        mode: "invalid" as "managed",
        name: "bad-mode",
        masterKey,
      }),
    ).rejects.toSatisfy((err: unknown) => getErrorCode(err) === "VALIDATION_ERROR");
  });

  it("manages site_managed_service_bindings lifecycle, cross-org checks, and credential version sync on rotation", async () => {
    const extS3 = await createManagedService(db(), {
      organizationId: "org_m3b_a",
      clusterId: "cls_m3b",
      kind: "s3-ha",
      mode: "external",
      name: "ext-s3-media",
      endpointHost: "s3.external.example",
      endpointPort: 443,
      metadata: {
        externalConfig: {
          bucket: "media-bucket",
          region: "eu-central-1",
        },
      },
      masterKey,
    });

    // Cross-org rejected
    await expect(
      bindManagedServiceToSite(db(), {
        siteId: "site_m3b_b",
        managedServiceId: extS3.id,
        organizationId: "org_m3b_b",
        envPrefix: "WP_S3",
      }),
    ).rejects.toSatisfy((err: unknown) => getErrorCode(err) === "NOT_FOUND");

    // Invalid env prefix rejected
    await expect(
      bindManagedServiceToSite(db(), {
        siteId: "site_m3b_aa",
        managedServiceId: extS3.id,
        organizationId: "org_m3b_a",
        envPrefix: "lowercase_bad",
      }),
    ).rejects.toSatisfy((err: unknown) => getErrorCode(err) === "VALIDATION_ERROR");

    // Longer valid site env prefix accepted (> 25 chars, <= 48 chars)
    const longPrefix = "WORDPRESS_EXTERNAL_MEDIA_STORAGE";
    const binding = await bindManagedServiceToSite(db(), {
      siteId: "site_m3b_aa",
      managedServiceId: extS3.id,
      organizationId: "org_m3b_a",
      envPrefix: longPrefix,
    });
    expect(SiteManagedServiceBindingDtoSchema.parse(binding)).toEqual(binding);
    expect(binding.managedServiceName).toBe("ext-s3-media");
    expect(binding.managedServiceKind).toBe("s3-ha");
    expect(binding.managedServiceMode).toBe("external");
    expect(binding.credentialVersion).toBe(1);
    expect(binding.envPrefix).toBe(longPrefix);

    // Duplicate rejected
    await expect(
      bindManagedServiceToSite(db(), {
        siteId: "site_m3b_aa",
        managedServiceId: extS3.id,
        organizationId: "org_m3b_a",
        envPrefix: "OTHER_PREFIX",
      }),
    ).rejects.toSatisfy((err: unknown) => getErrorCode(err) === "ALREADY_EXISTS");

    const listedBefore = await listSiteManagedServiceBindings(db(), "site_m3b_aa");
    expect(listedBefore).toEqual([binding]);

    // Rotating credentials updates site_managed_service_bindings.credential_version
    await rotateManagedServiceCredentials(db(), {
      id: extS3.id,
      organizationId: "org_m3b_a",
      masterKey,
    });
    const listedAfterRotate = await listSiteManagedServiceBindings(db(), "site_m3b_aa");
    expect(listedAfterRotate).toHaveLength(1);
    expect(listedAfterRotate[0]?.credentialVersion).toBe(2);

    // Cannot delete managed service while bound to a site
    await expect(
      deleteManagedService(db(), { id: extS3.id, organizationId: "org_m3b_a" }),
    ).rejects.toSatisfy((err: unknown) => getErrorCode(err) === "RESOURCE_LOCKED");

    // Unbind succeeds, second unbind returns false, then delete succeeds
    expect(
      await unbindManagedServiceFromSite(db(), {
        siteId: "site_m3b_aa",
        managedServiceId: extS3.id,
        organizationId: "org_m3b_a",
      }),
    ).toBe(true);
    expect(
      await unbindManagedServiceFromSite(db(), {
        siteId: "site_m3b_aa",
        managedServiceId: extS3.id,
        organizationId: "org_m3b_a",
      }),
    ).toBe(false);
    expect(await listSiteManagedServiceBindings(db(), "site_m3b_aa")).toEqual([]);
    expect(await deleteManagedService(db(), { id: extS3.id, organizationId: "org_m3b_a" })).toBe(true);
  });

  it("replaces, lists, validates, and fences site_replicas atomically", async () => {
    // Reject duplicate hostId
    await expect(
      replaceSiteReplicas(db(), {
        siteId: "site_m3b_aa",
        organizationId: "org_m3b_a",
        replicas: [
          {
            hostId: "hst_m3b_1",
            replicaIndex: 0,
            role: "primary",
            status: "running",
            fencingEpoch: 1,
            wireguardIp: "10.210.0.2",
            publishedPort: 18001,
          },
          {
            hostId: "hst_m3b_1",
            replicaIndex: 1,
            role: "active",
            status: "running",
            fencingEpoch: 1,
            wireguardIp: "10.210.0.2",
            publishedPort: 18002,
          },
        ],
      }),
    ).rejects.toSatisfy((err: unknown) => getErrorCode(err) === "VALIDATION_ERROR");

    const replicas = await replaceSiteReplicas(db(), {
      siteId: "site_m3b_aa",
      organizationId: "org_m3b_a",
      replicas: [
        {
          hostId: "hst_m3b_2",
          replicaIndex: 1,
          role: "active",
          status: "running",
          fencingEpoch: 1,
          wireguardIp: "10.210.0.3",
          publishedPort: 18012,
        },
        {
          hostId: "hst_m3b_1",
          replicaIndex: 0,
          role: "primary",
          status: "running",
          fencingEpoch: 1,
          wireguardIp: "10.210.0.2",
          publishedPort: 18011,
        },
        {
          hostId: "hst_m3b_3",
          replicaIndex: 2,
          role: "standby",
          status: "stopped",
          fencingEpoch: 1,
          wireguardIp: "10.210.0.4",
          publishedPort: 18013,
        },
      ],
    });

    // Ordered by replicaIndex ASC and joined with host + fault domain info
    expect(replicas.map((r) => r.replicaIndex)).toEqual([0, 1, 2]);
    expect(replicas[0]).toMatchObject({
      hostId: "hst_m3b_1",
      hostname: "node-1.m3b.local",
      faultDomainId: "fd_m3b_1",
      faultDomainName: "FD Alpha",
    });
    expect(replicas[1]).toMatchObject({
      hostId: "hst_m3b_2",
      hostname: "node-2.m3b.local",
      faultDomainId: "fd_m3b_2",
      faultDomainName: "FD Beta",
    });
    for (const replica of replicas) {
      expect(SiteReplicaDtoSchema.parse(replica)).toEqual(replica);
    }

    // Add a degraded replica on hst_m3b_1 for site_m3b_aa2
    await replaceSiteReplicas(db(), {
      siteId: "site_m3b_aa2",
      organizationId: "org_m3b_a",
      replicas: [
        {
          hostId: "hst_m3b_1",
          replicaIndex: 0,
          role: "primary",
          status: "degraded",
          fencingEpoch: 1,
          wireguardIp: "10.210.0.2",
          publishedPort: 18021,
        },
      ],
    });

    // Fence hst_m3b_1
    const fenced = await fenceHostSiteReplicasAndBumpEpoch(db(), { hostId: "hst_m3b_1" });
    expect(fenced).toEqual({
      fencedSiteIds: ["site_m3b_aa", "site_m3b_aa2"],
      fencedReplicaCount: 2,
    });

    const afterAA = await listSiteReplicas(db(), "site_m3b_aa");
    // Fenced replica keeps its stale pre-failover fencingEpoch (1), while the site epoch bumps to 2.
    expect(afterAA.find((r) => r.hostId === "hst_m3b_1")).toMatchObject({
      status: "fenced",
      fencingEpoch: 1,
    });
    expect(afterAA.find((r) => r.hostId === "hst_m3b_2")).toMatchObject({
      status: "running",
      fencingEpoch: 1,
    });
    expect(afterAA.find((r) => r.hostId === "hst_m3b_3")).toMatchObject({
      status: "stopped",
      fencingEpoch: 1,
    });

    const [siteRow] = await db()
      .select({ fencingEpoch: sites.fencingEpoch })
      .from(sites)
      .where(eq(sites.id, "site_m3b_aa"));
    expect(Number(siteRow!.fencingEpoch)).toBe(2);

    // Repeat fencing is an idempotent no-op
    expect(await fenceHostSiteReplicasAndBumpEpoch(db(), { hostId: "hst_m3b_1" })).toEqual({
      fencedSiteIds: [],
      fencedReplicaCount: 0,
    });

    // Unique (site_id, host_id) DB constraint check
    await expect(
      db().insert(siteReplicas).values({
        id: "srep_dup_host",
        siteId: "site_m3b_aa",
        organizationId: "org_m3b_a",
        hostId: "hst_m3b_1",
        replicaIndex: 9,
      }),
    ).rejects.toThrow();
  });

  it("findLatestSucceededS3BackupCopyForSite picks newest valid S3 copy and ignores local/disabled/archived/failed copies", async () => {
    const s3Values = (id: string, name: string, bucket: string) => ({
      id,
      kind: "s3" as const,
      name,
      configJson: { endpoint: "https://s3.m3b.example", region: "eu-west-1", bucket, prefix: "p", accessKeyId: "AK" },
      s3LocationKey: sql`hp_s3_location_key('https://s3.m3b.example', ${bucket}, 'p')`,
      s3SecretCiphertextBase64: "c",
      s3SecretIvBase64: "i",
      s3SecretAuthTagBase64: "t",
      s3SecretKeyVersion: "v1",
    });

    await db().insert(backupTargets).values([
      { id: "bkt_m3b_local", kind: "local", name: "Local", enabled: true, configJson: {} },
      s3Values("bkt_m3b_s3_ok", "S3 Active", "m3b-ok"),
      { ...s3Values("bkt_m3b_s3_disabled", "S3 Disabled", "m3b-dis"), enabled: false },
      {
        ...s3Values("bkt_m3b_s3_archived", "S3 Archived", "m3b-arc"),
        enabled: false,
        customerSelectable: false,
        archivedAt: new Date("2026-10-01T00:00:00Z"),
      },
    ]);

    expect(await findLatestSucceededS3BackupCopyForSite(db(), "site_m3b_aa")).toBeNull();

    const t1 = new Date("2026-12-01T01:00:00.000Z");
    const t2 = new Date("2026-12-01T02:00:00.000Z");
    const t3 = new Date("2026-12-01T03:00:00.000Z");
    const t4 = new Date("2026-12-01T04:00:00.000Z");
    const t5 = new Date("2026-12-01T05:00:00.000Z");

    await db().insert(siteBackups).values([
      { id: "sbk_m3b_1", siteId: "site_m3b_aa", kind: "nightly", status: "succeeded", startedAt: t1, finishedAt: t1 },
      { id: "sbk_m3b_2", siteId: "site_m3b_aa", kind: "warm_sync", status: "succeeded", startedAt: t2, finishedAt: t2 },
      { id: "sbk_m3b_3", siteId: "site_m3b_aa", kind: "manual", status: "succeeded", startedAt: t3, finishedAt: t3 },
      { id: "sbk_m3b_4", siteId: "site_m3b_aa", kind: "manual", status: "failed", startedAt: t4, finishedAt: t4 },
      { id: "sbk_m3b_5", siteId: "site_m3b_aa", kind: "manual", status: "succeeded", startedAt: t5, finishedAt: t5 },
    ]);

    await db().insert(siteBackupCopies).values([
      // Older valid S3 copy
      {
        id: "sbc_m3b_1",
        backupId: "sbk_m3b_1",
        targetId: "bkt_m3b_s3_ok",
        status: "succeeded",
        snapshotId: "snap-old",
        backupKeyVersion: 1,
        backupKeyOrganizationId: "org_m3b_a",
        finishedAt: t1,
      },
      // Newest valid S3 copy
      {
        id: "sbc_m3b_2",
        backupId: "sbk_m3b_2",
        targetId: "bkt_m3b_s3_ok",
        status: "succeeded",
        snapshotId: "snap-winner",
        backupKeyVersion: 2,
        backupKeyOrganizationId: "org_m3b_a",
        finishedAt: t2,
      },
      // Newer local copy (ignored)
      {
        id: "sbc_m3b_3_local",
        backupId: "sbk_m3b_3",
        targetId: "bkt_m3b_local",
        status: "succeeded",
        snapshotId: "snap-local",
        finishedAt: t3,
      },
      // Newer disabled S3 copy (ignored)
      {
        id: "sbc_m3b_3_disabled",
        backupId: "sbk_m3b_3",
        targetId: "bkt_m3b_s3_disabled",
        priority: 2,
        status: "succeeded",
        snapshotId: "snap-disabled",
        finishedAt: t3,
      },
      // Newer failed S3 copy (ignored)
      {
        id: "sbc_m3b_4_failed",
        backupId: "sbk_m3b_4",
        targetId: "bkt_m3b_s3_ok",
        status: "failed",
        snapshotId: "snap-failed",
        finishedAt: t4,
      },
      // Newer archived S3 copy (ignored)
      {
        id: "sbc_m3b_5_archived",
        backupId: "sbk_m3b_5",
        targetId: "bkt_m3b_s3_archived",
        status: "succeeded",
        snapshotId: "snap-archived",
        finishedAt: t5,
      },
      // Newer running S3 copy without snapshotId (ignored)
      {
        id: "sbc_m3b_5_nosnap",
        backupId: "sbk_m3b_5",
        targetId: "bkt_m3b_s3_ok",
        priority: 2,
        status: "running",
        snapshotId: null,
        finishedAt: t5,
      },
    ]);

    const latest = await findLatestSucceededS3BackupCopyForSite(db(), "site_m3b_aa");
    expect(latest).toEqual({
      backupId: "sbk_m3b_2",
      copyId: "sbc_m3b_2",
      backupKind: "warm_sync",
      snapshotId: "snap-winner",
      backupTargetId: "bkt_m3b_s3_ok",
      backupKeyVersion: 2,
      backupKeyOrganizationId: "org_m3b_a",
      finishedAt: t2,
    });
  });

  it("listClusterEdgeWorkloads aggregates multi-host ports for running site/app_stack replicas while keeping single-host workloads scoped", async () => {
    // Active-active site: primary hst_m3b_1, running replica hst_m3b_2, stopped replica hst_m3b_3
    await replaceSiteReplicas(db(), {
      siteId: "site_m3b_aa",
      organizationId: "org_m3b_a",
      replicas: [
        {
          hostId: "hst_m3b_1",
          replicaIndex: 0,
          role: "primary",
          status: "running",
          fencingEpoch: 2,
          wireguardIp: "10.210.0.2",
          publishedPort: 18011,
        },
        {
          hostId: "hst_m3b_2",
          replicaIndex: 1,
          role: "active",
          status: "running",
          fencingEpoch: 2,
          wireguardIp: "10.210.0.3",
          publishedPort: 18012,
        },
        {
          hostId: "hst_m3b_3",
          replicaIndex: 2,
          role: "standby",
          status: "stopped",
          fencingEpoch: 2,
          wireguardIp: "10.210.0.4",
          publishedPort: 18013,
        },
      ],
    });

    const aaSitePort1 = await allocateHostUpstreamPort(db(), {
      hostId: "hst_m3b_1",
      workloadKind: "site",
      workloadId: "site_m3b_aa",
    });
    const aaSitePort2 = await allocateHostUpstreamPort(db(), {
      hostId: "hst_m3b_2",
      workloadKind: "site",
      workloadId: "site_m3b_aa",
    });
    // Stopped replica host port must NOT be included
    await allocateHostUpstreamPort(db(), {
      hostId: "hst_m3b_3",
      workloadKind: "site",
      workloadId: "site_m3b_aa",
    });

    // Single site: primary hst_m3b_1, stale port on hst_m3b_2 must NOT be included
    const singleSitePort1 = await allocateHostUpstreamPort(db(), {
      hostId: "hst_m3b_1",
      workloadKind: "site",
      workloadId: "site_m3b_single",
    });
    await allocateHostUpstreamPort(db(), {
      hostId: "hst_m3b_2",
      workloadKind: "site",
      workloadId: "site_m3b_single",
    });

    // Multi-replica app stack: running on hst_m3b_1 and hst_m3b_2, fenced on hst_m3b_3
    await replaceWorkloadReplicas(db(), {
      stackId: "stk_m3b_aa",
      organizationId: "org_m3b_a",
      replicas: [
        { hostId: "hst_m3b_1", replicaIndex: 0, role: "primary", status: "running" },
        { hostId: "hst_m3b_2", replicaIndex: 1, role: "active", status: "running" },
        { hostId: "hst_m3b_3", replicaIndex: 2, role: "active", status: "fenced" },
      ],
    });
    const aaStackPort1 = await allocateHostUpstreamPort(db(), {
      hostId: "hst_m3b_1",
      workloadKind: "app_stack",
      workloadId: "stk_m3b_aa",
      componentKey: "web",
      internalPort: 3000,
    });
    const aaStackPort2 = await allocateHostUpstreamPort(db(), {
      hostId: "hst_m3b_2",
      workloadKind: "app_stack",
      workloadId: "stk_m3b_aa",
      componentKey: "web",
      internalPort: 3000,
    });
    await allocateHostUpstreamPort(db(), {
      hostId: "hst_m3b_3",
      workloadKind: "app_stack",
      workloadId: "stk_m3b_aa",
      componentKey: "web",
      internalPort: 3000,
    });

    const singleStackPort1 = await allocateHostUpstreamPort(db(), {
      hostId: "hst_m3b_1",
      workloadKind: "app_stack",
      workloadId: "stk_m3b_single",
      componentKey: "web",
      internalPort: 3000,
    });
    await allocateHostUpstreamPort(db(), {
      hostId: "hst_m3b_2",
      workloadKind: "app_stack",
      workloadId: "stk_m3b_single",
      componentKey: "web",
      internalPort: 3000,
    });

    const result = await listClusterEdgeWorkloads(db(), "cls_m3b");
    const aaSite = result.sites.find((s) => s.siteId === "site_m3b_aa")!;
    const singleSite = result.sites.find((s) => s.siteId === "site_m3b_single")!;
    expect(aaSite.haTier).toBe("active-active");
    expect(aaSite.upstreamPorts).toEqual([aaSitePort1, aaSitePort2]);
    expect(singleSite.haTier).toBe("single");
    expect(singleSite.upstreamPorts).toEqual([singleSitePort1]);

    const aaStack = result.appStacks.find((s) => s.stackId === "stk_m3b_aa")!;
    const singleStack = result.appStacks.find((s) => s.stackId === "stk_m3b_single")!;
    expect(aaStack.upstreamPorts).toEqual([aaStackPort1, aaStackPort2]);
    expect(singleStack.upstreamPorts).toEqual([singleStackPort1]);
  });

  it("blocks moveSiteToOrganizationTransactional for active-active sites or sites with managed service bindings", async () => {
    const getErrorDetails = (err: unknown): Array<{ field?: string; reason?: string }> | undefined =>
      (err as { details?: Array<{ field?: string; reason?: string }> } | null)?.details;

    await expect(
      moveSiteToOrganizationTransactional(db(), {
        siteId: "site_m3b_aa",
        fromOrganizationId: "org_m3b_a",
        toOrganizationId: "org_m3b_b",
        toHostAllocationId: "hal_m3b_b1",
        masterKey,
      }),
    ).rejects.toSatisfy(
      (err: unknown) =>
        getErrorCode(err) === "RESOURCE_LOCKED" &&
        getErrorDetails(err)?.[0]?.reason === "active_active_site_cannot_reassign",
    );

    const extValkey = await createManagedService(db(), {
      organizationId: "org_m3b_a",
      clusterId: "cls_m3b",
      kind: "valkey-ha",
      mode: "external",
      name: "ext-valkey-move-guard",
      endpointHost: "valkey.external.example",
      endpointPort: 6379,
      masterKey,
    });
    await bindManagedServiceToSite(db(), {
      siteId: "site_m3b_single",
      managedServiceId: extValkey.id,
      organizationId: "org_m3b_a",
      envPrefix: "WP_VALKEY",
    });

    try {
      await expect(
        moveSiteToOrganizationTransactional(db(), {
          siteId: "site_m3b_single",
          fromOrganizationId: "org_m3b_a",
          toOrganizationId: "org_m3b_b",
          toHostAllocationId: "hal_m3b_b1",
          masterKey,
        }),
      ).rejects.toSatisfy(
        (err: unknown) =>
          getErrorCode(err) === "RESOURCE_LOCKED" &&
          getErrorDetails(err)?.[0]?.reason === "site_has_managed_service_bindings",
      );
    } finally {
      await unbindManagedServiceFromSite(db(), {
        siteId: "site_m3b_single",
        managedServiceId: extValkey.id,
        organizationId: "org_m3b_a",
      });
      await deleteManagedService(db(), { id: extValkey.id, organizationId: "org_m3b_a" });
    }
  });

  it("reports siteReplicaCount in checkHostDeletionBlockers and blocks host deletion/decommission", async () => {
    const workerHostId = "hst_m3b_worker_rep";
    await db().insert(hosts).values({
      id: workerHostId,
      platformInstallationId: "pi_m3b",
      clusterId: "cls_m3b",
      faultDomainId: "fd_m3b_3",
      name: "worker-replica-only",
      hostname: "worker-replica-only.m3b.local",
      ipv4Address: "198.51.100.24",
      transportMode: "remote-outbound",
      nodeRoles: ["worker"],
      wireguardIp: "10.210.0.5",
      totalCpuMilli: 4000,
      totalMemoryBytes: "8589934592",
      totalStorageBytes: "53687091200",
    });
    await db().insert(siteReplicas).values({
      id: "srep_m3b_blocker",
      siteId: "site_m3b_aa2",
      organizationId: "org_m3b_a",
      hostId: workerHostId,
      replicaIndex: 1,
      role: "active",
      status: "running",
      fencingEpoch: 1,
      wireguardIp: "10.210.0.5",
      publishedPort: 18022,
    });

    try {
      const blockers = await checkHostDeletionBlockers(db(), workerHostId);
      expect(blockers).toEqual({
        hostId: workerHostId,
        isControlPlane: false,
        siteCount: 0,
        appStackCount: 0,
        activeAllocationCount: 0,
        workloadReplicaCount: 0,
        siteReplicaCount: 1,
        hasBlockers: true,
      });

      const isSiteReplicaLock = (err: unknown) => {
        const e = err as { code?: string; message?: string; details?: Array<{ reason?: string }> } | null;
        return (
          e?.code === "RESOURCE_LOCKED" &&
          e.details?.[0]?.reason === "host_has_active_workloads" &&
          (e.message ?? "").includes("1 HA site replica(s)")
        );
      };

      await expect(prepareHostForDecommissionTransactional(db(), workerHostId)).rejects.toSatisfy(
        isSiteReplicaLock,
      );
      await expect(deleteHostTransactional(db(), workerHostId)).rejects.toSatisfy(
        isSiteReplicaLock,
      );
    } finally {
      await db().delete(siteReplicas).where(eq(siteReplicas.id, "srep_m3b_blocker"));
      await db().delete(hosts).where(eq(hosts.id, workerHostId));
    }
  });
});
