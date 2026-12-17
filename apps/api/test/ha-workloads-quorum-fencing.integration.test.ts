import {
  ManagedServiceDtoSchema,
  NodeFailoverDecisionDtoSchema,
  TenantBackupKeyMetadataDtoSchema,
  WorkloadManagedServiceBindingDtoSchema,
  WorkloadReplicaDtoSchema,
  findForbiddenPublicDtoKeys,
  findPlaintextSecretKeys,
  type SharedReadinessReport,
} from "@hosting-panel/contracts";
import {
  DEFAULT_CLUSTER_ID,
  DEFAULT_FAULT_DOMAIN_ID,
  DEMO_IDS,
  appStackVolumes,
  appStacks,
  appTemplateVersions,
  appTemplates,
  auditEvents,
  backupTargets,
  clusters,
  createDatabaseClient,
  decryptManagedServiceCredentials,
  decryptSecretAesGcm,
  eq,
  faultDomains,
  hostAllocations,
  hosts,
  membershipRoles,
  memberships,
  nodePools,
  organizations,
  poolAllocations,
  seedPhase1Dataset,
  tenantBackupKeyAad,
  tenantBackupKeys,
  users,
  workloadReplicas,
  type DatabaseClient,
} from "@hosting-panel/database";
import { InMemoryDockerSimulatorAdapter } from "@hosting-panel/docker-executor";
import { InMemoryHostSimulatorAdapter } from "@hosting-panel/host-agent";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createControlPlaneApp,
  type ControlPlaneAppHandle,
} from "../src/index.js";
import { hashPassword } from "../src/auth/password.js";
import { TenantBackupKeysService } from "../src/ha/tenant-backup-keys.service.js";

const MASTER_KEY = Buffer.alloc(32, 19);

function makeReadySharedSnapshot(): SharedReadinessReport {
  return {
    ready: true,
    checkedAt: "2026-12-17T18:00:00.000Z",
    diskQuotaBackend: "xfs-pquota",
    gates: {
      diskQuota: { passed: true, detail: "XFS pquota active" },
      cgroupV2: { passed: true, detail: "cgroup v2 unified hierarchy" },
      usernsAndHardening: { passed: true, detail: "userns-remap and nftables active" },
      isolatedNetworks: { passed: true, detail: "isolated bridge networks active" },
      catalogOnlyPolicy: { passed: true, detail: "catalog-only policy active" },
    },
  };
}

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

describe("Wave 4.3 — Managed Services HA, Per-Tenant Backup Keys, Workload HA, Tenant Compose Import & Quorum Failover", () => {
  let dbClient: DatabaseClient;
  let app: ControlPlaneAppHandle;
  let adminToken: string;
  let elenaToken: string;
  let marcoToken: string;
  let orgBToken: string;

  const orgAId = DEMO_IDS.organizations.acme;
  const orgBId = "org_ha_test_beta";
  const clusterId = "cls_ha_wave4";
  const fd1Id = "fd_wave4_1";
  const fd2Id = "fd_wave4_2";
  const fd3Id = "fd_wave4_3";
  const host1Id = "hst_wave4_1";
  const host2Id = "hst_wave4_2";
  const host3Id = "hst_wave4_3";
  const host4Id = "hst_wave4_4";
  const host5Id = "hst_wave4_5";
  const dedicatedComposePoolId = "pool_ded_compose";
  const dedicatedNoComposePoolId = "pool_ded_nocompose";
  const sharedPoolId = "pool_shared_wave4";
  const foreignDedicatedPoolId = "pool_ded_orgb";
  const foreignInactiveDedicatedPoolId = "pool_ded_orgb_draining";
  const stackActiveActiveId = "stk_wave4_aa";
  const stackWarmFailoverId = "stk_wave4_wf";
  const stackWithLocalVolId = "stk_wave4_vol";
  const stackOrgBId = "stk_wave4_orgb";
  const s3Fd1TargetId = "bkt_wave4_s3_fd1";
  const s3Fd3TargetId = "bkt_wave4_s3_fd3";
  const localTargetId = "bkt_wave4_local";

  async function devToken(userId: string): Promise<string> {
    const res = await fetch(`${app.baseUrl!}/v1/dev/auth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ userId }),
    });
    expect(res.status).toBe(200);
    return ((await res.json()) as { data: { accessToken: string } }).data.accessToken;
  }

  async function apiCall(
    method: string,
    path: string,
    token: string | null,
    body?: unknown,
  ): Promise<{ status: number; body: Json; raw: string }> {
    const res = await fetch(`${app.baseUrl!}${path}`, {
      method,
      headers: {
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const raw = await res.text();
    return {
      status: res.status,
      body: raw ? (JSON.parse(raw) as Json) : {},
      raw,
    };
  }

  beforeAll(async () => {
    dbClient = createDatabaseClient({ mode: "pglite" });
    await dbClient.migrate();
    await seedPhase1Dataset(dbClient.db, MASTER_KEY);

    await dbClient.db.insert(organizations).values({
      id: orgBId,
      platformInstallationId: DEMO_IDS.installation,
      name: "Beta Isolation Org",
      slug: "beta-isolation-org",
      status: "active",
    });

    const orgBUserId = "usr_orgb_owner";
    const orgBMemId = "mem_orgb_owner";
    await dbClient.db.insert(users).values({
      id: orgBUserId,
      email: "owner-beta-iso@example.test",
      name: "Beta Isolation Owner",
      userStatus: "active",
      passwordHash: await hashPassword("sentinel-pass-1234"),
    });
    await dbClient.db.insert(memberships).values({
      id: orgBMemId,
      organizationId: orgBId,
      userId: orgBUserId,
      status: "active",
    });
    await dbClient.db.insert(membershipRoles).values({
      id: "mr_orgb_owner",
      membershipId: orgBMemId,
      roleId: DEMO_IDS.roles.customer_owner,
      scopeType: "organization",
    });

    await dbClient.db.insert(clusters).values({
      id: clusterId,
      name: "Wave 4 HA Cluster",
      slug: "wave4-ha-cluster",
      wireguardCidr: "10.210.0.0/16",
    });

    await dbClient.db.insert(faultDomains).values([
      { id: fd1Id, clusterId, name: "Hetzner FSN1", slug: "hetzner-fsn1", providerLabel: "hetzner" },
      { id: fd2Id, clusterId, name: "OVH GRA1", slug: "ovh-gra1", providerLabel: "ovh" },
      { id: fd3Id, clusterId, name: "Scaleway PAR1", slug: "scaleway-par1", providerLabel: "scaleway" },
    ]);

    await dbClient.db.insert(nodePools).values([
      {
        id: dedicatedComposePoolId,
        clusterId,
        name: "Acme Dedicated Compose Pool",
        slug: "acme-ded-compose",
        isolationPolicy: "dedicated",
        dedicatedOrganizationId: orgAId,
        allowCustomCompose: true,
        status: "active",
      },
      {
        id: dedicatedNoComposePoolId,
        clusterId,
        name: "Acme Dedicated No-Compose Pool",
        slug: "acme-ded-nocompose",
        isolationPolicy: "dedicated",
        dedicatedOrganizationId: orgAId,
        allowCustomCompose: false,
        status: "active",
      },
      {
        id: sharedPoolId,
        clusterId,
        name: "Shared Pool Wave 4",
        slug: "shared-wave4",
        isolationPolicy: "shared",
        dedicatedOrganizationId: null,
        allowCustomCompose: false,
        status: "active",
      },
      {
        id: foreignDedicatedPoolId,
        clusterId,
        name: "Beta Dedicated Compose Pool",
        slug: "beta-ded-compose",
        isolationPolicy: "dedicated",
        dedicatedOrganizationId: orgBId,
        allowCustomCompose: true,
        status: "active",
      },
      {
        id: foreignInactiveDedicatedPoolId,
        clusterId,
        name: "Beta Draining Dedicated Pool",
        slug: "beta-ded-draining",
        isolationPolicy: "dedicated",
        dedicatedOrganizationId: orgBId,
        allowCustomCompose: false,
        status: "draining",
      },
    ]);

    const readySnapshot = makeReadySharedSnapshot();
    await dbClient.db.insert(hosts).values([
      {
        id: host1Id,
        platformInstallationId: DEMO_IDS.installation,
        name: "Worker Node 1",
        hostname: "w1.wave4.internal",
        ipv4Address: "198.51.100.101",
        status: "ready",
        hostingMode: "dedicated",
        totalCpuMilli: 8000,
        totalMemoryBytes: String(16 * 1024 ** 3),
        totalStorageBytes: String(100 * 1024 ** 3),
        clusterId,
        faultDomainId: fd1Id,
        nodePoolId: dedicatedComposePoolId,
        nodeRoles: ["worker", "data"],
        transportMode: "remote-outbound",
        wireguardIp: "10.210.0.2",
        enrollmentStatus: "enrolled",
        sharedReadinessSnapshot: readySnapshot,
      },
      {
        id: host2Id,
        platformInstallationId: DEMO_IDS.installation,
        name: "Worker Node 2",
        hostname: "w2.wave4.internal",
        ipv4Address: "198.51.100.102",
        status: "ready",
        hostingMode: "dedicated",
        totalCpuMilli: 8000,
        totalMemoryBytes: String(16 * 1024 ** 3),
        totalStorageBytes: String(100 * 1024 ** 3),
        clusterId,
        faultDomainId: fd2Id,
        nodePoolId: dedicatedComposePoolId,
        nodeRoles: ["worker", "data"],
        transportMode: "remote-outbound",
        wireguardIp: "10.210.0.3",
        enrollmentStatus: "enrolled",
        sharedReadinessSnapshot: readySnapshot,
      },
      {
        id: host3Id,
        platformInstallationId: DEMO_IDS.installation,
        name: "Observer Node 3",
        hostname: "w3.wave4.internal",
        ipv4Address: "198.51.100.103",
        status: "ready",
        hostingMode: "dedicated",
        totalCpuMilli: 8000,
        totalMemoryBytes: String(16 * 1024 ** 3),
        totalStorageBytes: String(100 * 1024 ** 3),
        clusterId,
        faultDomainId: fd3Id,
        nodePoolId: sharedPoolId,
        nodeRoles: ["edge", "worker"],
        transportMode: "remote-outbound",
        wireguardIp: "10.210.0.4",
        enrollmentStatus: "enrolled",
        sharedReadinessSnapshot: readySnapshot,
      },
      {
        id: host4Id,
        platformInstallationId: DEMO_IDS.installation,
        name: "Observer Node 4",
        hostname: "w4.wave4.internal",
        ipv4Address: "198.51.100.104",
        status: "ready",
        hostingMode: "dedicated",
        totalCpuMilli: 8000,
        totalMemoryBytes: String(16 * 1024 ** 3),
        totalStorageBytes: String(100 * 1024 ** 3),
        clusterId,
        faultDomainId: fd2Id,
        nodePoolId: sharedPoolId,
        nodeRoles: ["edge", "worker"],
        transportMode: "remote-outbound",
        wireguardIp: "10.210.0.5",
        enrollmentStatus: "enrolled",
        sharedReadinessSnapshot: readySnapshot,
      },
      {
        id: host5Id,
        platformInstallationId: DEMO_IDS.installation,
        name: "Observer Node 5",
        hostname: "w5.wave4.internal",
        ipv4Address: "198.51.100.105",
        status: "ready",
        hostingMode: "dedicated",
        totalCpuMilli: 8000,
        totalMemoryBytes: String(16 * 1024 ** 3),
        totalStorageBytes: String(100 * 1024 ** 3),
        clusterId,
        faultDomainId: fd1Id,
        nodePoolId: sharedPoolId,
        nodeRoles: ["edge", "worker"],
        transportMode: "remote-outbound",
        wireguardIp: "10.210.0.6",
        enrollmentStatus: "enrolled",
        sharedReadinessSnapshot: readySnapshot,
      },
      {
        id: "hst_wave4_other_cluster",
        platformInstallationId: DEMO_IDS.installation,
        name: "Other Cluster Ready Host",
        hostname: "w-other.wave4.internal",
        ipv4Address: "198.51.100.199",
        status: "ready",
        hostingMode: "dedicated",
        totalCpuMilli: 8000,
        totalMemoryBytes: String(16 * 1024 ** 3),
        totalStorageBytes: String(100 * 1024 ** 3),
        clusterId: DEFAULT_CLUSTER_ID,
        faultDomainId: DEFAULT_FAULT_DOMAIN_ID,
        nodePoolId: null,
        nodeRoles: ["worker"],
        transportMode: "remote-outbound",
        wireguardIp: "10.211.0.2",
        enrollmentStatus: "enrolled",
        sharedReadinessSnapshot: readySnapshot,
      },
    ]);

    await dbClient.db.insert(hostAllocations).values([
      {
        id: "hal_wave4_a",
        hostId: host1Id,
        organizationId: orgAId,
        status: "active",
      },
      {
        id: "hal_wave4_b",
        hostId: host2Id,
        organizationId: orgBId,
        status: "active",
      },
    ]);

    await dbClient.db.insert(poolAllocations).values({
      id: "pal_wave4_a",
      organizationId: orgAId,
      nodePoolId: dedicatedComposePoolId,
      status: "active",
      maxWorkloads: 10,
      maxReplicas: 16,
      maxCpuMilli: 8000,
      maxMemoryBytes: 16 * 1024 ** 3,
      maxStorageBytes: 100 * 1024 ** 3,
    });

    await dbClient.db.insert(appTemplates).values({
      id: "atpl_wave4",
      slug: "wave4-ha-app",
      name: "Wave 4 HA App",
      category: "web",
    });
    await dbClient.db.insert(appTemplateVersions).values({
      id: "atv_wave4_1",
      templateId: "atpl_wave4",
      versionNumber: 1,
      source: "services: {}",
      specVersion: 1,
      compiledSchema: {},
      specHash: "c".repeat(64),
    });

    await dbClient.db.insert(appStacks).values([
      {
        id: stackActiveActiveId,
        organizationId: orgAId,
        hostAllocationId: "hal_wave4_a",
        templateId: "atpl_wave4",
        templateVersionId: "atv_wave4_1",
        name: "wp-active-active",
        status: "running",
      },
      {
        id: stackWarmFailoverId,
        organizationId: orgAId,
        hostAllocationId: "hal_wave4_a",
        templateId: "atpl_wave4",
        templateVersionId: "atv_wave4_1",
        name: "legacy-warm-failover",
        status: "running",
      },
      {
        id: stackWithLocalVolId,
        organizationId: orgAId,
        hostAllocationId: "hal_wave4_a",
        templateId: "atpl_wave4",
        templateVersionId: "atv_wave4_1",
        name: "stateful-vol-stack",
        status: "running",
      },
      {
        id: stackOrgBId,
        organizationId: orgBId,
        hostAllocationId: "hal_wave4_b",
        templateId: "atpl_wave4",
        templateVersionId: "atv_wave4_1",
        name: "beta-app",
        status: "running",
      },
    ]);

    await dbClient.db.insert(appStackVolumes).values({
      stackId: stackWithLocalVolId,
      organizationId: orgAId,
      volumeKey: "data",
      retentionPolicy: "retain",
      status: "present",
    });

    await dbClient.db.insert(backupTargets).values([
      {
        id: s3Fd1TargetId,
        kind: "s3",
        name: "S3 Same FD1",
        enabled: true,
        legacySettings: false,
        customerSelectable: true,
        configJson: {
          endpoint: "https://s3-fd1.example.test",
          region: "eu-central-1",
          bucket: "backups-fd1",
          prefix: "prod",
          accessKeyId: "AKIAFD1",
        },
        s3LocationKey: "https://s3-fd1.example.test/backups-fd1/prod",
        s3SecretCiphertextBase64: "cipher",
        s3SecretIvBase64: "iv",
        s3SecretAuthTagBase64: "tag",
        s3SecretKeyVersion: "v1",
        faultDomainId: fd1Id,
      },
      {
        id: s3Fd3TargetId,
        kind: "s3",
        name: "S3 Offsite FD3",
        enabled: true,
        legacySettings: false,
        customerSelectable: true,
        configJson: {
          endpoint: "https://s3-fd3.example.test",
          region: "eu-west-3",
          bucket: "backups-fd3",
          prefix: "prod",
          accessKeyId: "AKIAFD3",
        },
        s3LocationKey: "https://s3-fd3.example.test/backups-fd3/prod",
        s3SecretCiphertextBase64: "cipher",
        s3SecretIvBase64: "iv",
        s3SecretAuthTagBase64: "tag",
        s3SecretKeyVersion: "v1",
        faultDomainId: fd3Id,
      },
      {
        id: localTargetId,
        kind: "local",
        name: "Local Disk Target",
        enabled: true,
        legacySettings: false,
        customerSelectable: true,
        configJson: {},
      },
    ]);

    app = await createControlPlaneApp({
      listen: true,
      host: "127.0.0.1",
      port: 0,
      databaseClient: dbClient,
      secretsMasterKey: MASTER_KEY,
      runtimeBackend: "local-simulator",
      dockerExecutor: new InMemoryDockerSimulatorAdapter(),
      hostAgent: new InMemoryHostSimulatorAdapter({ sharedReadiness: readySnapshot }),
      enableDevOidc: true,
      autoProcessOutbox: false,
      outboxPollIntervalMs: null,
      driftReconcileIntervalMs: null,
      recoverUnknownOnStart: false,
    });

    adminToken = await devToken(DEMO_IDS.users.infra);
    elenaToken = await devToken(DEMO_IDS.users.elena);
    marcoToken = await devToken(DEMO_IDS.users.marco);
    orgBToken = await devToken(orgBUserId);
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    await dbClient?.close();
  }, 30_000);

  it("Managed Services HA: creates encrypted services, binds to workloads, rotates credentials, enforces cross-tenant 404, and leaks zero secrets", async () => {
    const createPg = await apiCall("POST", `/v1/organizations/${orgAId}/managed-services`, elenaToken, {
      clusterId,
      nodePoolId: dedicatedComposePoolId,
      kind: "postgres-ha",
      name: "pg-primary",
      haTier: "active-active",
    });
    expect(createPg.status, createPg.raw).toBe(201);
    const pgDto = ManagedServiceDtoSchema.parse(createPg.body.data);
    expect(pgDto.endpointHost).toBe("pg-primary.postgres-ha.internal");
    expect(pgDto.endpointPort).toBe(5432);
    expect(pgDto.credentialVersion).toBe(1);
    expect(pgDto.fencingEpoch).toBe(1);
    expect(findForbiddenPublicDtoKeys(pgDto)).toEqual([]);
    expect(findPlaintextSecretKeys(pgDto)).toEqual([]);

    const createS3 = await apiCall("POST", `/v1/organizations/${orgAId}/managed-services`, elenaToken, {
      clusterId,
      kind: "s3-ha",
      name: "media-store",
      haTier: "active-active",
    });
    expect(createS3.status, createS3.raw).toBe(201);
    const s3Dto = ManagedServiceDtoSchema.parse(createS3.body.data);
    expect(s3Dto.endpointHost).toBe("media-store.s3-ha.internal");
    expect(s3Dto.endpointPort).toBe(9000);

    // List for orgA returns both services
    const listRes = await apiCall("GET", `/v1/organizations/${orgAId}/managed-services`, elenaToken);
    expect(listRes.status).toBe(200);
    expect((listRes.body.data as Json[]).map((s) => s.id)).toEqual([pgDto.id, s3Dto.id]);

    // Decrypt internal check verifies encrypted credentials exist and carry strong random secret
    const decryptedBefore = await decryptManagedServiceCredentials(dbClient.db, {
      id: pgDto.id,
      organizationId: orgAId,
      masterKey: MASTER_KEY,
    });
    const passwordBefore = (decryptedBefore.credentials as Record<string, string>).password;
    expect(typeof passwordBefore).toBe("string");
    expect(passwordBefore!.length).toBeGreaterThanOrEqual(32);

    // Anti-BOLA: orgB owner cannot list, rotate, or bind orgA's managed services or stacks (404!)
    const crossList = await apiCall("GET", `/v1/organizations/${orgAId}/managed-services`, orgBToken);
    expect(crossList.status).toBe(404);
    const crossRotate = await apiCall(
      "POST",
      `/v1/organizations/${orgAId}/managed-services/${pgDto.id}/rotate-credentials`,
      orgBToken,
      {},
    );
    expect(crossRotate.status).toBe(404);
    const crossBind = await apiCall(
      "POST",
      `/v1/organizations/${orgBId}/app-stacks/${stackOrgBId}/managed-services`,
      orgBToken,
      { managedServiceId: pgDto.id, envPrefix: "CROSS_DB" },
    );
    expect(crossBind.status).toBe(404);
    const crossListBindings = await apiCall(
      "GET",
      `/v1/organizations/${orgBId}/app-stacks/${stackActiveActiveId}/managed-services`,
      orgBToken,
    );
    expect(crossListBindings.status).toBe(404);

    // Anti-BOLA: creating a Managed Service against another tenant's dedicated nodePoolId returns 404 (even if clusterId mismatches)
    const crossPoolCreate = await apiCall("POST", `/v1/organizations/${orgAId}/managed-services`, elenaToken, {
      clusterId: DEFAULT_CLUSTER_ID,
      nodePoolId: foreignDedicatedPoolId,
      kind: "valkey-ha",
      name: "vk-bola-probe",
    });
    expect(crossPoolCreate.status, crossPoolCreate.raw).toBe(404);
    expect(crossPoolCreate.body.error.code).toBe("NOT_FOUND");

    // Collaborator without app permissions gets 403
    const collabCreate = await apiCall("POST", `/v1/organizations/${orgAId}/managed-services`, marcoToken, {
      clusterId,
      kind: "valkey-ha",
      name: "vk-cache",
    });
    expect(collabCreate.status).toBe(403);

    // Bind pg-primary and media-store to active-active stack, and pg-primary to warm-failover stack
    const bindPg = await apiCall(
      "POST",
      `/v1/organizations/${orgAId}/app-stacks/${stackActiveActiveId}/managed-services`,
      elenaToken,
      { managedServiceId: pgDto.id, envPrefix: "APP_DB" },
    );
    expect(bindPg.status, bindPg.raw).toBe(201);
    const bindingDto = WorkloadManagedServiceBindingDtoSchema.parse(bindPg.body.data);
    expect(bindingDto.managedServiceId).toBe(pgDto.id);
    expect(bindingDto.envPrefix).toBe("APP_DB");
    expect(findForbiddenPublicDtoKeys(bindingDto)).toEqual([]);

    const bindS3 = await apiCall(
      "POST",
      `/v1/organizations/${orgAId}/app-stacks/${stackActiveActiveId}/managed-services`,
      elenaToken,
      { managedServiceId: s3Dto.id, envPrefix: "APP_S3" },
    );
    expect(bindS3.status).toBe(201);

    const bindingsList = await apiCall(
      "GET",
      `/v1/organizations/${orgAId}/app-stacks/${stackActiveActiveId}/managed-services`,
      elenaToken,
    );
    expect(bindingsList.status).toBe(200);
    expect((bindingsList.body.data as Json[]).length).toBe(2);

    // Manual credential rotation increments credentialVersion & fencingEpoch and rotates encrypted ciphertext
    const rotateRes = await apiCall(
      "POST",
      `/v1/organizations/${orgAId}/managed-services/${s3Dto.id}/rotate-credentials`,
      elenaToken,
      {},
    );
    expect(rotateRes.status, rotateRes.raw).toBe(200);
    const rotatedDto = ManagedServiceDtoSchema.parse(rotateRes.body.data);
    expect(rotatedDto.credentialVersion).toBe(2);
    expect(rotatedDto.fencingEpoch).toBe(2);
    expect(findForbiddenPublicDtoKeys(rotatedDto)).toEqual([]);
    expect(findPlaintextSecretKeys(rotatedDto)).toEqual([]);

    // Audit trail contains zero secrets or forbidden keys
    const auditRows = await dbClient.db.select().from(auditEvents);
    for (const row of auditRows) {
      expect(findForbiddenPublicDtoKeys(row.details)).toEqual([]);
      expect(findPlaintextSecretKeys(row.details)).toEqual([]);
      expect(JSON.stringify(row.details)).not.toContain(passwordBefore!);
    }
  });

  it("Per-Tenant Backup Keys: ensures idempotently, never exposes plaintext key in DTO, and decrypts via tenant AAD", async () => {
    const res1 = await apiCall("POST", `/v1/organizations/${orgAId}/backup-key/ensure`, elenaToken, {});
    expect(res1.status, res1.raw).toBe(200);
    const meta1 = TenantBackupKeyMetadataDtoSchema.parse(res1.body.data);
    expect(meta1.organizationId).toBe(orgAId);
    expect(meta1.keyVersion).toBe(1);
    expect(findForbiddenPublicDtoKeys(meta1)).toEqual([]);
    expect(findPlaintextSecretKeys(meta1)).toEqual([]);

    // Idempotent second call returns same v1
    const res2 = await apiCall("POST", `/v1/organizations/${orgAId}/backup-key/ensure`, elenaToken, {});
    expect(res2.status).toBe(200);
    expect(TenantBackupKeyMetadataDtoSchema.parse(res2.body.data)).toEqual(meta1);

    // Cross-tenant 404
    const crossEnsure = await apiCall("POST", `/v1/organizations/${orgAId}/backup-key/ensure`, orgBToken, {});
    expect(crossEnsure.status).toBe(404);

    // Internal-only decrypt helper resolves key with tenant-bound AAD
    const keysService = app.nestApp.get(TenantBackupKeysService);
    const decrypted = await keysService.resolveDecryptedTenantBackupKey(orgAId);
    expect(decrypted.keyVersion).toBe(1);
    expect(decrypted.backupKey).toMatch(/^[0-9a-f]{64}$/);
    expect(res1.raw).not.toContain(decrypted.backupKey);

    // Wrong tenant AAD fails AES-GCM verification
    const [rawRow] = await dbClient.db
      .select()
      .from(tenantBackupKeys)
      .where(eq(tenantBackupKeys.organizationId, orgAId));
    expect(() =>
      decryptSecretAesGcm({
        ...tenantBackupKeyAad(orgBId),
        ciphertextBase64: rawRow!.ciphertextBase64,
        ivBase64: rawRow!.ivBase64,
        authTagBase64: rawRow!.authTagBase64,
        masterKey: MASTER_KEY,
      }),
    ).toThrow();
  });

  it("Workload HA Config: rejects active-active with local POSIX or same-FD/local backup target, and schedules multi-FD active-active and warm-failover", async () => {
    // 1. active-active with usesLocalPosixStorage: true -> 403 HOST_POLICY_DENIED
    const localPosixDenied = await apiCall(
      "PUT",
      `/v1/organizations/${orgAId}/app-stacks/${stackActiveActiveId}/ha`,
      elenaToken,
      {
        haTier: "active-active",
        desiredReplicas: 2,
        nodePoolId: dedicatedComposePoolId,
        usesLocalPosixStorage: true,
        backupTargetId: s3Fd3TargetId,
      },
    );
    expect(localPosixDenied.status, localPosixDenied.raw).toBe(403);
    expect(localPosixDenied.body.error.code).toBe("HOST_POLICY_DENIED");

    // 1b. active-active with a row in app_stack_volumes is rejected server-side even if usesLocalPosixStorage: false
    const serverVolumeBypassDenied = await apiCall(
      "PUT",
      `/v1/organizations/${orgAId}/app-stacks/${stackWithLocalVolId}/ha`,
      elenaToken,
      {
        haTier: "active-active",
        desiredReplicas: 2,
        nodePoolId: dedicatedComposePoolId,
        usesLocalPosixStorage: false,
        backupTargetId: s3Fd3TargetId,
      },
    );
    expect(serverVolumeBypassDenied.status, serverVolumeBypassDenied.raw).toBe(403);
    expect(serverVolumeBypassDenied.body.error.code).toBe("HOST_POLICY_DENIED");

    // 1c. Anti-BOLA: configuring HA against another tenant's dedicated nodePoolId (active or draining) returns 404 NOT_FOUND
    for (const targetPoolId of [foreignDedicatedPoolId, foreignInactiveDedicatedPoolId]) {
      const crossHaPool = await apiCall(
        "PUT",
        `/v1/organizations/${orgAId}/app-stacks/${stackActiveActiveId}/ha`,
        elenaToken,
        {
          haTier: "warm-failover",
          desiredReplicas: 1,
          nodePoolId: targetPoolId,
          usesLocalPosixStorage: false,
          backupTargetId: s3Fd3TargetId,
        },
      );
      expect(crossHaPool.status, crossHaPool.raw).toBe(404);
      expect(crossHaPool.body.error.code).toBe("NOT_FOUND");
    }

    // 2. active-active with local backup target -> 403 HOST_POLICY_DENIED
    const localBackupDenied = await apiCall(
      "PUT",
      `/v1/organizations/${orgAId}/app-stacks/${stackActiveActiveId}/ha`,
      elenaToken,
      {
        haTier: "active-active",
        desiredReplicas: 2,
        nodePoolId: dedicatedComposePoolId,
        usesLocalPosixStorage: false,
        backupTargetId: localTargetId,
      },
    );
    expect(localBackupDenied.status, localBackupDenied.raw).toBe(403);
    expect(localBackupDenied.body.error.code).toBe("HOST_POLICY_DENIED");

    // 3. active-active with S3 target in same Fault Domain as primary node (fd1Id) -> 403 HOST_POLICY_DENIED
    const sameFdDenied = await apiCall(
      "PUT",
      `/v1/organizations/${orgAId}/app-stacks/${stackActiveActiveId}/ha`,
      elenaToken,
      {
        haTier: "active-active",
        desiredReplicas: 2,
        nodePoolId: dedicatedComposePoolId,
        usesLocalPosixStorage: false,
        backupTargetId: s3Fd1TargetId,
      },
    );
    expect(sameFdDenied.status, sameFdDenied.raw).toBe(403);
    expect(sameFdDenied.body.error.code).toBe("HOST_POLICY_DENIED");

    // 4. active-active with 2 nodes in 2 Fault Domains + distinct-FD S3 target -> schedules 2 replicas across fd1 & fd2
    const aaSuccess = await apiCall(
      "PUT",
      `/v1/organizations/${orgAId}/app-stacks/${stackActiveActiveId}/ha`,
      elenaToken,
      {
        haTier: "active-active",
        desiredReplicas: 2,
        nodePoolId: dedicatedComposePoolId,
        usesLocalPosixStorage: false,
        backupTargetId: s3Fd3TargetId,
        requireDistinctFaultDomains: true,
      },
    );
    expect(aaSuccess.status, aaSuccess.raw).toBe(200);
    expect(aaSuccess.body.data.haTier).toBe("active-active");
    expect(aaSuccess.body.data.desiredReplicas).toBe(2);
    expect(aaSuccess.body.data.fencingEpoch).toBe(1);
    const aaReplicas = (aaSuccess.body.data.replicas as Json[]).map((r) =>
      WorkloadReplicaDtoSchema.parse(r),
    );
    expect(aaReplicas).toHaveLength(2);
    expect(new Set(aaReplicas.map((r) => r.faultDomainId))).toEqual(new Set([fd1Id, fd2Id]));
    expect(aaReplicas.every((r) => r.role === "active" && r.status === "running")).toBe(true);

    // 5. warm-failover with distinct-FD S3 target schedules primary replica
    const wfSuccess = await apiCall(
      "PUT",
      `/v1/organizations/${orgAId}/app-stacks/${stackWarmFailoverId}/ha`,
      elenaToken,
      {
        haTier: "warm-failover",
        desiredReplicas: 1,
        nodePoolId: dedicatedComposePoolId,
        usesLocalPosixStorage: true,
        backupTargetId: s3Fd3TargetId,
      },
    );
    expect(wfSuccess.status, wfSuccess.raw).toBe(200);
    expect(wfSuccess.body.data.haTier).toBe("warm-failover");
    expect(wfSuccess.body.data.desiredReplicas).toBe(1);
    const wfReplicas = (wfSuccess.body.data.replicas as Json[]).map((r) =>
      WorkloadReplicaDtoSchema.parse(r),
    );
    expect(wfReplicas).toHaveLength(1);
    expect(wfReplicas[0]!.role).toBe("primary");
    expect(wfReplicas[0]!.status).toBe("running");
    expect(wfReplicas[0]!.hostId).toBe(host1Id);

    // Cross-tenant anti-BOLA on replicas & HA config -> 404
    const crossReplicas = await apiCall(
      "GET",
      `/v1/organizations/${orgAId}/app-stacks/${stackWarmFailoverId}/replicas`,
      orgBToken,
    );
    expect(crossReplicas.status).toBe(404);
    const ownReplicas = await apiCall(
      "GET",
      `/v1/organizations/${orgAId}/app-stacks/${stackWarmFailoverId}/replicas`,
      elenaToken,
    );
    expect(ownReplicas.status).toBe(200);
    expect((ownReplicas.body.data as Json[]).length).toBe(1);

    // Pool allocation quota check (maxReplicas = 16 -> requesting 17 returns 409 QUOTA_EXCEEDED)
    const quotaExceededRes = await apiCall(
      "PUT",
      `/v1/organizations/${orgAId}/app-stacks/${stackActiveActiveId}/ha`,
      elenaToken,
      {
        haTier: "active-active",
        desiredReplicas: 17,
        nodePoolId: dedicatedComposePoolId,
        usesLocalPosixStorage: false,
        backupTargetId: s3Fd3TargetId,
      },
    );
    expect(quotaExceededRes.status, quotaExceededRes.raw).toBe(409);
    expect(quotaExceededRes.body.error.code).toBe("QUOTA_EXCEEDED");
  });

  it("Dedicated-Pool Tenant Compose Import: enforces shared/allowCustomCompose 403, rejects privileged/docker.sock with 400, accepts safe Compose", async () => {
    const safeCompose = [
      "services:",
      "  web:",
      "    image: nginx:1.27-alpine",
      "    ports:",
      "      - '8080:80'",
    ].join("\n");

    // 1. Shared pool -> 403 HOST_POLICY_DENIED
    const sharedRes = await apiCall(
      "POST",
      `/v1/organizations/${orgAId}/app-stacks/import-compose`,
      elenaToken,
      {
        nodePoolId: sharedPoolId,
        name: "My Nginx App",
        composeYaml: safeCompose,
      },
    );
    expect(sharedRes.status, sharedRes.raw).toBe(403);
    expect(sharedRes.body.error.code).toBe("HOST_POLICY_DENIED");

    // 2. Dedicated pool with allowCustomCompose: false -> 403 HOST_POLICY_DENIED
    const dedDisabledRes = await apiCall(
      "POST",
      `/v1/organizations/${orgAId}/app-stacks/import-compose`,
      elenaToken,
      {
        nodePoolId: dedicatedNoComposePoolId,
        name: "My Nginx App",
        composeYaml: safeCompose,
      },
    );
    expect(dedDisabledRes.status, dedDisabledRes.raw).toBe(403);
    expect(dedDisabledRes.body.error.code).toBe("HOST_POLICY_DENIED");

    // 3. Dedicated pool belonging to another tenant (active or draining/no-compose) -> 404 NOT_FOUND (Anti-BOLA)
    for (const targetPoolId of [foreignDedicatedPoolId, foreignInactiveDedicatedPoolId]) {
      const foreignPoolRes = await apiCall(
        "POST",
        `/v1/organizations/${orgAId}/app-stacks/import-compose`,
        elenaToken,
        {
          nodePoolId: targetPoolId,
          name: "My Nginx App",
          composeYaml: safeCompose,
        },
      );
      expect(foreignPoolRes.status, foreignPoolRes.raw).toBe(404);
      expect(foreignPoolRes.body.error.code).toBe("NOT_FOUND");
    }

    // 4. Dedicated pool with allowCustomCompose: true + privileged: true -> 400 VALIDATION_ERROR
    const privilegedCompose = [
      "services:",
      "  web:",
      "    image: nginx:1.27-alpine",
      "    privileged: true",
    ].join("\n");
    const privilegedRes = await apiCall(
      "POST",
      `/v1/organizations/${orgAId}/app-stacks/import-compose`,
      elenaToken,
      {
        nodePoolId: dedicatedComposePoolId,
        name: "Bad Privileged App",
        composeYaml: privilegedCompose,
      },
    );
    expect(privilegedRes.status, privilegedRes.raw).toBe(400);
    expect(privilegedRes.body.error.code).toBe("VALIDATION_ERROR");

    // 5. Dedicated pool with allowCustomCompose: true + /var/run/docker.sock -> 400 VALIDATION_ERROR
    const sockCompose = [
      "services:",
      "  web:",
      "    image: nginx:1.27-alpine",
      "    volumes:",
      "      - /var/run/docker.sock:/var/run/docker.sock",
    ].join("\n");
    const sockRes = await apiCall(
      "POST",
      `/v1/organizations/${orgAId}/app-stacks/import-compose`,
      elenaToken,
      {
        nodePoolId: dedicatedComposePoolId,
        name: "Bad Socket App",
        composeYaml: sockCompose,
      },
    );
    expect(sockRes.status, sockRes.raw).toBe(400);
    expect(sockRes.body.error.code).toBe("VALIDATION_ERROR");

    // 6. Safe Compose on dedicated pool with allowCustomCompose: true -> 200 accepted preview
    const safeRes = await apiCall(
      "POST",
      `/v1/organizations/${orgAId}/app-stacks/import-compose`,
      elenaToken,
      {
        nodePoolId: dedicatedComposePoolId,
        name: "Safe Nginx App",
        composeYaml: safeCompose,
      },
    );
    expect(safeRes.status, safeRes.raw).toBe(200);
    expect(safeRes.body.data.accepted).toBe(true);
    expect(safeRes.body.data.nodePoolId).toBe(dedicatedComposePoolId);
    expect(safeRes.body.data.name).toBe("Safe Nginx App");
    expect(safeRes.body.data.services).toHaveLength(1);
    expect(safeRes.body.data.services[0].key).toBe("web");
    expect(safeRes.body.data.services[0].image).toContain("@sha256:");
    expect(findForbiddenPublicDtoKeys(safeRes.body.data)).toEqual([]);
    expect(findPlaintextSecretKeys(safeRes.body.data)).toEqual([]);
  });

  it("Quorum Failover End-to-End: enforces >=2 distinct FDs + 35s grace window, then fences host/replicas, bumps fencingEpoch, rotates bound Managed Services, and promotes replacement replica", async () => {
    // Bind a dedicated Managed Service to the warm-failover workload on host1Id
    const msCreate = await apiCall("POST", `/v1/organizations/${orgAId}/managed-services`, elenaToken, {
      clusterId,
      nodePoolId: dedicatedComposePoolId,
      kind: "mariadb-ha",
      name: "wf-db",
      haTier: "warm-failover",
    });
    expect(msCreate.status).toBe(201);
    const msId = msCreate.body.data.id as string;

    const bindWf = await apiCall(
      "POST",
      `/v1/organizations/${orgAId}/app-stacks/${stackWarmFailoverId}/managed-services`,
      elenaToken,
      { managedServiceId: msId, envPrefix: "WF_DB" },
    );
    expect(bindWf.status).toBe(201);

    const credsBefore = await decryptManagedServiceCredentials(dbClient.db, {
      id: msId,
      organizationId: orgAId,
      masterKey: MASTER_KEY,
    });
    expect(credsBefore.credentialVersion).toBe(1);
    const wfPasswordBefore = (credsBefore.credentials as Record<string, string>).password;

    // Non-admin cannot submit observer reports or evaluate failover -> 403
    expect(
      (
        await apiCall("POST", "/v1/ha/observer-reports", elenaToken, {
          targetHostId: host1Id,
          observerHostId: host2Id,
          observerFaultDomainId: fd2Id,
          observedStatus: "unreachable",
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await apiCall("POST", `/v1/ha/nodes/${host1Id}/evaluate-failover`, elenaToken, {})
      ).status,
    ).toBe(403);

    // Self-report rejected -> 400
    const selfReport = await apiCall("POST", "/v1/ha/observer-reports", adminToken, {
      targetHostId: host1Id,
      observerHostId: host1Id,
      observerFaultDomainId: fd1Id,
      observedStatus: "unreachable",
    });
    expect(selfReport.status).toBe(400);

    // Spoofed observerFaultDomainId rejected -> 400 VALIDATION_ERROR (host3Id is in fd3Id, cannot claim fd2Id)
    const spoofedFdReport = await apiCall("POST", "/v1/ha/observer-reports", adminToken, {
      targetHostId: host1Id,
      observerHostId: host3Id,
      observerFaultDomainId: fd2Id,
      observedStatus: "unreachable",
    });
    expect(spoofedFdReport.status, spoofedFdReport.raw).toBe(400);
    expect(spoofedFdReport.body.error.code).toBe("VALIDATION_ERROR");

    // Cross-cluster observer rejected -> 400 VALIDATION_ERROR
    const crossClusterReport = await apiCall("POST", "/v1/ha/observer-reports", adminToken, {
      targetHostId: host1Id,
      observerHostId: "hst_wave4_other_cluster",
      observerFaultDomainId: DEFAULT_FAULT_DOMAIN_ID,
      observedStatus: "unreachable",
    });
    expect(crossClusterReport.status, crossClusterReport.raw).toBe(400);
    expect(crossClusterReport.body.error.code).toBe("VALIDATION_ERROR");

    // Non-enrolled observer rejected -> 400 VALIDATION_ERROR
    const unenrolledReport = await apiCall("POST", "/v1/ha/observer-reports", adminToken, {
      targetHostId: host1Id,
      observerHostId: DEMO_IDS.hosts.acme,
      observerFaultDomainId: DEFAULT_FAULT_DOMAIN_ID,
      observedStatus: "unreachable",
    });
    expect(unenrolledReport.status, unenrolledReport.raw).toBe(400);
    expect(unenrolledReport.body.error.code).toBe("VALIDATION_ERROR");

    const t0 = new Date("2026-12-17T12:00:00.000Z");
    const t20 = new Date("2026-12-17T12:00:20.000Z");
    const t40 = new Date("2026-12-17T12:00:40.000Z");

    // 1. Single observer (fd2) -> confirmedOffline: false, zero fencing
    const rep1 = await apiCall("POST", "/v1/ha/observer-reports", adminToken, {
      targetHostId: host1Id,
      observerHostId: host2Id,
      observerFaultDomainId: fd2Id,
      observedStatus: "unreachable",
      observedAt: t0.toISOString(),
    });
    expect(rep1.status).toBe(200);

    const evalOneObserver = await apiCall(
      "POST",
      `/v1/ha/nodes/${host1Id}/evaluate-failover`,
      adminToken,
      { now: t40.toISOString() },
    );
    expect(evalOneObserver.status, evalOneObserver.raw).toBe(200);
    const dec1 = NodeFailoverDecisionDtoSchema.parse(evalOneObserver.body.data);
    expect(dec1.confirmedOffline).toBe(false);
    expect(dec1.fencedWorkloads).toBe(0);
    expect(dec1.rotatedManagedServices).toBe(0);
    expect(dec1.promotedReplicas).toEqual([]);

    // 2. Second observer in SAME fault domain (host4Id in fd2) -> still only 1 distinct FD -> confirmedOffline: false
    const repSameFd = await apiCall("POST", "/v1/ha/observer-reports", adminToken, {
      targetHostId: host1Id,
      observerHostId: host4Id,
      observerFaultDomainId: fd2Id,
      observedStatus: "unreachable",
      observedAt: t0.toISOString(),
    });
    expect(repSameFd.status, repSameFd.raw).toBe(200);
    const evalSameFd = await apiCall(
      "POST",
      `/v1/ha/nodes/${host1Id}/evaluate-failover`,
      adminToken,
      { now: t40.toISOString() },
    );
    expect(evalSameFd.status).toBe(200);
    expect(evalSameFd.body.data.confirmedOffline).toBe(false);
    expect(evalSameFd.body.data.distinctObserverFaultDomains).toBe(1);

    // 3. Observer in distinct fault domain (host3Id in fd3Id), BEFORE 35s grace window (at t20) -> confirmedOffline: false
    const rep3 = await apiCall("POST", "/v1/ha/observer-reports", adminToken, {
      targetHostId: host1Id,
      observerHostId: host3Id,
      observerFaultDomainId: fd3Id,
      observedStatus: "unreachable",
      observedAt: t0.toISOString(),
    });
    expect(rep3.status, rep3.raw).toBe(200);
    // Refresh at t20 (still within 35s of t0)
    await apiCall("POST", "/v1/ha/observer-reports", adminToken, {
      targetHostId: host1Id,
      observerHostId: host2Id,
      observerFaultDomainId: fd2Id,
      observedStatus: "unreachable",
      observedAt: t20.toISOString(),
    });
    const evalBeforeGrace = await apiCall(
      "POST",
      `/v1/ha/nodes/${host1Id}/evaluate-failover`,
      adminToken,
      { now: t20.toISOString() },
    );
    expect(evalBeforeGrace.status).toBe(200);
    expect(evalBeforeGrace.body.data.confirmedOffline).toBe(false);
    expect(evalBeforeGrace.body.data.graceWindowElapsed).toBe(false);

    // 4. Refresh reports at t40 (40s >= 35s continuous unreachable across fd2 and fd3) -> confirmedOffline: true!
    await apiCall("POST", "/v1/ha/observer-reports", adminToken, {
      targetHostId: host1Id,
      observerHostId: host2Id,
      observerFaultDomainId: fd2Id,
      observedStatus: "unreachable",
      observedAt: t40.toISOString(),
    });
    await apiCall("POST", "/v1/ha/observer-reports", adminToken, {
      targetHostId: host1Id,
      observerHostId: host3Id,
      observerFaultDomainId: fd3Id,
      observedStatus: "unreachable",
      observedAt: t40.toISOString(),
    });

    const evalConfirm = await apiCall(
      "POST",
      `/v1/ha/nodes/${host1Id}/evaluate-failover`,
      adminToken,
      { now: t40.toISOString() },
    );
    expect(evalConfirm.status, evalConfirm.raw).toBe(200);
    const decision = NodeFailoverDecisionDtoSchema.parse(evalConfirm.body.data);
    expect(decision.confirmedOffline).toBe(true);
    expect(decision.distinctObserverFaultDomains).toBe(2);
    expect(decision.graceWindowElapsed).toBe(true);
    // Both active-active and warm-failover stacks had replicas on host1Id
    expect(decision.fencedWorkloads).toBe(2);
    // 3 distinct managed services bound across both fenced workloads (pg-primary, media-store, wf-db)
    expect(decision.rotatedManagedServices).toBe(3);

    // Old host marked offline
    const [host1After] = await dbClient.db.select().from(hosts).where(eq(hosts.id, host1Id));
    expect(host1After!.status).toBe("offline");

    // 2-node active-active failover MUST NOT place two replicas on the same surviving node (host2Id)!
    const aaReplicasAfter = await dbClient.db
      .select()
      .from(workloadReplicas)
      .where(eq(workloadReplicas.stackId, stackActiveActiveId));
    expect(aaReplicasAfter).toHaveLength(2);
    const aaFencedOnHost1 = aaReplicasAfter.filter((r) => r.hostId === host1Id);
    const aaSurvivingOnHost2 = aaReplicasAfter.filter((r) => r.hostId === host2Id);
    expect(aaFencedOnHost1).toHaveLength(1);
    expect(aaFencedOnHost1[0]!.status).toBe("fenced");
    expect(aaSurvivingOnHost2).toHaveLength(1);
    expect(aaSurvivingOnHost2[0]!.status).toBe("running");
    expect(Number(aaSurvivingOnHost2[0]!.fencingEpoch)).toBe(2);
    expect(decision.promotedReplicas.some((r) => r.stackId === stackActiveActiveId)).toBe(false);

    // Old warm-failover replica marked fenced & stack fencingEpoch bumped 1 -> 2
    const [wfStackAfter] = await dbClient.db
      .select()
      .from(appStacks)
      .where(eq(appStacks.id, stackWarmFailoverId));
    expect(Number(wfStackAfter!.fencingEpoch)).toBe(2);

    const wfReplicasAfter = await dbClient.db
      .select()
      .from(workloadReplicas)
      .where(eq(workloadReplicas.stackId, stackWarmFailoverId));
    const oldWfReplica = wfReplicasAfter.find((r) => r.hostId === host1Id);
    const promotedWfReplica = wfReplicasAfter.find((r) => r.hostId !== host1Id);
    expect(oldWfReplica?.status).toBe("fenced");
    expect(promotedWfReplica).toBeDefined();
    expect(promotedWfReplica!.hostId).toBe(host2Id);
    expect(promotedWfReplica!.status).toBe("running");
    expect(promotedWfReplica!.role).toBe("primary");
    expect(Number(promotedWfReplica!.fencingEpoch)).toBe(2);

    // Bound Managed Service credentialVersion rotated 1 -> 2 with new encrypted password
    const credsAfter = await decryptManagedServiceCredentials(dbClient.db, {
      id: msId,
      organizationId: orgAId,
      masterKey: MASTER_KEY,
    });
    expect(credsAfter.credentialVersion).toBe(2);
    expect(credsAfter.fencingEpoch).toBe(2);
    expect((credsAfter.credentials as Record<string, string>).password).not.toBe(wfPasswordBefore);

    // Promoted replica present in decision DTOs (only warm-failover, never duplicate active-active on host2Id)
    expect(decision.promotedReplicas).toHaveLength(1);
    expect(
      decision.promotedReplicas.some(
        (r) => r.stackId === stackWarmFailoverId && r.hostId === host2Id && r.fencingEpoch === 2,
      ),
    ).toBe(true);
    expect(findForbiddenPublicDtoKeys(decision)).toEqual([]);
    expect(findPlaintextSecretKeys(decision)).toEqual([]);

    // Offline host cannot submit new observer reports -> 400 VALIDATION_ERROR
    const offlineObserverReport = await apiCall("POST", "/v1/ha/observer-reports", adminToken, {
      targetHostId: host3Id,
      observerHostId: host1Id,
      observerFaultDomainId: fd1Id,
      observedStatus: "unreachable",
    });
    expect(offlineObserverReport.status, offlineObserverReport.raw).toBe(400);
    expect(offlineObserverReport.body.error.code).toBe("VALIDATION_ERROR");

    // Anti-flapping guard: a recent healthy observation within 10s blocks failover even if another FD reached 35s
    const tBase = new Date("2026-12-17T14:00:00.000Z");
    const tRecentHealthy = new Date("2026-12-17T14:00:45.000Z");
    const tEval = new Date("2026-12-17T14:00:50.000Z");

    await apiCall("POST", "/v1/ha/observer-reports", adminToken, {
      targetHostId: host3Id,
      observerHostId: host2Id,
      observerFaultDomainId: fd2Id,
      observedStatus: "unreachable",
      observedAt: tBase.toISOString(),
    });
    await apiCall("POST", "/v1/ha/observer-reports", adminToken, {
      targetHostId: host3Id,
      observerHostId: host5Id,
      observerFaultDomainId: fd1Id,
      observedStatus: "unreachable",
      observedAt: tBase.toISOString(),
    });
    await apiCall("POST", "/v1/ha/observer-reports", adminToken, {
      targetHostId: host3Id,
      observerHostId: host5Id,
      observerFaultDomainId: fd1Id,
      observedStatus: "healthy",
      observedAt: tRecentHealthy.toISOString(),
    });

    const antiFlap = await apiCall(
      "POST",
      `/v1/ha/nodes/${host3Id}/evaluate-failover`,
      adminToken,
      { now: tEval.toISOString() },
    );
    expect(antiFlap.status).toBe(200);
    expect(antiFlap.body.data.confirmedOffline).toBe(false);
    expect(antiFlap.body.data.reason).toContain("Anti-flapping");
  });
});
