import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  ManagedServiceDtoSchema,
  TenantBackupKeyMetadataDtoSchema,
  WorkloadManagedServiceBindingDtoSchema,
  WorkloadReplicaDtoSchema,
  findForbiddenPublicDtoKeys,
} from "@hosting-panel/contracts";
import {
  appStacks,
  appTemplateVersions,
  appTemplates,
  backupTargets,
  bindManagedServiceToWorkload,
  clusters,
  configureWorkloadHaSettings,
  createDatabaseClient,
  createManagedService,
  createNodePool,
  createPoolAllocation,
  decryptManagedServiceCredentials,
  decryptSecretAesGcm,
  deleteManagedService,
  ensureTenantBackupKey,
  eq,
  faultDomains,
  fenceHostReplicasAndBumpEpoch,
  findManagedServiceById,
  generateSecretsMasterKeyHex,
  getLatestTenantBackupKey,
  getLatestTenantBackupKeyMetadata,
  hostAllocations,
  hosts,
  listActiveReplicasOnHost,
  listManagedServices,
  listNodeObserverReportsForTarget,
  listWorkloadManagedServiceBindings,
  listWorkloadReplicas,
  managedServiceSecretAad,
  managedServices,
  organizations,
  platformInstallations,
  replaceWorkloadReplicas,
  resolveMigrationsDirectory,
  rotateManagedServiceCredentials,
  rotateTenantBackupKey,
  setBackupTargetFaultDomain,
  tenantBackupKeyAad,
  tenantBackupKeys,
  unbindManagedServiceFromWorkload,
  updateManagedServiceStatus,
  upsertNodeObserverReport,
  toManagedServiceDto,
  toTenantBackupKeyMetadataDto,
  toWorkloadManagedServiceBindingDto,
  toWorkloadReplicaDto,
  type DatabaseClient,
} from "../src/index.js";

function getErrorCode(err: unknown): string | undefined {
  return (err as { code?: string } | null)?.code;
}

describe("@hosting-panel/database — Migration 0049 Additive & Idempotency", () => {
  it("applies 0049 cleanly on top of 0048-era rows and re-runs idempotently", async () => {
    const pg = new PGlite();
    await pg.waitReady;
    try {
      const migrationsDir = resolveMigrationsDirectory();
      const files = readdirSync(migrationsDir)
        .filter((f) => f.endsWith(".sql"))
        .sort((a, b) => a.localeCompare(b));

      for (const file of files) {
        if (file === "0049_ha_workloads_managed_services_fencing.sql") break;
        await pg.exec(readFileSync(path.join(migrationsDir, file), "utf8"));
      }

      await pg.exec(`
        INSERT INTO platform_installations (id, name) VALUES ('pi_0049', 'Appliance 0049');
        INSERT INTO hosts (
          id, platform_installation_id, name, hostname, ipv4_address,
          total_cpu_milli, total_memory_bytes, total_storage_bytes
        ) VALUES (
          'hst_0049', 'pi_0049', 'Host 0049', 'host-0049.internal', '192.0.2.49',
          4000, '8589934592', '53687091200'
        );
        INSERT INTO organizations (id, platform_installation_id, name, slug)
          VALUES ('org_0049', 'pi_0049', 'Org 0049', 'org-0049');
        INSERT INTO host_allocations (id, host_id, organization_id)
          VALUES ('hal_0049', 'hst_0049', 'org_0049');
        INSERT INTO app_templates (id, slug, name, category)
          VALUES ('atpl_0049', 'tpl-0049', 'Template 0049', 'web');
        INSERT INTO app_template_versions (id, template_id, version_number, source, spec_version, compiled_schema, spec_hash)
          VALUES ('atv_0049', 'atpl_0049', 1, 'services: {}', 1, '{}'::jsonb, '${"a".repeat(64)}');
        INSERT INTO app_stacks (id, organization_id, host_allocation_id, template_id, template_version_id, name, status)
          VALUES ('stk_legacy_0049', 'org_0049', 'hal_0049', 'atpl_0049', 'atv_0049', 'Legacy App', 'running');
      `);

      const migration0049 = readFileSync(
        path.join(migrationsDir, "0049_ha_workloads_managed_services_fencing.sql"),
        "utf8",
      );
      await pg.exec(migration0049);
      // Re-run idempotently
      await pg.exec(migration0049);

      const stackRow = await pg.query<{
        ha_tier: string;
        desired_replicas: number;
        fencing_epoch: string | number;
        node_pool_id: string | null;
        pool_allocation_id: string | null;
      }>(
        "SELECT ha_tier, desired_replicas, fencing_epoch, node_pool_id, pool_allocation_id FROM app_stacks WHERE id = 'stk_legacy_0049'",
      );
      expect(stackRow.rows[0]).toEqual({
        ha_tier: "single",
        desired_replicas: 1,
        fencing_epoch: 1,
        node_pool_id: null,
        pool_allocation_id: null,
      });

      // Invalid ha_tier / desired_replicas must be rejected by CHECK constraints
      await expect(
        pg.exec(
          `INSERT INTO app_stacks (id, organization_id, host_allocation_id, template_id, template_version_id, name, status, ha_tier)
           VALUES ('stk_bad_tier', 'org_0049', 'hal_0049', 'atpl_0049', 'atv_0049', 'Bad Tier', 'draft', 'multi-region')`,
        ),
      ).rejects.toThrow();

      await expect(
        pg.exec(
          `INSERT INTO app_stacks (id, organization_id, host_allocation_id, template_id, template_version_id, name, status, desired_replicas)
           VALUES ('stk_bad_rep', 'org_0049', 'hal_0049', 'atpl_0049', 'atv_0049', 'Bad Rep', 'draft', 0)`,
        ),
      ).rejects.toThrow();
    } finally {
      await pg.close();
    }
  }, 60_000);
});

describe("@hosting-panel/database — HA Workloads, Managed Services, Fencing & Tenant Backup Keys", () => {
  let client: DatabaseClient;
  const masterKey = generateSecretsMasterKeyHex();
  const wrongMasterKey = generateSecretsMasterKeyHex();

  beforeAll(async () => {
    client = createDatabaseClient({ mode: "pglite" });
    await client.migrate();

    await client.db.insert(platformInstallations).values({ id: "pi_ha", name: "HA PI" });
    await client.db.insert(clusters).values({
      id: "cls_ha",
      name: "HA Cluster",
      slug: "ha-cluster",
      wireguardCidr: "10.205.0.0/16",
    });
    await client.db.insert(faultDomains).values([
      { id: "fd_ha_1", clusterId: "cls_ha", name: "Hetzner FSN1", slug: "hetzner-fsn1", providerLabel: "hetzner" },
      { id: "fd_ha_2", clusterId: "cls_ha", name: "OVH GRA", slug: "ovh-gra", providerLabel: "ovh" },
      { id: "fd_ha_3", clusterId: "cls_ha", name: "Scaleway PAR", slug: "scaleway-par", providerLabel: "scaleway" },
    ]);
    await client.db.insert(organizations).values([
      { id: "org_ha_a", platformInstallationId: "pi_ha", name: "Org HA A", slug: "org-ha-a" },
      { id: "org_ha_b", platformInstallationId: "pi_ha", name: "Org HA B", slug: "org-ha-b" },
    ]);
    await client.db.insert(hosts).values([
      {
        id: "hst_ha_1",
        platformInstallationId: "pi_ha",
        name: "Worker 1",
        hostname: "w1.ha.local",
        ipv4Address: "198.51.100.11",
        wireguardIp: "10.205.0.2",
        clusterId: "cls_ha",
        faultDomainId: "fd_ha_1",
        totalCpuMilli: 4000,
        totalMemoryBytes: "8589934592",
        totalStorageBytes: "53687091200",
      },
      {
        id: "hst_ha_2",
        platformInstallationId: "pi_ha",
        name: "Worker 2",
        hostname: "w2.ha.local",
        ipv4Address: "198.51.100.12",
        wireguardIp: "10.205.0.3",
        clusterId: "cls_ha",
        faultDomainId: "fd_ha_2",
        totalCpuMilli: 4000,
        totalMemoryBytes: "8589934592",
        totalStorageBytes: "53687091200",
      },
      {
        id: "hst_ha_3",
        platformInstallationId: "pi_ha",
        name: "Observer 3",
        hostname: "w3.ha.local",
        ipv4Address: "198.51.100.13",
        wireguardIp: "10.205.0.4",
        clusterId: "cls_ha",
        faultDomainId: "fd_ha_3",
        totalCpuMilli: 4000,
        totalMemoryBytes: "8589934592",
        totalStorageBytes: "53687091200",
      },
    ]);
    await client.db.insert(hostAllocations).values([
      { id: "hal_ha_a", hostId: "hst_ha_1", organizationId: "org_ha_a", status: "active" },
      { id: "hal_ha_b", hostId: "hst_ha_2", organizationId: "org_ha_b", status: "active" },
    ]);

    await createNodePool(client.db, {
      id: "pool_ha_a",
      clusterId: "cls_ha",
      name: "HA Dedicated A",
      slug: "ha-dedicated-a",
      isolationPolicy: "dedicated",
      dedicatedOrganizationId: "org_ha_a",
      allowCustomCompose: true,
    });

    await createPoolAllocation(client.db, {
      id: "pal_ha_a",
      organizationId: "org_ha_a",
      nodePoolId: "pool_ha_a",
      maxWorkloads: 10,
      maxReplicas: 20,
      maxCpuMilli: 8000,
      maxMemoryBytes: 16 * 1024 ** 3,
      maxStorageBytes: 100 * 1024 ** 3,
    });

    await client.db.insert(appTemplates).values({
      id: "atpl_ha",
      slug: "wp-ha",
      name: "WordPress HA",
      category: "web",
    });
    await client.db.insert(appTemplateVersions).values({
      id: "atv_ha_1",
      templateId: "atpl_ha",
      versionNumber: 1,
      source: "services: {}",
      specVersion: 1,
      compiledSchema: {},
      specHash: "b".repeat(64),
    });
    await client.db.insert(appStacks).values([
      {
        id: "stk_ha_a1",
        organizationId: "org_ha_a",
        hostAllocationId: "hal_ha_a",
        templateId: "atpl_ha",
        templateVersionId: "atv_ha_1",
        name: "wp-prod",
        status: "running",
      },
      {
        id: "stk_ha_a2",
        organizationId: "org_ha_a",
        hostAllocationId: "hal_ha_a",
        templateId: "atpl_ha",
        templateVersionId: "atv_ha_1",
        name: "api-prod",
        status: "running",
      },
      {
        id: "stk_ha_b1",
        organizationId: "org_ha_b",
        hostAllocationId: "hal_ha_b",
        templateId: "atpl_ha",
        templateVersionId: "atv_ha_1",
        name: "tenant-b-app",
        status: "running",
      },
    ]);
  });

  afterAll(async () => {
    await client.close();
  });

  it("creates, lists, updates, decrypts, and rotates Managed Services with tenant-bound AAD", async () => {
    const pgService = await createManagedService(client.db, {
      organizationId: "org_ha_a",
      clusterId: "cls_ha",
      nodePoolId: "pool_ha_a",
      kind: "postgres-ha",
      name: "pg-main",
      haTier: "active-active",
      credentials: { username: "app_user", password: "initial-secret-password", database: "app" },
      masterKey,
    });

    expect(pgService.kind).toBe("postgres-ha");
    expect(pgService.endpointPort).toBe(5432);
    expect(pgService.credentialVersion).toBe(1);
    expect(pgService.fencingEpoch).toBe(1);
    expect(findForbiddenPublicDtoKeys(pgService)).toEqual([]);
    const dto = toManagedServiceDto(pgService);
    expect(ManagedServiceDtoSchema.parse(dto)).toEqual(dto);
    expect(findForbiddenPublicDtoKeys(dto)).toEqual([]);

    // Same name in same org must fail with ALREADY_EXISTS
    await expect(
      createManagedService(client.db, {
        organizationId: "org_ha_a",
        clusterId: "cls_ha",
        kind: "postgres-ha",
        name: "pg-main",
        masterKey,
      }),
    ).rejects.toSatisfy((err: unknown) => getErrorCode(err) === "ALREADY_EXISTS");

    // Different org can use the same name
    const orgBService = await createManagedService(client.db, {
      organizationId: "org_ha_b",
      clusterId: "cls_ha",
      kind: "valkey-ha",
      name: "pg-main",
      masterKey,
    });
    expect(orgBService.endpointPort).toBe(6379);

    const orgAList = await listManagedServices(client.db, { organizationId: "org_ha_a" });
    expect(orgAList.map((s) => s.id)).toEqual([pgService.id]);
    expect(await findManagedServiceById(client.db, pgService.id, "org_ha_b")).toBeNull();

    // Decrypt credentials with proper tenant AAD
    const decrypted = await decryptManagedServiceCredentials(client.db, {
      id: pgService.id,
      organizationId: "org_ha_a",
      masterKey,
    });
    expect(decrypted.credentialVersion).toBe(1);
    expect(decrypted.fencingEpoch).toBe(1);
    expect(decrypted.credentials).toEqual({
      username: "app_user",
      password: "initial-secret-password",
      database: "app",
    });

    // Wrong masterKey and tampered tenant AAD must fail decryption
    await expect(
      decryptManagedServiceCredentials(client.db, {
        id: pgService.id,
        organizationId: "org_ha_a",
        masterKey: wrongMasterKey,
      }),
    ).rejects.toThrow();

    const [rawRow] = await client.db
      .select()
      .from(managedServices)
      .where(eq(managedServices.id, pgService.id));
    expect(() =>
      decryptSecretAesGcm({
        ...managedServiceSecretAad("org_ha_b", pgService.id),
        ciphertextBase64: rawRow!.credentialsCiphertextBase64,
        ivBase64: rawRow!.credentialsIvBase64,
        authTagBase64: rawRow!.credentialsAuthTagBase64,
        masterKey,
      }),
    ).toThrow();

    // Update status
    const degraded = await updateManagedServiceStatus(client.db, {
      id: pgService.id,
      organizationId: "org_ha_a",
      status: "degraded",
    });
    expect(degraded.status).toBe("degraded");

    // Rotate credentials increments credentialVersion and fencingEpoch atomically
    const rotated = await rotateManagedServiceCredentials(client.db, {
      id: pgService.id,
      organizationId: "org_ha_a",
      masterKey,
      newCredentials: { username: "app_user", password: "rotated-secret-password", database: "app" },
    });
    expect(rotated.credentialVersion).toBe(2);
    expect(rotated.fencingEpoch).toBe(2);
    expect(findForbiddenPublicDtoKeys(rotated)).toEqual([]);

    const decryptedAfterRotate = await decryptManagedServiceCredentials(client.db, {
      id: pgService.id,
      organizationId: "org_ha_a",
      masterKey,
    });
    expect(decryptedAfterRotate.credentialVersion).toBe(2);
    expect(decryptedAfterRotate.fencingEpoch).toBe(2);
    expect(decryptedAfterRotate.credentials).toEqual({
      username: "app_user",
      password: "rotated-secret-password",
      database: "app",
    });
  });

  it("enforces same-organization Managed Service bindings and deletion protection", async () => {
    const s3Service = await createManagedService(client.db, {
      organizationId: "org_ha_a",
      clusterId: "cls_ha",
      kind: "s3-ha",
      name: "media-s3",
      haTier: "active-active",
      masterKey,
    });

    // Cross-tenant binding (org_ha_a stack -> org_ha_a service under org_ha_b, or org_ha_b stack -> org_ha_a service) must fail
    await expect(
      bindManagedServiceToWorkload(client.db, {
        stackId: "stk_ha_b1",
        managedServiceId: s3Service.id,
        organizationId: "org_ha_b",
        envPrefix: "WP_MEDIA",
      }),
    ).rejects.toSatisfy((err: unknown) => getErrorCode(err) === "NOT_FOUND");

    await expect(
      bindManagedServiceToWorkload(client.db, {
        stackId: "stk_ha_a1",
        managedServiceId: s3Service.id,
        organizationId: "org_ha_a",
        envPrefix: "bad_prefix",
      }),
    ).rejects.toSatisfy((err: unknown) => getErrorCode(err) === "VALIDATION_ERROR");

    const binding = await bindManagedServiceToWorkload(client.db, {
      stackId: "stk_ha_a1",
      managedServiceId: s3Service.id,
      organizationId: "org_ha_a",
      envPrefix: "WP_MEDIA",
    });
    expect(binding.managedServiceName).toBe("media-s3");
    expect(binding.managedServiceKind).toBe("s3-ha");
    expect(binding.credentialVersion).toBe(1);
    const bindingDto = toWorkloadManagedServiceBindingDto(binding);
    expect(WorkloadManagedServiceBindingDtoSchema.parse(bindingDto)).toEqual(bindingDto);
    expect(findForbiddenPublicDtoKeys(bindingDto)).toEqual([]);

    // Duplicate binding fails
    await expect(
      bindManagedServiceToWorkload(client.db, {
        stackId: "stk_ha_a1",
        managedServiceId: s3Service.id,
        organizationId: "org_ha_a",
        envPrefix: "WP_MEDIA",
      }),
    ).rejects.toSatisfy((err: unknown) => getErrorCode(err) === "ALREADY_EXISTS");

    const bindings = await listWorkloadManagedServiceBindings(client.db, {
      stackId: "stk_ha_a1",
      organizationId: "org_ha_a",
    });
    expect(bindings).toHaveLength(1);
    expect(bindings[0]!.credentialVersion).toBe(1);

    // Rotating credentials updates workload_managed_service_bindings.credential_version atomically
    await rotateManagedServiceCredentials(client.db, {
      id: s3Service.id,
      organizationId: "org_ha_a",
      masterKey,
    });
    const bindingsAfterRotate = await listWorkloadManagedServiceBindings(client.db, {
      stackId: "stk_ha_a1",
      organizationId: "org_ha_a",
    });
    expect(bindingsAfterRotate).toHaveLength(1);
    expect(bindingsAfterRotate[0]!.credentialVersion).toBe(2);
    expect(
      await listWorkloadManagedServiceBindings(client.db, {
        stackId: "stk_ha_a1",
        organizationId: "org_ha_b",
      }),
    ).toEqual([]);

    // Cannot delete a managed service while bound
    await expect(
      deleteManagedService(client.db, { id: s3Service.id, organizationId: "org_ha_a" }),
    ).rejects.toSatisfy((err: unknown) => getErrorCode(err) === "RESOURCE_LOCKED");

    // Unbind then delete succeeds
    expect(
      await unbindManagedServiceFromWorkload(client.db, {
        stackId: "stk_ha_a1",
        managedServiceId: s3Service.id,
        organizationId: "org_ha_a",
      }),
    ).toBe(true);
    expect(
      await deleteManagedService(client.db, { id: s3Service.id, organizationId: "org_ha_a" }),
    ).toBe(true);
  });

  it("manages Workload HA settings, replicas, and atomic fencing epoch bumps", async () => {
    const updatedStack = await configureWorkloadHaSettings(client.db, {
      stackId: "stk_ha_a1",
      organizationId: "org_ha_a",
      haTier: "active-active",
      desiredReplicas: 2,
      nodePoolId: "pool_ha_a",
      poolAllocationId: "pal_ha_a",
    });
    expect(updatedStack.haTier).toBe("active-active");
    expect(updatedStack.desiredReplicas).toBe(2);
    expect(updatedStack.nodePoolId).toBe("pool_ha_a");
    expect(updatedStack.poolAllocationId).toBe("pal_ha_a");

    const replicasA1 = await replaceWorkloadReplicas(client.db, {
      stackId: "stk_ha_a1",
      organizationId: "org_ha_a",
      replicas: [
        {
          hostId: "hst_ha_1",
          replicaIndex: 0,
          role: "primary",
          status: "running",
          wireguardIp: "10.205.0.2",
          publishedPort: 8081,
        },
        {
          hostId: "hst_ha_2",
          replicaIndex: 1,
          role: "active",
          status: "running",
          wireguardIp: "10.205.0.3",
          publishedPort: 8082,
        },
      ],
    });
    expect(replicasA1).toHaveLength(2);
    expect(replicasA1[0]!.hostname).toBe("w1.ha.local");
    expect(replicasA1[0]!.faultDomainId).toBe("fd_ha_1");
    expect(replicasA1[1]!.faultDomainId).toBe("fd_ha_2");
    expect(WorkloadReplicaDtoSchema.parse(toWorkloadReplicaDto(replicasA1[0]!))).toBeDefined();

    // Place another workload replica on hst_ha_1 as well
    await replaceWorkloadReplicas(client.db, {
      stackId: "stk_ha_a2",
      organizationId: "org_ha_a",
      replicas: [
        {
          hostId: "hst_ha_1",
          replicaIndex: 0,
          role: "primary",
          status: "degraded",
          wireguardIp: "10.205.0.2",
          publishedPort: 8090,
        },
      ],
    });

    const activeOnHost1 = await listActiveReplicasOnHost(client.db, "hst_ha_1");
    expect(activeOnHost1.map((r) => r.stackId)).toEqual(["stk_ha_a1", "stk_ha_a2"]);

    // Fence host 1: must bump app_stacks.fencing_epoch on both affected stacks and mark host 1 replicas fenced
    const fenced = await fenceHostReplicasAndBumpEpoch(client.db, "hst_ha_1");
    expect(fenced.fencedReplicaCount).toBe(2);
    expect(fenced.affectedStackIds).toEqual(["stk_ha_a1", "stk_ha_a2"]);
    expect(fenced.updatedStacks).toEqual([
      { stackId: "stk_ha_a1", fencingEpoch: 2 },
      { stackId: "stk_ha_a2", fencingEpoch: 2 },
    ]);
    expect(fenced.fencedReplicas.every((r) => r.status === "fenced")).toBe(true);

    // Host 2's replica on stk_ha_a1 remains running while stack epoch bumped to 2
    const afterReplicasA1 = await listWorkloadReplicas(client.db, {
      stackId: "stk_ha_a1",
      organizationId: "org_ha_a",
    });
    expect(afterReplicasA1.find((r) => r.hostId === "hst_ha_1")?.status).toBe("fenced");
    expect(afterReplicasA1.find((r) => r.hostId === "hst_ha_2")?.status).toBe("running");

    const [stackA1After] = await client.db
      .select({ fencingEpoch: appStacks.fencingEpoch })
      .from(appStacks)
      .where(eq(appStacks.id, "stk_ha_a1"));
    expect(Number(stackA1After!.fencingEpoch)).toBe(2);

    // Active replicas on host 1 should now be empty; repeat fencing is an idempotent no-op
    expect(await listActiveReplicasOnHost(client.db, "hst_ha_1")).toEqual([]);
    const secondFence = await fenceHostReplicasAndBumpEpoch(client.db, "hst_ha_1");
    expect(secondFence.fencedReplicaCount).toBe(0);
    expect(secondFence.updatedStacks).toEqual([]);
  });

  it("preserves first_observed_at across continuous unreachable reports and resets on status transitions", async () => {
    const t0 = new Date("2026-12-17T10:00:00.000Z");
    const t1 = new Date("2026-12-17T10:00:25.000Z");
    const t2 = new Date("2026-12-17T10:00:40.000Z");
    const t3 = new Date("2026-12-17T10:01:00.000Z");
    const t4 = new Date("2026-12-17T10:01:15.000Z");

    // 1. Initial unreachable report
    const r0 = await upsertNodeObserverReport(client.db, {
      targetHostId: "hst_ha_1",
      observerHostId: "hst_ha_2",
      observerFaultDomainId: "fd_ha_2",
      observedStatus: "unreachable",
      observedAt: t0,
    });
    expect(r0.firstObservedAt.toISOString()).toBe(t0.toISOString());
    expect(r0.lastObservedAt.toISOString()).toBe(t0.toISOString());

    // 2. Continuous unreachable report: preserves first_observed_at = t0, advances last_observed_at = t1
    const r1 = await upsertNodeObserverReport(client.db, {
      targetHostId: "hst_ha_1",
      observerHostId: "hst_ha_2",
      observerFaultDomainId: "fd_ha_2",
      observedStatus: "unreachable",
      observedAt: t1,
    });
    expect(r1.firstObservedAt.toISOString()).toBe(t0.toISOString());
    expect(r1.lastObservedAt.toISOString()).toBe(t1.toISOString());

    // 3. Second continuous unreachable report: still preserves t0
    const r2 = await upsertNodeObserverReport(client.db, {
      targetHostId: "hst_ha_1",
      observerHostId: "hst_ha_2",
      observerFaultDomainId: "fd_ha_2",
      observedStatus: "unreachable",
      observedAt: t2,
    });
    expect(r2.firstObservedAt.toISOString()).toBe(t0.toISOString());
    expect(r2.lastObservedAt.toISOString()).toBe(t2.toISOString());

    // 4. Transition unreachable -> healthy: resets first_observed_at = t3
    const r3 = await upsertNodeObserverReport(client.db, {
      targetHostId: "hst_ha_1",
      observerHostId: "hst_ha_2",
      observerFaultDomainId: "fd_ha_2",
      observedStatus: "healthy",
      observedAt: t3,
    });
    expect(r3.firstObservedAt.toISOString()).toBe(t3.toISOString());
    expect(r3.lastObservedAt.toISOString()).toBe(t3.toISOString());

    // 5. Transition healthy -> unreachable: resets first_observed_at = t4
    const r4 = await upsertNodeObserverReport(client.db, {
      targetHostId: "hst_ha_1",
      observerHostId: "hst_ha_2",
      observerFaultDomainId: "fd_ha_2",
      observedStatus: "unreachable",
      observedAt: t4,
    });
    expect(r4.firstObservedAt.toISOString()).toBe(t4.toISOString());
    expect(r4.lastObservedAt.toISOString()).toBe(t4.toISOString());

    // Second observer in fd_ha_3
    await upsertNodeObserverReport(client.db, {
      targetHostId: "hst_ha_1",
      observerHostId: "hst_ha_3",
      observerFaultDomainId: "fd_ha_3",
      observedStatus: "unreachable",
      observedAt: t0,
    });

    const listed = await listNodeObserverReportsForTarget(client.db, "hst_ha_1");
    expect(listed.map((r) => r.observerHostId)).toEqual(["hst_ha_2", "hst_ha_3"]);
  });

  it("creates, retrieves, rotates, and AAD-isolates per-Tenant backup encryption keys", async () => {
    expect(await getLatestTenantBackupKeyMetadata(client.db, "org_ha_a")).toBeNull();
    expect(
      await getLatestTenantBackupKey(client.db, { organizationId: "org_ha_a", masterKey }),
    ).toBeNull();

    const ensured1 = await ensureTenantBackupKey(client.db, {
      organizationId: "org_ha_a",
      masterKey,
    });
    expect(ensured1.organizationId).toBe("org_ha_a");
    expect(ensured1.keyVersion).toBe(1);
    expect(findForbiddenPublicDtoKeys(ensured1)).toEqual([]);

    const metaDto = toTenantBackupKeyMetadataDto(ensured1);
    expect(TenantBackupKeyMetadataDtoSchema.parse(metaDto)).toEqual(metaDto);
    expect(findForbiddenPublicDtoKeys(metaDto)).toEqual([]);

    // Idempotent second call returns same v1 metadata without rotating
    const ensuredAgain = await ensureTenantBackupKey(client.db, {
      organizationId: "org_ha_a",
      masterKey,
    });
    expect(ensuredAgain.keyVersion).toBe(1);

    const decrypted1 = await getLatestTenantBackupKey(client.db, {
      organizationId: "org_ha_a",
      masterKey,
    });
    expect(decrypted1).not.toBeNull();
    expect(decrypted1!.keyVersion).toBe(1);
    expect(decrypted1!.backupKey).toMatch(/^[0-9a-f]{64}$/);

    // Verify AAD tenant-binding rejects cross-tenant decryption and wrong master key
    await expect(
      getLatestTenantBackupKey(client.db, {
        organizationId: "org_ha_a",
        masterKey: wrongMasterKey,
      }),
    ).rejects.toThrow();

    const [keyRow] = await client.db
      .select()
      .from(tenantBackupKeys)
      .where(eq(tenantBackupKeys.organizationId, "org_ha_a"));
    expect(() =>
      decryptSecretAesGcm({
        ...tenantBackupKeyAad("org_ha_b"),
        ciphertextBase64: keyRow!.ciphertextBase64,
        ivBase64: keyRow!.ivBase64,
        authTagBase64: keyRow!.authTagBase64,
        masterKey,
      }),
    ).toThrow();

    // Rotate key produces v2 with distinct key material
    const rotatedMeta = await rotateTenantBackupKey(client.db, {
      organizationId: "org_ha_a",
      masterKey,
    });
    expect(rotatedMeta.keyVersion).toBe(2);

    const decrypted2 = await getLatestTenantBackupKey(client.db, {
      organizationId: "org_ha_a",
      masterKey,
    });
    expect(decrypted2!.keyVersion).toBe(2);
    expect(decrypted2!.backupKey).not.toBe(decrypted1!.backupKey);
  });

  it("associates backup_targets with a fault_domain_id", async () => {
    await client.db.insert(backupTargets).values({
      id: "bkt_ha_s3",
      kind: "s3",
      name: "Offsite S3",
      enabled: true,
      legacySettings: false,
      customerSelectable: true,
      configJson: {
        endpoint: "https://s3.offsite.example",
        region: "eu-west-1",
        bucket: "ha-backups",
        prefix: "prod",
        accessKeyId: "AKIAHA123",
      },
      s3LocationKey: "https://s3.offsite.example/ha-backups/prod",
      s3SecretCiphertextBase64: "cipher",
      s3SecretIvBase64: "iv",
      s3SecretAuthTagBase64: "tag",
      s3SecretKeyVersion: "v1",
      faultDomainId: "fd_ha_1",
    });

    const updated = await setBackupTargetFaultDomain(client.db, "bkt_ha_s3", "fd_ha_2");
    expect(updated.faultDomainId).toBe("fd_ha_2");
  });
});
