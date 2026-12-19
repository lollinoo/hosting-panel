import { randomUUID } from "node:crypto";
import {
  ApprovedStackPlanSchema,
  WORDPRESS_SITE_TYPE,
  findForbiddenPublicDtoKeys,
  findPlaintextSecretKeys,
  type ApprovedStackPlan,
} from "@hosting-panel/contracts";
import {
  allocateHostTransactional,
  and,
  appStacks,
  appTemplateVersions,
  appTemplates,
  auditEvents,
  clusters,
  createAppStackTransactional,
  createDatabaseClient,
  createServiceWithRevisionTransactional,
  createSiteTransactional,
  decryptManagedServiceCredentials,
  dockerResources,
  enqueueAppStackOperationTransactional,
  enqueueOperationTransactional,
  ensureWordpressTemplate,
  eq,
  faultDomains,
  hostUpstreamPorts,
  hosts,
  insertS3Target,
  insertSiteDatabase,
  listSiteReplicas,
  listWorkloadReplicas,
  newAppEntityId,
  nodePools,
  operations,
  operationSteps,
  organizations,
  outboxEvents,
  platformInstallations,
  replaceWorkloadReplicas,
  siteDatabases,
  siteManagedServiceBindings,
  sites,
  stackRevisions,
  transitionOperation,
  upsertEncryptedSecretTransactional,
  users,
  type DatabaseClient,
  type HostingPanelDatabase,
  type NewAppStackRevision,
} from "@hosting-panel/database";
import { InMemoryDockerSimulatorAdapter } from "@hosting-panel/docker-executor";
import type {
  ApprovedServiceSpec,
  DockerExecutorPort,
  SiteJobRequest,
} from "@hosting-panel/executor-contracts";
import type { HostAgentPort } from "@hosting-panel/host-agent-contracts";
import { computeAppStackPlanHash } from "@hosting-panel/hosting-domain";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AppStackRuntime } from "../src/app-stacks/app-stack-runtime.js";
import { ControlPlaneError } from "../src/common/control-plane.error.js";
import type { EdgeRouteReconcilerService } from "../src/edge/edge-route-reconciler.service.js";
import {
  ManagedServicesService,
  buildManagedServiceEnvEntries,
  buildWordpressExternalEnvEntries,
} from "../src/ha/managed-services.service.js";
import type { NodeRouterService } from "../src/nodes/node-router.service.js";
import { OutboxWorkerService } from "../src/runtime/outbox-worker.service.js";
import { SiteProvisioner, siteProvisionSteps } from "../src/runtime/site-provisioner.js";
import { WORDPRESS_API_SITE_TYPE } from "../src/site-types/wordpress.js";
import { ManagedSitesService } from "../src/sites/managed-sites.service.js";
import type { SiteDomainsApplier } from "../src/sites/site-domains-applier.js";
import type { SiteFilesApplier } from "../src/sites/site-files-applier.js";
import { SiteHaService } from "../src/sites/site-ha.service.js";
import type { SiteSftpService } from "../src/sites/site-sftp.service.js";
import type { ControlPlaneRuntimeConfig } from "../src/tokens.js";
import { FakeStackExecutor } from "./support/fake-stack-executor.js";

const MASTER_KEY = Buffer.alloc(32, 77);
const EXT_DB_SECRET = "ext-db-super-secret-value-99";
const EXT_DB_SECRET_ROTATED = "ext-db-rotated-secret-value-100";
const EXT_S3_KEY = "AKIAEXTERNALS3KEY1";
const EXT_S3_SECRET = "ext-s3-super-secret-value-99";
const EXT_S3_KEY_ROTATED = "AKIAEXTERNALS3KEY2";
const EXT_S3_SECRET_ROTATED = "ext-s3-rotated-secret-value-100";
const EXT_VALKEY_SECRET = "ext-valkey-super-secret-value-99";
const EXT_VALKEY_SECRET_ROTATED = "ext-valkey-rotated-secret-value-100";

function makeConfig(): ControlPlaneRuntimeConfig {
  return {
    secretsMasterKey: MASTER_KEY,
    runtimeBackend: "linux-systemd",
  } as unknown as ControlPlaneRuntimeConfig;
}

interface RecordedCalls {
  events: string[];
  deployedSpecs: ApprovedServiceSpec[];
  restartedCalls: Array<{
    serviceInstanceId: string;
    secrets: Readonly<Record<string, string>> | undefined;
  }>;
  stoppedServices: string[];
  jobs: SiteJobRequest[];
  deletedServices: string[];
  purgedSites: string[];
  releasedLeases: string[];
  siteDatabaseOps: string[];
}

function createRecordingSim(): {
  sim: InMemoryDockerSimulatorAdapter;
  executor: DockerExecutorPort;
  calls: RecordedCalls;
} {
  const sim = new InMemoryDockerSimulatorAdapter();
  const calls: RecordedCalls = {
    events: [],
    deployedSpecs: [],
    restartedCalls: [],
    stoppedServices: [],
    jobs: [],
    deletedServices: [],
    purgedSites: [],
    releasedLeases: [],
    siteDatabaseOps: [],
  };

  const executor = new Proxy<DockerExecutorPort>(sim, {
    get(target, prop) {
      if (prop === "deployService") {
        return async (spec: ApprovedServiceSpec) => {
          calls.events.push(`deployService:${spec.serviceInstanceId}`);
          calls.deployedSpecs.push(spec);
          return target.deployService(spec);
        };
      }
      if (prop === "restartService") {
        return async (
          serviceInstanceId: string,
          secrets?: Readonly<Record<string, string>>,
        ) => {
          calls.events.push(`restartService:${serviceInstanceId}`);
          calls.restartedCalls.push({ serviceInstanceId, secrets });
          return target.restartService(serviceInstanceId, secrets);
        };
      }
      if (prop === "stopService") {
        return async (serviceInstanceId: string) => {
          calls.events.push(`stopService:${serviceInstanceId}`);
          calls.stoppedServices.push(serviceInstanceId);
          return target.stopService(serviceInstanceId);
        };
      }
      if (prop === "runSiteJob") {
        return async (req: SiteJobRequest) => {
          calls.jobs.push(req);
          return {
            jobId: req.jobId,
            exitCode: 0,
            outputTail: "ok",
          };
        };
      }
      if (prop === "deleteService") {
        return async (serviceInstanceId: string) => {
          calls.deletedServices.push(serviceInstanceId);
          return target.deleteService(serviceInstanceId);
        };
      }
      if (prop === "purgeSite") {
        return async (siteId: string) => {
          calls.purgedSites.push(siteId);
          return target.purgeSite(siteId);
        };
      }
      if (prop === "releaseFencingLease") {
        return async (workloadId: string) => {
          calls.events.push(`releaseFencingLease:${workloadId}`);
          calls.releasedLeases.push(workloadId);
          return { workloadId, released: true };
        };
      }
      if (prop === "siteDatabases") {
        return async (req: Parameters<DockerExecutorPort["siteDatabases"]>[0]) => {
          calls.siteDatabaseOps.push(`${req.siteId}:${req.op}`);
          return target.siteDatabases(req);
        };
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });

  return { sim, executor, calls };
}

async function expectCpError(
  promise: Promise<unknown>,
  expectedCode: string,
  expectedReason?: string,
): Promise<void> {
  try {
    await promise;
    throw new Error(`Expected ControlPlaneError(${expectedCode}) but resolved`);
  } catch (err) {
    expect(err).toBeInstanceOf(ControlPlaneError);
    const cpErr = err as ControlPlaneError;
    expect(cpErr.code).toBe(expectedCode);
    if (expectedReason) {
      expect(cpErr.details?.some((d) => d.reason === expectedReason)).toBe(true);
    }
  }
}

describe("External Managed Services, Site Bindings, Active-Active Sites & Transient Env Injection", () => {
  let dbClient: DatabaseClient;
  let managedServices: ManagedServicesService;
  let siteHa: SiteHaService;
  let provisioner: SiteProvisioner;
  let primaryRec: ReturnType<typeof createRecordingSim>;
  let peerRec: ReturnType<typeof createRecordingSim>;
  let reconcileSiteMock: ReturnType<typeof vi.fn<(siteId: string) => Promise<null>>>;
  let connectedTunnels: Set<string>;
  let executorsByHost: Map<string, DockerExecutorPort>;
  let fakeRouter: NodeRouterService;

  const orgId = "org_ext_ha";
  const otherOrgId = "org_ext_other";
  const actorId = "usr_ext_admin";
  const clusterId = "cls_ext_ha";
  const fd1Id = "fd_ext_1";
  const fd2Id = "fd_ext_2";
  const poolId = "pool_ext_ha";
  const primaryHostId = "hst_ext_primary";
  const peerHostId = "hst_ext_peer";
  const sameFdHostId = "hst_ext_same_fd";
  let siteId: string;
  let serviceInstanceId: string;
  let stackId: string;

  beforeEach(async () => {
    dbClient = createDatabaseClient({ mode: "pglite" });
    await dbClient.migrate();
    const db = dbClient.db;
    const config = makeConfig();

    await ensureWordpressTemplate(db);
    await db.insert(platformInstallations).values({
      id: "inst_ext_ha",
      name: "Ext HA Test",
      specVersion: "HCP-SPEC-002",
      phase: "phase-2",
    });
    await db.insert(organizations).values([
      {
        id: orgId,
        platformInstallationId: "inst_ext_ha",
        name: "Ext HA Org",
        slug: "ext-ha-org",
        status: "active",
      },
      {
        id: otherOrgId,
        platformInstallationId: "inst_ext_ha",
        name: "Other Org",
        slug: "other-ext-org",
        status: "active",
      },
    ]);
    await db.insert(users).values({
      id: actorId,
      email: "admin@ext.test",
      name: "Ext Admin",
      userStatus: "active",
    });
    await db.insert(clusters).values({
      id: clusterId,
      name: "Ext HA Cluster",
      slug: "ext-ha-cluster",
      wireguardCidr: "10.220.0.0/24",
    });
    await db.insert(faultDomains).values([
      { id: fd1Id, clusterId, name: "AZ-1", slug: "az-1", providerLabel: "hetzner" },
      { id: fd2Id, clusterId, name: "AZ-2", slug: "az-2", providerLabel: "ovh" },
    ]);
    await db.insert(nodePools).values({
      id: poolId,
      clusterId,
      name: "Ext HA Pool",
      slug: "ext-ha-pool",
      isolationPolicy: "dedicated",
      dedicatedOrganizationId: orgId,
      allowCustomCompose: false,
      status: "active",
    });
    const hostCap = {
      platformInstallationId: "inst_ext_ha",
      hostingMode: "dedicated" as const,
      totalCpuMilli: 8000,
      totalMemoryBytes: String(16 * 1024 ** 3),
      totalStorageBytes: String(100 * 1024 ** 3),
      clusterId,
      nodePoolId: poolId,
      nodeRoles: ["worker" as const],
      enrollmentStatus: "enrolled" as const,
      transportMode: "remote-outbound" as const,
      status: "ready" as const,
    };
    await db.insert(hosts).values([
      {
        id: primaryHostId,
        name: "VPS A",
        hostname: "vps-a.ext.test",
        ipv4Address: "203.0.113.10",
        wireguardIp: "10.220.0.10",
        faultDomainId: fd1Id,
        ...hostCap,
      },
      {
        id: peerHostId,
        name: "VPS B",
        hostname: "vps-b.ext.test",
        ipv4Address: "203.0.113.20",
        wireguardIp: "10.220.0.20",
        faultDomainId: fd2Id,
        ...hostCap,
      },
    ]);

    const alloc = await allocateHostTransactional(db, {
      hostId: primaryHostId,
      organizationId: orgId,
      hostingMode: "dedicated",
    });
    const createdSite = await createSiteTransactional(db, {
      organizationId: orgId,
      hostAllocationId: alloc.allocation.id,
      name: "Shop AA",
      slug: "shop-aa",
      initialDomain: "shop-aa.example.test",
      initialDomainStatus: "active",
      siteType: WORDPRESS_SITE_TYPE.key,
      phpVersion: "8.3",
      status: "ready",
      actorId,
    });
    siteId = createdSite.site.id;

    const svcResult = await createServiceWithRevisionTransactional(db, {
      organizationId: orgId,
      siteId,
      serviceTemplateId: WORDPRESS_SITE_TYPE.templateId,
      name: "wordpress",
      configuration: { image: "wordpress:6.7-php8.3-apache", internalPort: 80, exposeHttp: true },
      resourceLimits: { cpuMilli: 500, memoryBytes: String(512 * 1024 ** 2) },
      actorId,
    });
    serviceInstanceId = svcResult.service.id;

    await db.insert(appTemplates).values({
      id: "atpl_ext_ha",
      slug: "ext-ha-app",
      name: "Ext HA App",
      category: "web",
    });
    await db.insert(appTemplateVersions).values({
      id: "atv_ext_ha_1",
      templateId: "atpl_ext_ha",
      versionNumber: 1,
      source: "services: {}",
      specVersion: 1,
      compiledSchema: {},
      specHash: "d".repeat(64),
    });
    stackId = "stk_ext_ha_1";
    await db.insert(appStacks).values({
      id: stackId,
      organizationId: orgId,
      hostAllocationId: alloc.allocation.id,
      templateId: "atpl_ext_ha",
      templateVersionId: "atv_ext_ha_1",
      name: "ext-stack",
      status: "running",
    });

    primaryRec = createRecordingSim();
    peerRec = createRecordingSim();
    connectedTunnels = new Set([primaryHostId, peerHostId]);
    executorsByHost = new Map([
      [primaryHostId, primaryRec.executor],
      [peerHostId, peerRec.executor],
    ]);
    reconcileSiteMock = vi.fn(async (_id: string) => null);

    fakeRouter = {
      isTunnelConnected: (hostId: string) => connectedTunnels.has(hostId),
      resolveHostExecutor: async (hostId: string) => ({
        hostId,
        isRemote: true,
        executor: executorsByHost.get(hostId) ?? primaryRec.executor,
      }),
      getExecutorForSite: async (_id: string) => ({
        hostId: primaryHostId,
        isRemote: true,
        executor: primaryRec.executor,
      }),
      getExecutorForHost: async (hostId: string) =>
        executorsByHost.get(hostId) ?? primaryRec.executor,
    } as unknown as NodeRouterService;

    const fakeSftp = {
      removeSite: async () => undefined,
      ensureApplied: async () => undefined,
    } as unknown as SiteSftpService;

    const fakeReconciler = {
      reconcileSite: reconcileSiteMock,
      reconcileCluster: vi.fn(async (_clusterId: string) => null),
    } as unknown as EdgeRouteReconcilerService;
    managedServices = new ManagedServicesService(dbClient, config);
    siteHa = new SiteHaService(
      dbClient,
      fakeRouter,
      managedServices,
      fakeReconciler,
      primaryRec.executor,
      config,
    );
    provisioner = new SiteProvisioner(
      dbClient,
      primaryRec.executor,
      config,
      fakeSftp,
      () => WORDPRESS_API_SITE_TYPE,
      fakeRouter,
      fakeReconciler,
      managedServices,
    );
  });

  afterEach(async () => {
    await dbClient?.close();
  });

  it("creates external MariaDB/S3/Valkey services, hides secrets in DTO/audit, rejects random rotation, and updates binding credentialVersion on explicit rotation", async () => {
    const extDb = await managedServices.createManagedService({
      organizationId: orgId,
      clusterId,
      kind: "mariadb-ha",
      mode: "external",
      name: "ext-mariadb",
      external: {
        endpointHost: "db.external.example",
        endpointPort: 3307,
        databaseName: "wp_prod",
        tlsRequired: true,
        username: "wp_user",
        password: EXT_DB_SECRET,
      },
      actorUserId: actorId,
    });
    expect(extDb.mode).toBe("external");
    expect(extDb.endpointHost).toBe("db.external.example");
    expect(extDb.endpointPort).toBe(3307);
    expect(extDb.externalConfig).toEqual({ databaseName: "wp_prod", tlsRequired: true });
    expect(findForbiddenPublicDtoKeys(extDb)).toEqual([]);
    expect(findPlaintextSecretKeys(extDb)).toEqual([]);
    expect(JSON.stringify(extDb)).not.toContain(EXT_DB_SECRET);

    const extS3 = await managedServices.createManagedService({
      organizationId: orgId,
      clusterId,
      kind: "s3-ha",
      mode: "external",
      name: "ext-s3",
      external: {
        endpointHost: "s3.external.example",
        endpointPort: 443,
        bucket: "wp-uploads",
        region: "eu-central-1",
        endpointUrl: "https://s3.external.example",
        forcePathStyle: true,
        accessKeyId: EXT_S3_KEY,
        secretKey: EXT_S3_SECRET,
      },
      actorUserId: actorId,
    });
    expect(extS3.externalConfig).toEqual({
      bucket: "wp-uploads",
      region: "eu-central-1",
      endpointUrl: "https://s3.external.example",
      forcePathStyle: true,
    });
    expect(JSON.stringify(extS3)).not.toContain(EXT_S3_SECRET);

    const extValkey = await managedServices.createManagedService({
      organizationId: orgId,
      clusterId,
      kind: "valkey-ha",
      mode: "external",
      name: "ext-valkey",
      external: {
        endpointHost: "valkey.external.example",
        endpointPort: 6380,
        tlsRequired: true,
        password: EXT_VALKEY_SECRET,
      },
      actorUserId: actorId,
    });
    expect(JSON.stringify(extValkey)).not.toContain(EXT_VALKEY_SECRET);

    // Bind external DB to site so we can assert credential_version updates on rotation.
    const binding = await managedServices.bindToSite({
      organizationId: orgId,
      siteId,
      managedServiceId: extDb.id,
      actorUserId: actorId,
    });
    expect(binding.envPrefix).toBe("WP_EXTERNAL_DB");
    expect(binding.credentialVersion).toBe(1);

    // Reject auto-rotation without caller-supplied credentials for all 3 external kinds.
    await expectCpError(
      managedServices.rotateCredentials({
        organizationId: orgId,
        managedServiceId: extDb.id,
        actorUserId: actorId,
      }),
      "VALIDATION_ERROR",
    );
    await expectCpError(
      managedServices.rotateCredentials({
        organizationId: orgId,
        managedServiceId: extS3.id,
        rawBody: { accessKeyId: EXT_S3_KEY_ROTATED },
        actorUserId: actorId,
      }),
      "VALIDATION_ERROR",
    );
    await expectCpError(
      managedServices.rotateCredentials({
        organizationId: orgId,
        managedServiceId: extValkey.id,
        rawBody: {},
        actorUserId: actorId,
      }),
      "VALIDATION_ERROR",
    );

    // Explicit external rotation preserves existing DB username when omitted and updates binding credentialVersion.
    const rotatedDb = await managedServices.rotateCredentials({
      organizationId: orgId,
      managedServiceId: extDb.id,
      rawBody: { password: EXT_DB_SECRET_ROTATED },
      actorUserId: actorId,
    });
    expect(rotatedDb.credentialVersion).toBe(2);
    const decryptedDb = await decryptManagedServiceCredentials(dbClient.db, {
      id: extDb.id,
      organizationId: orgId,
      masterKey: MASTER_KEY,
    });
    expect(decryptedDb.credentials).toEqual({
      username: "wp_user",
      password: EXT_DB_SECRET_ROTATED,
    });

    const [updatedBindingRow] = await dbClient.db
      .select({ credentialVersion: siteManagedServiceBindings.credentialVersion })
      .from(siteManagedServiceBindings)
      .where(eq(siteManagedServiceBindings.id, binding.id));
    expect(updatedBindingRow?.credentialVersion).toBe(2);

    const rotatedS3 = await managedServices.rotateCredentials({
      organizationId: orgId,
      managedServiceId: extS3.id,
      rawBody: { accessKeyId: EXT_S3_KEY_ROTATED, secretKey: EXT_S3_SECRET_ROTATED },
      actorUserId: actorId,
    });
    expect(rotatedS3.credentialVersion).toBe(2);

    const rotatedValkey = await managedServices.rotateCredentials({
      organizationId: orgId,
      managedServiceId: extValkey.id,
      rawBody: { password: EXT_VALKEY_SECRET_ROTATED },
      actorUserId: actorId,
    });
    expect(rotatedValkey.credentialVersion).toBe(2);

    // Audit rows never leak secrets or credentials.
    const audits = await dbClient.db.select().from(auditEvents);
    expect(audits.some((a) => a.action === "ha.managed_service.created")).toBe(true);
    expect(audits.some((a) => a.action === "ha.managed_service.site_bound")).toBe(true);
    for (const row of audits) {
      const json = JSON.stringify(row.details);
      expect(findForbiddenPublicDtoKeys(row.details)).toEqual([]);
      expect(findPlaintextSecretKeys(row.details)).toEqual([]);
      for (const secret of [
        EXT_DB_SECRET,
        EXT_DB_SECRET_ROTATED,
        EXT_S3_SECRET,
        EXT_S3_SECRET_ROTATED,
        EXT_VALKEY_SECRET,
        EXT_VALKEY_SECRET_ROTATED,
      ]) {
        expect(json).not.toContain(secret);
      }
    }
  });

  it("builds and resolves exact transient WordPress and <ENV_PREFIX>_* env entries for sites and app stacks", async () => {
    expect(
      buildManagedServiceEnvEntries(
        "s3-ha",
        "APP_S3",
        "s3.example.test",
        443,
        {
          bucket: "bkt",
          region: "eu-west-1",
          endpointUrl: "https://s3.example.test",
          forcePathStyle: true,
        },
        { accessKeyId: "AK1", secretKey: "SK1" },
      ),
    ).toEqual({
      APP_S3_HOST: "s3.example.test",
      APP_S3_PORT: "443",
      APP_S3_BUCKET: "bkt",
      APP_S3_REGION: "eu-west-1",
      APP_S3_ENDPOINT: "https://s3.example.test",
      APP_S3_ACCESS_KEY_ID: "AK1",
      APP_S3_SECRET_ACCESS_KEY: "SK1",
      APP_S3_FORCE_PATH_STYLE: "true",
    });

    expect(
      buildWordpressExternalEnvEntries(
        "valkey-ha",
        "vk.example.test",
        6380,
        null,
        { password: "pw" },
      ),
    ).toEqual({
      HP_VALKEY_HOST: "vk.example.test",
      HP_VALKEY_PORT: "6380",
      HP_VALKEY_PASSWORD: "pw",
      WP_REDIS_HOST: "vk.example.test",
      WP_REDIS_PORT: "6380",
      WP_REDIS_PASSWORD: "pw",
    });

    const extDb = await managedServices.createManagedService({
      organizationId: orgId,
      clusterId,
      kind: "mariadb-ha",
      mode: "external",
      name: "ext-db-env",
      external: {
        endpointHost: "db.env.example",
        endpointPort: 3306,
        databaseName: "shop_db",
        username: "shop_user",
        password: EXT_DB_SECRET,
      },
    });
    const extS3 = await managedServices.createManagedService({
      organizationId: orgId,
      clusterId,
      kind: "s3-ha",
      mode: "external",
      name: "ext-s3-env",
      external: {
        endpointHost: "s3.env.example",
        endpointPort: 443,
        bucket: "shop-media",
        region: "eu-central-1",
        endpointUrl: "https://s3.env.example",
        forcePathStyle: false,
        accessKeyId: EXT_S3_KEY,
        secretKey: EXT_S3_SECRET,
      },
    });
    const extValkey = await managedServices.createManagedService({
      organizationId: orgId,
      clusterId,
      kind: "valkey-ha",
      mode: "external",
      name: "ext-vk-env",
      external: {
        endpointHost: "vk.env.example",
        endpointPort: 6379,
        password: EXT_VALKEY_SECRET,
      },
    });

    await managedServices.bindToSite({ organizationId: orgId, siteId, managedServiceId: extDb.id });
    await managedServices.bindToSite({ organizationId: orgId, siteId, managedServiceId: extS3.id });
    await managedServices.bindToSite({ organizationId: orgId, siteId, managedServiceId: extValkey.id });

    const siteEnv = await managedServices.resolveSiteBoundServiceEnv(siteId);
    expect(siteEnv.hasExternalDatabase).toBe(true);
    expect(siteEnv.externalDbHost).toBe("db.env.example:3306");
    expect(siteEnv.envSecrets).toMatchObject({
      WP_EXTERNAL_DB_HOST: "db.env.example",
      WP_EXTERNAL_DB_PORT: "3306",
      WP_EXTERNAL_DB_DATABASE: "shop_db",
      WP_EXTERNAL_DB_USERNAME: "shop_user",
      WP_EXTERNAL_DB_PASSWORD: EXT_DB_SECRET,
      WORDPRESS_DB_HOST: "db.env.example:3306",
      WORDPRESS_DB_NAME: "shop_db",
      WORDPRESS_DB_USER: "shop_user",
      WORDPRESS_DB_PASSWORD: EXT_DB_SECRET,
      HP_S3_UPLOADS_BUCKET: "shop-media",
      HP_S3_UPLOADS_REGION: "eu-central-1",
      HP_S3_UPLOADS_ENDPOINT: "https://s3.env.example",
      HP_S3_UPLOADS_KEY: EXT_S3_KEY,
      HP_S3_UPLOADS_SECRET: EXT_S3_SECRET,
      HP_S3_UPLOADS_PATH_STYLE: "false",
      HP_VALKEY_HOST: "vk.env.example",
      HP_VALKEY_PORT: "6379",
      HP_VALKEY_PASSWORD: EXT_VALKEY_SECRET,
      WP_REDIS_HOST: "vk.env.example",
      WP_REDIS_PORT: "6379",
      WP_REDIS_PASSWORD: EXT_VALKEY_SECRET,
    });

    await managedServices.bindToWorkload({
      organizationId: orgId,
      stackId,
      managedServiceId: extDb.id,
      envPrefix: "APP_DB",
    });
    const stackEnv = await managedServices.resolveAppStackBoundServiceEnv(stackId);
    expect(stackEnv).toEqual({
      APP_DB_HOST: "db.env.example",
      APP_DB_PORT: "3306",
      APP_DB_DATABASE: "shop_db",
      APP_DB_USERNAME: "shop_user",
      APP_DB_PASSWORD: EXT_DB_SECRET,
    });

    // Cross-org binding is rejected with NOT_FOUND.
    await expectCpError(
      managedServices.bindToSite({
        organizationId: otherOrgId,
        siteId,
        managedServiceId: extDb.id,
      }),
      "NOT_FOUND",
    );
  });

  it("enforces active-active policy on SiteHaService, deploys peer replica with external env, blocks unbind, and cleans up on downgrade", async () => {
    // 1. Rejected without external DB + S3.
    await expectCpError(
      siteHa.configureSiteAvailability(siteId, { haTier: "active-active" }, actorId),
      "VALIDATION_ERROR",
      "active_active_requires_external_services",
    );

    const extDb = await managedServices.createManagedService({
      organizationId: orgId,
      clusterId,
      kind: "mariadb-ha",
      mode: "external",
      name: "aa-db",
      external: {
        endpointHost: "aa-db.example.test",
        endpointPort: 3306,
        databaseName: "aa_wp",
        username: "aa_user",
        password: EXT_DB_SECRET,
      },
    });
    const extS3 = await managedServices.createManagedService({
      organizationId: orgId,
      clusterId,
      kind: "s3-ha",
      mode: "external",
      name: "aa-s3",
      external: {
        endpointHost: "aa-s3.example.test",
        endpointPort: 443,
        bucket: "aa-uploads",
        region: "eu-central-1",
        endpointUrl: "https://aa-s3.example.test",
        forcePathStyle: true,
        accessKeyId: EXT_S3_KEY,
        secretKey: EXT_S3_SECRET,
      },
    });
    await managedServices.bindToSite({ organizationId: orgId, siteId, managedServiceId: extDb.id });
    await managedServices.bindToSite({ organizationId: orgId, siteId, managedServiceId: extS3.id });

    // 2. Rejected when <2 distinct fault domains exist.
    await dbClient.db
      .update(hosts)
      .set({ faultDomainId: fd1Id })
      .where(eq(hosts.id, peerHostId));
    await expectCpError(
      siteHa.configureSiteAvailability(siteId, { haTier: "active-active" }, actorId),
      "HOST_POLICY_DENIED",
      "active_active_insufficient_fault_domains",
    );

    // Restore distinct fault domain on peer host.
    await dbClient.db
      .update(hosts)
      .set({ faultDomainId: fd2Id })
      .where(eq(hosts.id, peerHostId));

    // Also confirm a same-FD 3rd host does not get picked over distinct FD2 peer.
    await dbClient.db.insert(hosts).values({
      id: sameFdHostId,
      platformInstallationId: "inst_ext_ha",
      name: "VPS A2",
      hostname: "vps-a2.ext.test",
      ipv4Address: "203.0.113.30",
      wireguardIp: "10.220.0.30",
      faultDomainId: fd1Id,
      hostingMode: "dedicated",
      totalCpuMilli: 16000,
      totalMemoryBytes: String(32 * 1024 ** 3),
      totalStorageBytes: String(200 * 1024 ** 3),
      clusterId,
      nodePoolId: poolId,
      nodeRoles: ["worker"],
      enrollmentStatus: "enrolled",
      transportMode: "remote-outbound",
      status: "ready",
    });
    connectedTunnels.add(sameFdHostId);

    // 3. Configure active-active succeeds, deploys peer replica with external env secrets (no db.provision!).
    const availability = await siteHa.configureSiteAvailability(
      siteId,
      { haTier: "active-active" },
      actorId,
    );
    expect(availability.haTier).toBe("active-active");
    expect(availability.organizationId).toBe(orgId);
    expect(availability.clusterId).toBe(clusterId);
    expect(availability.bindings).toHaveLength(2);
    expect(availability.eligibleExternalServices).toHaveLength(2);
    expect(availability.replicas).toHaveLength(2);
    expect(availability.replicas?.map((r) => [r.hostId, r.replicaIndex, r.role, r.status])).toEqual([
      [primaryHostId, 0, "active", "running"],
      [peerHostId, 1, "active", "running"],
    ]);

    expect(primaryRec.calls.deployedSpecs).toHaveLength(1);
    expect(primaryRec.calls.deployedSpecs[0]?.resolvedSecrets).toMatchObject({
      WORDPRESS_DB_HOST: "aa-db.example.test:3306",
      WORDPRESS_DB_NAME: "aa_wp",
      WORDPRESS_DB_USER: "aa_user",
      WORDPRESS_DB_PASSWORD: EXT_DB_SECRET,
      HP_S3_UPLOADS_BUCKET: "aa-uploads",
      HP_S3_UPLOADS_KEY: EXT_S3_KEY,
      HP_S3_UPLOADS_SECRET: EXT_S3_SECRET,
      HP_S3_UPLOADS_PATH_STYLE: "true",
    });
    expect(availability.replicas?.[0]?.publishedPort).toBe(
      primaryRec.calls.deployedSpecs[0]?.upstreamBind?.publishedPort ?? null,
    );
    expect(availability.replicas?.[1]?.publishedPort).toBe(
      peerRec.calls.deployedSpecs[0]?.upstreamBind?.publishedPort ?? null,
    );

    expect(peerRec.calls.deployedSpecs).toHaveLength(1);
    expect(peerRec.calls.deployedSpecs[0]?.resolvedSecrets).toMatchObject({
      WORDPRESS_DB_HOST: "aa-db.example.test:3306",
      WORDPRESS_DB_NAME: "aa_wp",
      WORDPRESS_DB_USER: "aa_user",
      WORDPRESS_DB_PASSWORD: EXT_DB_SECRET,
      HP_S3_UPLOADS_BUCKET: "aa-uploads",
      HP_S3_UPLOADS_KEY: EXT_S3_KEY,
      HP_S3_UPLOADS_SECRET: EXT_S3_SECRET,
      HP_S3_UPLOADS_PATH_STYLE: "true",
    });
    expect(peerRec.calls.jobs.filter((j) => j.kind === "db.provision")).toHaveLength(0);
    expect(reconcileSiteMock).toHaveBeenCalledWith(siteId);

    // docker_resources.internalDockerRef points to the newly deployed primary container (never the peer's).
    const primaryObs = await primaryRec.sim.getObservedState(serviceInstanceId);
    const peerObs = await peerRec.sim.getObservedState(serviceInstanceId);
    expect(primaryObs?.internalDockerRef).toBeTruthy();
    expect(peerObs?.internalDockerRef).toBeTruthy();
    expect(primaryObs?.internalDockerRef).not.toBe(peerObs?.internalDockerRef);
    const [resourceRow] = await dbClient.db
      .select()
      .from(dockerResources)
      .where(eq(dockerResources.serviceInstanceId, serviceInstanceId));
    expect(resourceRow?.internalDockerRef).toBe(primaryObs?.internalDockerRef);

    // Re-saving an already active-active site whose DB transaction fails must NOT destroy the pre-existing peer replica.
    peerRec.calls.deletedServices.length = 0;
    vi.spyOn(dbClient.db, "transaction").mockRejectedValueOnce(new Error("simulated tx failure"));
    await expect(
      siteHa.configureSiteAvailability(siteId, { haTier: "active-active" }, actorId),
    ).rejects.toThrow("simulated tx failure");
    expect(peerRec.calls.deletedServices).toEqual([]);

    // site.move refuses active-active sites directly.
    await expectCpError(
      siteHa.enqueueMoveSite(siteId, { targetHostId: peerHostId }, actorId, "idem-aa-move"),
      "HOST_POLICY_DENIED",
      "active_active_site_cannot_move",
    );

    // Unbinding required external DB or S3 while active-active is rejected.
    await expectCpError(
      managedServices.unbindFromSite({
        organizationId: orgId,
        siteId,
        managedServiceId: extDb.id,
        actorUserId: actorId,
      }),
      "VALIDATION_ERROR",
      "active_active_requires_external_services",
    );
    await expectCpError(
      managedServices.unbindFromSite({
        organizationId: orgId,
        siteId,
        managedServiceId: extS3.id,
        actorUserId: actorId,
      }),
      "VALIDATION_ERROR",
      "active_active_requires_external_services",
    );

    // 4. Downgrading to single removes secondary replica container, ports, replica rows, and reconciles Edge.
    reconcileSiteMock.mockClear();
    const downgraded = await siteHa.configureSiteAvailability(
      siteId,
      { haTier: "single" },
      actorId,
    );
    expect(downgraded.haTier).toBe("single");
    expect(downgraded.replicas).toEqual([]);
    expect(await listSiteReplicas(dbClient.db, siteId)).toEqual([]);
    expect(peerRec.calls.deletedServices).toEqual([serviceInstanceId]);
    expect(peerRec.calls.purgedSites).toEqual([siteId]);
    expect(peerRec.calls.releasedLeases).toEqual([`site:${siteId}`]);
    const peerPorts = await dbClient.db
      .select()
      .from(hostUpstreamPorts)
      .where(and(eq(hostUpstreamPorts.hostId, peerHostId), eq(hostUpstreamPorts.workloadId, siteId)));
    expect(peerPorts).toEqual([]);
    expect(reconcileSiteMock).toHaveBeenCalledWith(siteId);

    // After downgrade, unbinding succeeds and writes ha.managed_service.site_unbound audit.
    await managedServices.unbindFromSite({
      organizationId: orgId,
      siteId,
      managedServiceId: extS3.id,
      actorUserId: actorId,
    });
    const unboundAudits = await dbClient.db
      .select()
      .from(auditEvents)
      .where(eq(auditEvents.action, "ha.managed_service.site_unbound"));
    expect(unboundAudits).toHaveLength(1);
  });

  it("skips local db.provision in SiteProvisioner when bound to external DB and passes WORDPRESS_DB_* transiently with zero DB/audit secret persistence", async () => {
    const extDb = await managedServices.createManagedService({
      organizationId: orgId,
      clusterId,
      kind: "mariadb-ha",
      mode: "external",
      name: "prov-ext-db",
      external: {
        endpointHost: "prov-db.example.test",
        endpointPort: 3307,
        databaseName: "prov_wp",
        username: "prov_user",
        password: EXT_DB_SECRET,
      },
    });
    await managedServices.bindToSite({ organizationId: orgId, siteId, managedServiceId: extDb.id });

    // Local site_databases row present from creation, yet external DB binding must skip local db.provision.
    const dbSecret = await upsertEncryptedSecretTransactional(dbClient.db as unknown as HostingPanelDatabase, {
      organizationId: orgId,
      siteId,
      secretKey: "SITE_DB_PASSWORD",
      value: "ab".repeat(32),
      masterKey: MASTER_KEY,
      actorId: null,
    });
    await insertSiteDatabase(dbClient.db as unknown as HostingPanelDatabase, {
      id: `sdb_${randomUUID().replace(/-/g, "")}`,
      organizationId: orgId,
      siteId,
      dbName: "wp_local_unused",
      dbUser: "wp_local_unused",
      passwordSecretId: dbSecret.id,
    });

    const opId = `op_${randomUUID().replace(/-/g, "")}`;
    await dbClient.db.insert(operations).values({
      id: opId,
      organizationId: orgId,
      kind: "site.provision",
      status: "processing",
      resourceType: "site",
      resourceId: siteId,
      targetHostId: primaryHostId,
      lockKey: `site:${siteId}`,
      idempotencyKey: `idem_${opId}`,
      requestHash: "e".repeat(64),
    });
    await dbClient.db.insert(operationSteps).values(
      siteProvisionSteps(WORDPRESS_API_SITE_TYPE).map((s, idx) => ({
        id: `stp_${opId}_${String(idx)}`,
        operationId: opId,
        key: s.key,
        label: s.label,
        status: "pending" as const,
      })),
    );
    const [op] = await dbClient.db.select().from(operations).where(eq(operations.id, opId));

    await provisioner.provision(op!, {
      title: "Ext Shop",
      adminUser: "admin",
      adminEmail: "admin@example.test",
    });

    // No local db.provision ran!
    expect(primaryRec.calls.jobs.filter((j) => j.kind === "db.provision")).toHaveLength(0);

    // wordpress.install received external dbHost/dbName/dbUser/HP_DB_PASSWORD!
    const wpJob = primaryRec.calls.jobs.find((j) => j.kind === "wordpress.install");
    expect(wpJob).toBeDefined();
    expect(wpJob?.params["dbHost"]).toBe("prov-db.example.test:3307");
    expect(wpJob?.params["dbName"]).toBe("prov_wp");
    expect(wpJob?.params["dbUser"]).toBe("prov_user");
    expect(wpJob?.resolvedSecrets?.["HP_DB_PASSWORD"]).toBe(EXT_DB_SECRET);

    // deployService received WORDPRESS_DB_* transiently in memory.
    expect(primaryRec.calls.deployedSpecs.length).toBeGreaterThanOrEqual(1);
    for (const spec of primaryRec.calls.deployedSpecs) {
      expect(spec.resolvedSecrets).toMatchObject({
        WORDPRESS_DB_HOST: "prov-db.example.test:3307",
        WORDPRESS_DB_NAME: "prov_wp",
        WORDPRESS_DB_USER: "prov_user",
        WORDPRESS_DB_PASSWORD: EXT_DB_SECRET,
      });
    }

    // create_database step marked skipped, never executed.
    const [createDbStep] = await dbClient.db
      .select()
      .from(operationSteps)
      .where(and(eq(operationSteps.operationId, opId), eq(operationSteps.key, "create_database")));
    expect(createDbStep?.status).toBe("skipped");

    // Zero plaintext secret persistence in operations, outbox_events, stack_revisions, audit_events, or site_databases.
    const [opsRows, outboxRows, revRows, auditRows, siteDbRows] = await Promise.all([
      dbClient.db.select().from(operations),
      dbClient.db.select().from(outboxEvents),
      dbClient.db.select().from(stackRevisions),
      dbClient.db.select().from(auditEvents),
      dbClient.db.select().from(siteDatabases),
    ]);
    for (const dump of [opsRows, outboxRows, revRows, auditRows, siteDbRows]) {
      expect(JSON.stringify(dump)).not.toContain(EXT_DB_SECRET);
    }

    // Removing a site bound to an external DB skips local db.drop / dropAll and releases fencing lease.
    const delOpId = `op_${randomUUID().replace(/-/g, "")}`;
    await dbClient.db.insert(operations).values({
      id: delOpId,
      organizationId: orgId,
      kind: "site.delete",
      status: "processing",
      resourceType: "site",
      resourceId: siteId,
      targetHostId: primaryHostId,
      lockKey: `site:${siteId}`,
      idempotencyKey: `idem_${delOpId}`,
      requestHash: "f".repeat(64),
    });
    await dbClient.db.insert(operationSteps).values([
      { id: `stp_${delOpId}_0`, operationId: delOpId, key: "drop_database", label: "Drop", status: "pending" },
      { id: `stp_${delOpId}_1`, operationId: delOpId, key: "remove_site", label: "Remove", status: "pending" },
      { id: `stp_${delOpId}_2`, operationId: delOpId, key: "finish", label: "Finish", status: "pending" },
    ]);
    const [delOp] = await dbClient.db.select().from(operations).where(eq(operations.id, delOpId));
    await provisioner.remove(delOp!);

    expect(primaryRec.calls.jobs.filter((j) => j.kind === "db.drop")).toHaveLength(0);
    expect(primaryRec.calls.siteDatabaseOps).toEqual([]);
    expect(primaryRec.calls.releasedLeases).toEqual([`site:${siteId}`]);
    expect(await dbClient.db.select().from(sites).where(eq(sites.id, siteId))).toEqual([]);
  });

  it("releases primary fencing lease on warm-failover -> active-active upgrade and rolls back peer on in-tx unbind race", async () => {
    const fdS3Id = "fd_ext_s3";
    await dbClient.db.insert(faultDomains).values({
      id: fdS3Id,
      clusterId,
      name: "S3-AZ",
      slug: "s3-az",
      providerLabel: "aws",
    });
    const s3Target = await insertS3Target(dbClient.db, MASTER_KEY, {
      name: "Off-node S3",
      endpoint: "https://s3.aa-test.example",
      region: "eu-central-1",
      bucket: "aa-backups",
      prefix: "sites",
      accessKeyId: "AKIAWARMTEST",
      secretAccessKey: "warm-test-secret",
      customerSelectable: true,
      faultDomainId: fdS3Id,
      actorId,
    });

    await siteHa.configureSiteAvailability(
      siteId,
      {
        haTier: "warm-failover",
        warmFailoverTargetId: s3Target.id,
        warmFailoverIntervalMinutes: 15,
      },
      actorId,
    );

    const extDb = await managedServices.createManagedService({
      organizationId: orgId,
      clusterId,
      kind: "mariadb-ha",
      mode: "external",
      name: "wf-aa-db",
      external: {
        endpointHost: "wf-aa-db.example.test",
        endpointPort: 3306,
        databaseName: "wf_aa_wp",
        username: "wf_user",
        password: EXT_DB_SECRET,
      },
    });
    const extS3 = await managedServices.createManagedService({
      organizationId: orgId,
      clusterId,
      kind: "s3-ha",
      mode: "external",
      name: "wf-aa-s3",
      external: {
        endpointHost: "wf-aa-s3.example.test",
        endpointPort: 443,
        bucket: "wf-aa-media",
        region: "eu-central-1",
        endpointUrl: "https://wf-aa-s3.example.test",
        forcePathStyle: true,
        accessKeyId: EXT_S3_KEY,
        secretKey: EXT_S3_SECRET,
      },
    });
    await managedServices.bindToSite({ organizationId: orgId, siteId, managedServiceId: extDb.id });
    await managedServices.bindToSite({ organizationId: orgId, siteId, managedServiceId: extS3.id });

    // Upgrade warm-failover -> active-active releases primary fencing lease.
    const upgraded = await siteHa.configureSiteAvailability(
      siteId,
      { haTier: "active-active" },
      actorId,
    );
    expect(upgraded.haTier).toBe("active-active");
    expect(primaryRec.calls.releasedLeases).toEqual([`site:${siteId}`]);

    // Simulate concurrent unbind race right before the active-active transaction runs:
    // in-tx policy re-check rejects and compensating rollback deletes peer service + releases peer ports.
    await siteHa.configureSiteAvailability(siteId, { haTier: "single" }, actorId);
    peerRec.calls.deletedServices.length = 0;
    const origTx = dbClient.db.transaction.bind(dbClient.db);
    let droppedOnce = false;
    vi.spyOn(dbClient.db, "transaction").mockImplementationOnce(async (fn, ...rest) => {
      if (!droppedOnce) {
        droppedOnce = true;
        await dbClient.db
          .delete(siteManagedServiceBindings)
          .where(
            and(
              eq(siteManagedServiceBindings.siteId, siteId),
              eq(siteManagedServiceBindings.managedServiceId, extS3.id),
            ),
          );
      }
      return origTx(fn, ...rest);
    });

    await expectCpError(
      siteHa.configureSiteAvailability(siteId, { haTier: "active-active" }, actorId),
      "VALIDATION_ERROR",
      "active_active_requires_external_services",
    );
    expect(peerRec.calls.deletedServices).toEqual([serviceInstanceId]);
    const peerPorts = await dbClient.db
      .select()
      .from(hostUpstreamPorts)
      .where(and(eq(hostUpstreamPorts.hostId, peerHostId), eq(hostUpstreamPorts.workloadId, siteId)));
    expect(peerPorts).toEqual([]);
  });

  it("refuses cross-org decryption in resolveSiteBoundServiceEnv and guards ManagedSitesService.reassign", async () => {
    const otherOrgSvc = await managedServices.createManagedService({
      organizationId: otherOrgId,
      clusterId,
      kind: "mariadb-ha",
      mode: "external",
      name: "other-org-db",
      external: {
        endpointHost: "other-db.example.test",
        endpointPort: 3306,
        databaseName: "other_wp",
        username: "other_user",
        password: EXT_DB_SECRET,
      },
    });
    // Force a corrupted cross-org binding row directly in DB (simulating an unexpected DB state).
    await dbClient.db.insert(siteManagedServiceBindings).values({
      id: `smb_corrupt_${randomUUID().slice(0, 8)}`,
      siteId,
      managedServiceId: otherOrgSvc.id,
      organizationId: otherOrgId,
      envPrefix: "WP_EXTERNAL_DB",
      credentialVersion: 1,
    });
    const env = await managedServices.resolveSiteBoundServiceEnv(siteId);
    expect(env).toEqual({ envSecrets: {}, hasExternalDatabase: false, externalDbHost: null });

    // ManagedSitesService.reassign rejects sites with bound managed services or active-active tier.
    const managedSites = new ManagedSitesService(
      dbClient,
      makeConfig(),
      primaryRec.executor,
      undefined,
      fakeRouter,
    );
    await expectCpError(
      managedSites.reassign(siteId, otherOrgId, actorId, "idem-reassign-bindings"),
      "RESOURCE_LOCKED",
      "site_has_managed_service_bindings",
    );
    await dbClient.db.delete(siteManagedServiceBindings).where(eq(siteManagedServiceBindings.siteId, siteId));
    await dbClient.db.update(sites).set({ haTier: "active-active" }).where(eq(sites.id, siteId));
    await expectCpError(
      managedSites.reassign(siteId, otherOrgId, actorId, "idem-reassign-aa"),
      "RESOURCE_LOCKED",
      "active_active_site_cannot_reassign",
    );
  });

  it("injects bound external DB/S3/Valkey secrets transiently on OutboxWorkerService service.deploy and service.restart recreate", async () => {
    const extDb = await managedServices.createManagedService({
      organizationId: orgId,
      clusterId,
      kind: "mariadb-ha",
      mode: "external",
      name: "ow-ext-db",
      external: {
        endpointHost: "ow-db.example.test",
        endpointPort: 3306,
        databaseName: "ow_wp",
        username: "ow_user",
        password: EXT_DB_SECRET,
      },
    });
    const extS3 = await managedServices.createManagedService({
      organizationId: orgId,
      clusterId,
      kind: "s3-ha",
      mode: "external",
      name: "ow-ext-s3",
      external: {
        endpointHost: "ow-s3.example.test",
        endpointPort: 443,
        bucket: "ow-media",
        region: "eu-central-1",
        endpointUrl: "https://ow-s3.example.test",
        forcePathStyle: true,
        accessKeyId: EXT_S3_KEY,
        secretKey: EXT_S3_SECRET,
      },
    });
    const extValkey = await managedServices.createManagedService({
      organizationId: orgId,
      clusterId,
      kind: "valkey-ha",
      mode: "external",
      name: "ow-ext-vk",
      external: {
        endpointHost: "ow-vk.example.test",
        endpointPort: 6379,
        password: EXT_VALKEY_SECRET,
      },
    });
    await managedServices.bindToSite({ organizationId: orgId, siteId, managedServiceId: extDb.id });
    await managedServices.bindToSite({ organizationId: orgId, siteId, managedServiceId: extS3.id });
    await managedServices.bindToSite({ organizationId: orgId, siteId, managedServiceId: extValkey.id });

    // Record a succeeded site.provision so service.restart recreate path is allowed (no pending outbox row).
    await dbClient.db.insert(operations).values({
      id: `op_prov_done_${randomUUID().replace(/-/g, "").slice(0, 12)}`,
      organizationId: orgId,
      kind: "site.provision",
      status: "succeeded",
      resourceType: "site",
      resourceId: siteId,
      targetHostId: primaryHostId,
      lockKey: `site:${siteId}:prov-done`,
      idempotencyKey: `idem-prov-done-${randomUUID()}`,
      requestHash: "a".repeat(64),
      completedAt: new Date(),
    });

    const worker = new OutboxWorkerService(
      dbClient,
      primaryRec.executor,
      { isRuntimeAvailable: false } as unknown as HostAgentPort,
      makeConfig(),
      provisioner,
      {} as unknown as SiteDomainsApplier,
      {} as unknown as SiteFilesApplier,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      fakeRouter,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      managedServices,
    );

    // 1. service.deploy
    await enqueueOperationTransactional(dbClient.db as unknown as HostingPanelDatabase, {
      organizationId: orgId,
      kind: "service.deploy",
      resourceType: "service",
      resourceId: serviceInstanceId,
      targetHostId: primaryHostId,
      lockKey: `service:${serviceInstanceId}`,
      idempotencyKey: `idem-svc-deploy-${randomUUID()}`,
      requestHash: "b".repeat(64),
      outboxPayload: { serviceInstanceId, siteId, targetHostId: primaryHostId },
    });
    const deployRes = await worker.processPendingOnce(5);
    expect(deployRes.succeeded).toBe(1);
    expect(primaryRec.calls.deployedSpecs).toHaveLength(1);
    expect(primaryRec.calls.deployedSpecs[0]?.resolvedSecrets).toMatchObject({
      WORDPRESS_DB_PASSWORD: EXT_DB_SECRET,
      HP_S3_UPLOADS_SECRET: EXT_S3_SECRET,
      HP_VALKEY_PASSWORD: EXT_VALKEY_SECRET,
    });

    // 2. service.restart (live container, NOT recreate) passes bound external secrets transiently.
    primaryRec.calls.restartedCalls.length = 0;
    await enqueueOperationTransactional(dbClient.db as unknown as HostingPanelDatabase, {
      organizationId: orgId,
      kind: "service.restart",
      resourceType: "service",
      resourceId: serviceInstanceId,
      targetHostId: primaryHostId,
      lockKey: `service:${serviceInstanceId}`,
      idempotencyKey: `idem-svc-restart-live-${randomUUID()}`,
      requestHash: "d".repeat(64),
      outboxPayload: { serviceInstanceId, siteId, targetHostId: primaryHostId },
    });
    const liveRestartRes = await worker.processPendingOnce(5);
    expect(liveRestartRes.succeeded).toBe(1);
    expect(primaryRec.calls.deployedSpecs).toHaveLength(1);
    expect(primaryRec.calls.restartedCalls).toHaveLength(1);
    expect(primaryRec.calls.restartedCalls[0]?.secrets).toMatchObject({
      WORDPRESS_DB_PASSWORD: EXT_DB_SECRET,
      HP_S3_UPLOADS_SECRET: EXT_S3_SECRET,
      HP_VALKEY_PASSWORD: EXT_VALKEY_SECRET,
    });

    // 3. service.stop releases fencing lease before stopping the container.
    primaryRec.calls.events.length = 0;
    primaryRec.calls.releasedLeases.length = 0;
    await enqueueOperationTransactional(dbClient.db as unknown as HostingPanelDatabase, {
      organizationId: orgId,
      kind: "service.stop",
      resourceType: "service",
      resourceId: serviceInstanceId,
      targetHostId: primaryHostId,
      lockKey: `service:${serviceInstanceId}`,
      idempotencyKey: `idem-svc-stop-${randomUUID()}`,
      requestHash: "e".repeat(64),
      outboxPayload: { serviceInstanceId, siteId, targetHostId: primaryHostId },
    });
    const stopRes = await worker.processPendingOnce(5);
    expect(stopRes.succeeded).toBe(1);
    expect(primaryRec.calls.releasedLeases).toEqual([`site:${siteId}`]);
    const leaseIdx = primaryRec.calls.events.indexOf(`releaseFencingLease:site:${siteId}`);
    const stopIdx = primaryRec.calls.events.indexOf(`stopService:${serviceInstanceId}`);
    expect(leaseIdx).toBeGreaterThanOrEqual(0);
    expect(stopIdx).toBeGreaterThan(leaseIdx);

    // 4. service.restart recreate path (delete container first so restartService throws NOT_FOUND)
    await primaryRec.sim.deleteService(serviceInstanceId);
    await enqueueOperationTransactional(dbClient.db as unknown as HostingPanelDatabase, {
      organizationId: orgId,
      kind: "service.restart",
      resourceType: "service",
      resourceId: serviceInstanceId,
      targetHostId: primaryHostId,
      lockKey: `service:${serviceInstanceId}`,
      idempotencyKey: `idem-svc-restart-${randomUUID()}`,
      requestHash: "c".repeat(64),
      outboxPayload: { serviceInstanceId, siteId, targetHostId: primaryHostId },
    });
    const restartRes = await worker.processPendingOnce(5);
    expect(restartRes.succeeded).toBe(1);
    expect(primaryRec.calls.deployedSpecs).toHaveLength(2);
    expect(primaryRec.calls.deployedSpecs[1]?.resolvedSecrets).toMatchObject({
      WORDPRESS_DB_PASSWORD: EXT_DB_SECRET,
      HP_S3_UPLOADS_SECRET: EXT_S3_SECRET,
      HP_VALKEY_PASSWORD: EXT_VALKEY_SECRET,
    });

    // Zero secret persistence in DB tables.
    const dump = JSON.stringify(
      await Promise.all([
        dbClient.db.select().from(operations),
        dbClient.db.select().from(outboxEvents),
        dbClient.db.select().from(auditEvents),
      ]),
    );
    for (const secret of [EXT_DB_SECRET, EXT_S3_SECRET, EXT_VALKEY_SECRET]) {
      expect(dump).not.toContain(secret);
    }
  });

  it("persists secondary replica ports/IPs, degrades failing peers, and cleans up secondary replicas & fencing leases on AppStackRuntime stop/delete", async () => {
    const db = dbClient.db;
    const alloc = await db
      .select()
      .from(sites)
      .where(eq(sites.id, siteId))
      .then((rows) => rows[0]!.hostAllocationId);
    const nginxDigestImage = `nginxinc/nginx-unprivileged@sha256:${"a".repeat(64)}`;
    const makeRev = (targetStackId: string): NewAppStackRevision => {
      const revisionId = newAppEntityId("srev");
      const basePlan = {
        schemaVersion: 1 as const,
        stackId: targetStackId,
        organizationId: orgId,
        hostAllocationId: alloc,
        templateVersionId: "atv_ext_ha_1",
        revisionId,
        components: [
          {
            key: "web",
            image: nginxDigestImage,
            runAsUser: null,
            argv: null,
            environment: [],
            secretFiles: [],
            resources: { cpuMilli: 250, memoryBytes: "134217728" },
            expose: [8080],
            dependsOn: [],
            volumes: [],
            healthcheck: { kind: "tcp" as const, port: 8080, intervalSeconds: 10, timeoutSeconds: 3 },
          },
        ],
        volumes: [],
        ingress: [{ componentKey: "web", port: 8080 }],
      };
      const plan: ApprovedStackPlan = { ...basePlan, planHash: computeAppStackPlanHash(basePlan) };
      expect(ApprovedStackPlanSchema.safeParse(plan).success).toBe(true);
      return {
        revisionId,
        templateVersionId: "atv_ext_ha_1",
        plan,
        planHash: plan.planHash,
        componentKeys: ["web"],
        volumeKeys: [],
        cpuMilli: 250,
        memoryBytes: 134217728,
        parameters: [],
      };
    };

    await db
      .update(appTemplates)
      .set({ enabled: true, defaultVersionId: "atv_ext_ha_1" })
      .where(eq(appTemplates.id, "atpl_ext_ha"));
    const aaStackId = newAppEntityId("stk");
    const deployWrite = await createAppStackTransactional(db, {
      stackId: aaStackId,
      organizationId: orgId,
      hostAllocationId: alloc,
      templateVersionId: "atv_ext_ha_1",
      name: "ext-stack-aa",
      createdBy: null,
      idempotencyKey: `idem-aa-stk-${randomUUID()}`,
      requestHash: randomUUID().replace(/-/g, "").padEnd(64, "0"),
      deploy: makeRev(aaStackId),
    });
    await db.update(appStacks).set({ haTier: "active-active" }).where(eq(appStacks.id, aaStackId));
    await replaceWorkloadReplicas(db, {
      stackId: aaStackId,
      organizationId: orgId,
      replicas: [
        { hostId: primaryHostId, replicaIndex: 0, role: "active", status: "running", fencingEpoch: 1 },
        { hostId: peerHostId, replicaIndex: 1, role: "active", status: "running", fencingEpoch: 1 },
      ],
    });

    const wrapStackFake = () => {
      const fake = FakeStackExecutor.create();
      const recorded = {
        releasedLeases: [] as string[],
        stopped: [] as string[],
        removed: [] as string[],
        createFail: false,
      };
      const proxy = new Proxy(fake, {
        get(target, prop) {
          if (prop === "releaseFencingLease") {
            return async (workloadId: string) => {
              recorded.releasedLeases.push(workloadId);
              return { workloadId, released: true };
            };
          }
          if (prop === "stopAppStack") {
            return async (req: Parameters<FakeStackExecutor["stopAppStack"]>[0]) => {
              recorded.stopped.push(req.stackId);
              return target.stopAppStack(req);
            };
          }
          if (prop === "removeAppStack") {
            return async (req: Parameters<FakeStackExecutor["removeAppStack"]>[0]) => {
              recorded.removed.push(req.stackId);
              return target.removeAppStack(req);
            };
          }
          if (prop === "createAppStackComponents") {
            return async (req: Parameters<FakeStackExecutor["createAppStackComponents"]>[0]) => {
              if (recorded.createFail) throw new Error("peer create failed");
              return target.createAppStackComponents(req);
            };
          }
          const val = Reflect.get(target, prop, target);
          return typeof val === "function" ? val.bind(target) : val;
        },
      });
      return { proxy, recorded };
    };

    const primaryStack = wrapStackFake();
    const peerStack = wrapStackFake();
    const stackRouter = {
      getExecutorForAppStack: async () => ({
        hostId: primaryHostId,
        isRemote: true,
        executor: primaryStack.proxy,
      }),
      resolveHostExecutor: async (hostId: string) => ({
        hostId,
        isRemote: true,
        executor: hostId === peerHostId ? peerStack.proxy : primaryStack.proxy,
      }),
    } as unknown as NodeRouterService;

    const stackConfig = { ...makeConfig(), runtimeBackend: "local-simulator" } as ControlPlaneRuntimeConfig;
    const rt = new AppStackRuntime(
      dbClient,
      primaryStack.proxy,
      stackConfig,
      { now: () => Date.now(), sleep: async () => undefined },
      undefined,
      undefined,
      stackRouter,
      undefined,
      undefined,
      managedServices,
    );

    const runWrite = async (write: Awaited<ReturnType<typeof createAppStackTransactional>>) => {
      const op = write.operation!;
      await transitionOperation(db, op.id, "processing");
      await rt.apply(op, {
        operationId: op.id,
        stackId: write.stack.id,
        deploymentId: write.deployment!.id,
        revisionId: write.deployment!.revisionId,
      });
    };

    // Deploy persists secondary replica wireguardIp and publishedPort before settle.
    await runWrite(deployWrite);
    const afterDeployReplicas = await listWorkloadReplicas(db, { stackId: aaStackId, organizationId: orgId });
    const secondary = afterDeployReplicas.find((r) => r.hostId === peerHostId);
    expect(secondary?.wireguardIp).toBe("10.220.0.20");
    expect(secondary?.publishedPort).toBeGreaterThan(0);

    // Stop releases fencing lease on primary + peer and stops peer app stack.
    const stopWrite = await enqueueAppStackOperationTransactional(db, {
      organizationId: orgId,
      stackId: aaStackId,
      kind: "stack.stop",
      requestedByUserId: null,
      idempotencyKey: `idem-aa-stop-${randomUUID()}`,
      requestHash: randomUUID().replace(/-/g, "").padEnd(64, "0"),
      revision: null,
      destroyData: false,
    });
    await runWrite(stopWrite);
    expect(primaryStack.recorded.releasedLeases).toContain(`stack:${aaStackId}`);
    expect(peerStack.recorded.releasedLeases).toContain(`stack:${aaStackId}`);
    expect(peerStack.recorded.stopped).toContain(aaStackId);

    // Delete releases fencing lease on primary + peer, removes peer app stack, and releases peer upstream ports.
    const delWrite = await enqueueAppStackOperationTransactional(db, {
      organizationId: orgId,
      stackId: aaStackId,
      kind: "stack.delete",
      requestedByUserId: null,
      idempotencyKey: `idem-aa-del-${randomUUID()}`,
      requestHash: randomUUID().replace(/-/g, "").padEnd(64, "0"),
      revision: null,
      destroyData: false,
    });
    await runWrite(delWrite);
    expect(peerStack.recorded.removed).toContain(aaStackId);
    const remainingPeerPorts = await db
      .select()
      .from(hostUpstreamPorts)
      .where(and(eq(hostUpstreamPorts.hostId, peerHostId), eq(hostUpstreamPorts.workloadId, aaStackId)));
    expect(remainingPeerPorts).toEqual([]);

    // Re-create stack for degraded-peer rollout test.
    const failStackId = newAppEntityId("stk");
    const failWrite = await createAppStackTransactional(db, {
      stackId: failStackId,
      organizationId: orgId,
      hostAllocationId: alloc,
      templateVersionId: "atv_ext_ha_1",
      name: "ext-stack-fail",
      createdBy: null,
      idempotencyKey: `idem-fail-stk-${randomUUID()}`,
      requestHash: randomUUID().replace(/-/g, "").padEnd(64, "0"),
      deploy: makeRev(failStackId),
    });
    await db.update(appStacks).set({ haTier: "active-active" }).where(eq(appStacks.id, failStackId));
    await replaceWorkloadReplicas(db, {
      stackId: failStackId,
      organizationId: orgId,
      replicas: [
        { hostId: primaryHostId, replicaIndex: 0, role: "active", status: "running", fencingEpoch: 1 },
        { hostId: peerHostId, replicaIndex: 1, role: "active", status: "running", fencingEpoch: 1 },
      ],
    });
    peerStack.recorded.createFail = true;
    await runWrite(failWrite);
    const failReplicas = await listWorkloadReplicas(db, { stackId: failStackId, organizationId: orgId });
    expect(failReplicas.find((r) => r.hostId === peerHostId)?.status).toBe("degraded");
    const failPeerPorts = await db
      .select()
      .from(hostUpstreamPorts)
      .where(and(eq(hostUpstreamPorts.hostId, peerHostId), eq(hostUpstreamPorts.workloadId, failStackId)));
    expect(failPeerPorts).toEqual([]);
  });
});
