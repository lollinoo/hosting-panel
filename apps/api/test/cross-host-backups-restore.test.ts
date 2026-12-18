import { createHash, generateKeyPairSync, randomUUID } from "node:crypto";
import {
  PLATFORM_OPS_ORG_ID,
  type ApiErrorEnvelope,
  type BackupJobStatus,
  type BackupsIpcRequest,
  type SharedReadinessReport,
} from "@hosting-panel/contracts";
import {
  DEFAULT_CLUSTER_ID,
  DEFAULT_FAULT_DOMAIN_ID,
  allocateHostTransactional,
  and,
  appStacks,
  auditEvents,
  backupSettings,
  backupTargets,
  createAppTemplate,
  createDatabaseClient,
  domains,
  enqueueOperationTransactional,
  eq,
  findSiteHostInfo,
  getPolicy,
  getTenantBackupKeyByVersion,
  hostAllocations,
  hosts,
  insertLocalTarget,
  insertS3Target,
  insertSiteBackup,
  insertSiteBackupCopies,
  listSiteBackupCopies,
  moveSiteToOrganizationTransactional,
  operations,
  organizations,
  outboxEvents,
  rotateTenantBackupKey,
  serviceInstances,
  setPolicyTargets,
  settleSiteBackupCopy,
  siteBackupCopies,
  siteBackups,
  sites,
  tlsCertificates,
  tlsCertificateVersions,
  tlsPublishState,
  upsertBackupSettings,
  type DatabaseClient,
} from "@hosting-panel/database";
import {
  InMemoryDockerSimulatorAdapter,
  SimulatedSharedS3Store,
} from "@hosting-panel/docker-executor";
import type { DockerExecutorPort } from "@hosting-panel/executor-contracts";
import { InMemoryHostSimulatorAdapter } from "@hosting-panel/host-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { totpCodeAt } from "../src/auth/totp.js";
import { ensurePlatformOpsOrg } from "../src/backups/backup-scheduler.service.js";
import { SiteBackupsApplier } from "../src/backups/site-backups-applier.js";
import { SITE_BACKUP_PRUNE_STEPS } from "../src/backups/site-backups.service.js";
import { createServerAdmin, setupInstallation } from "../src/cli/accounts.js";
import { ControlPlaneError } from "../src/common/control-plane.error.js";
import { TenantBackupKeysService } from "../src/ha/tenant-backup-keys.service.js";
import { createControlPlaneApp, type ControlPlaneAppHandle } from "../src/index.js";
import { CONTROL_PLANE_CONFIG_TOKEN, type ControlPlaneRuntimeConfig } from "../src/tokens.js";
import { skipPasswordChange } from "./fixtures/password-change.js";

const MASTER_KEY = Buffer.alloc(32, 17);
const PASSWORD = "correct horse battery";
const S3_CANARY_SECRET = "canary-cross-host-s3-secret-DO-NOT-LEAK-99";
const SETUP = {
  installationName: "Cross-Host Backup Test",
  hostHostname: "panel-cp.test",
  hostIpv4: "10.0.0.1",
};

const S3_TARGET_CONFIG = {
  name: "Shared Offsite S3",
  endpoint: "https://s3.cross-host.example.test",
  region: "eu-central-1",
  bucket: "shared-cross-host-bucket",
  prefix: "panel",
  accessKeyId: "AKIACROSSHOST0001",
  secretAccessKey: S3_CANARY_SECRET,
  customerSelectable: true,
};

function makeSitePayload(
  suffix: string,
  extra?: Partial<{
    readonly name: string;
    readonly domain: string;
    readonly hostId: string;
  }>,
) {
  const safe = suffix.toLowerCase().replace(/[^a-z0-9-]+/g, "-");
  return {
    name: extra?.name ?? `Site ${suffix}`,
    domain: extra?.domain ?? `site-${safe}.example.test`,
    includeWww: false,
    title: `Site ${suffix} Title`,
    adminUser: "admin",
    adminEmail: `admin-${safe}@example.test`,
    adminPassword: "StrongPassword!1234",
    ...(extra?.hostId ? { hostId: extra.hostId } : {}),
  };
}

function createTunnelBackedSimulator(
  sim: InMemoryDockerSimulatorAdapter,
  isConnected: () => boolean,
  onBackupsCall?: (req: BackupsIpcRequest) => Promise<void> | void,
): DockerExecutorPort {
  return new Proxy<DockerExecutorPort>(sim, {
    get(target, prop) {
      if (prop === "isRuntimeAvailable") {
        return isConnected();
      }
      if (prop === "backups") {
        return async (req: BackupsIpcRequest) => {
          if (onBackupsCall) {
            await onBackupsCall(req);
          }
          return target.backups(req);
        };
      }
      const value = Reflect.get(target, prop, target) as unknown;
      if (typeof value === "function") {
        return (...args: unknown[]) =>
          (value as (...fnArgs: unknown[]) => unknown).apply(target, args);
      }
      return value;
    },
  });
}

describe("M1-B Wave 2B — Per-Tenant Backup Keys, Cross-Host Site Restore, Remote S3 Target Test & Stack Router Helpers", () => {
  let dbClient: DatabaseClient;
  let app: ControlPlaneAppHandle;
  let sharedS3: SimulatedSharedS3Store;
  let localSim: InMemoryDockerSimulatorAdapter;
  let hostASim: InMemoryDockerSimulatorAdapter;
  let hostBSim: InMemoryDockerSimulatorAdapter;
  let hostAId: string;
  let hostBId: string;
  let localHostId: string;
  let installationId: string;
  let adminToken: string;
  let actorAdminId: string;
  let orgAId: string;
  let orgAToken: string;
  let orgBId: string;
  let s3TargetId: string;
  let disconnectHostA: (() => void) | null = null;
  let disconnectHostB: (() => void) | null = null;
  let hostABackupsCalls: BackupsIpcRequest[];
  let hostBBackupsCalls: BackupsIpcRequest[];
  let localBackupsCalls: BackupsIpcRequest[];
  let onHostABackupsCall: ((req: BackupsIpcRequest) => Promise<void> | void) | null = null;

  async function login(email: string, password: string, totpSecret?: string): Promise<string> {
    const res = await fetch(`${app.baseUrl!}/v1/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        email,
        password,
        ...(totpSecret
          ? { totpCode: totpCodeAt(totpSecret, Math.floor(Date.now() / 30_000)) }
          : {}),
      }),
    });
    expect(res.status).toBe(200);
    const json = (await res.json()) as { data: { accessToken: string } };
    return json.data.accessToken;
  }

  async function apiCall<T = unknown>(
    method: string,
    urlPath: string,
    options: {
      readonly token: string;
      readonly body?: unknown;
      readonly idempotencyKey?: string;
    },
  ): Promise<{ status: number; body: T; raw: string }> {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${options.token}`,
    };
    if (options.body !== undefined) {
      headers["Content-Type"] = "application/json";
    }
    if (options.idempotencyKey) {
      headers["Idempotency-Key"] = options.idempotencyKey;
    }
    const res = await fetch(`${app.baseUrl!}${urlPath}`, {
      method,
      headers,
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
    });
    const raw = await res.text();
    return {
      status: res.status,
      raw,
      body: (raw ? (JSON.parse(raw) as unknown) : {}) as T,
    };
  }

  async function drainOutbox(): Promise<void> {
    for (let i = 0; i < 20; i += 1) {
      const res = await app.outboxWorker.processPendingOnce();
      if (res.claimed === 0) {
        return;
      }
    }
    throw new Error("Outbox did not drain within 20 passes");
  }

  async function insertRemoteHost(opts: {
    readonly id: string;
    readonly hostname: string;
    readonly ipv4Address: string;
    readonly status?: "ready" | "maintenance" | "provisioning" | "drained" | "offline";
    readonly enrollmentStatus?: "pending" | "enrolled" | "revoked";
    readonly nodeRoles?: ("control-plane" | "worker" | "edge" | "data")[];
    readonly hostingMode?: "dedicated" | "shared";
    readonly sharedReadinessSnapshot?: SharedReadinessReport | null;
  }): Promise<string> {
    await dbClient.db.insert(hosts).values({
      id: opts.id,
      platformInstallationId: installationId,
      clusterId: DEFAULT_CLUSTER_ID,
      faultDomainId: DEFAULT_FAULT_DOMAIN_ID,
      nodePoolId: null,
      name: opts.hostname,
      hostname: opts.hostname,
      ipv4Address: opts.ipv4Address,
      hostingMode: opts.hostingMode ?? "dedicated",
      status: opts.status ?? "ready",
      transportMode: "remote-outbound",
      enrollmentStatus: opts.enrollmentStatus ?? "enrolled",
      nodeRoles: opts.nodeRoles ?? ["worker"],
      securityReviewed: opts.hostingMode === "shared",
      sharedApproved: opts.hostingMode === "shared",
      sharedReadinessSnapshot: opts.sharedReadinessSnapshot ?? null,
      totalCpuMilli: 8_000,
      totalMemoryBytes: "17179869184",
      totalStorageBytes: "214748364800",
    });
    return opts.id;
  }

  function connectTunnel(hostId: string): () => void {
    return app.nodeTunnelHub.registerStream(
      hostId,
      "docker-executor",
      () => undefined,
      () => undefined,
    );
  }

  async function createSiteOnHost(
    suffix: string,
    hostId: string,
  ): Promise<{ readonly siteId: string; readonly siteName: string; readonly serviceInstanceId: string }> {
    const payload = makeSitePayload(suffix, { hostId });
    const created = await apiCall<{ data: { siteId: string; operationId: string } }>(
      "POST",
      "/v1/admin/sites",
      {
        token: adminToken,
        body: { ...payload, ownerOrganizationId: orgAId },
        idempotencyKey: `create-site-${suffix}-${randomUUID()}`,
      },
    );
    expect(created.status, created.raw).toBe(202);
    await drainOutbox();

    const [op] = await dbClient.db
      .select()
      .from(operations)
      .where(eq(operations.id, created.body.data.operationId));
    expect(op?.status).toBe("succeeded");

    const [svc] = await dbClient.db
      .select({ id: serviceInstances.id })
      .from(serviceInstances)
      .where(eq(serviceInstances.siteId, created.body.data.siteId))
      .limit(1);
    expect(svc).toBeDefined();

    return {
      siteId: created.body.data.siteId,
      siteName: payload.name,
      serviceInstanceId: svc!.id,
    };
  }

  async function runSiteBackup(
    siteId: string,
    targetId?: string,
  ): Promise<{ readonly backupId: string; readonly operationId: string }> {
    const res = await apiCall<{ data: { siteId: string; backupId: string; operationId: string } }>(
      "POST",
      `/v1/admin/backups/sites/${siteId}/run`,
      {
        token: adminToken,
        body: targetId ? { targetId } : {},
        idempotencyKey: `run-bkp-${siteId}-${randomUUID()}`,
      },
    );
    expect(res.status, res.raw).toBe(202);
    await drainOutbox();

    const [op] = await dbClient.db
      .select()
      .from(operations)
      .where(eq(operations.id, res.body.data.operationId));
    expect(op?.status).toBe("succeeded");

    return {
      backupId: res.body.data.backupId,
      operationId: res.body.data.operationId,
    };
  }

  beforeEach(async () => {
    hostABackupsCalls = [];
    hostBBackupsCalls = [];
    localBackupsCalls = [];
    onHostABackupsCall = null;
    disconnectHostA = null;
    disconnectHostB = null;

    dbClient = createDatabaseClient({ mode: "pglite" });
    await dbClient.migrate();
    const setup = await setupInstallation(dbClient.db, SETUP);
    localHostId = setup.hostId;
    installationId = setup.installationId;

    const admin = await createServerAdmin(dbClient.db, MASTER_KEY, {
      email: "admin@cross-host.test",
      name: "Admin",
      password: PASSWORD,
    });
    actorAdminId = admin.userId;

    sharedS3 = new SimulatedSharedS3Store();
    localSim = new InMemoryDockerSimulatorAdapter({
      sharedS3Store: sharedS3,
      hostBackupKey: "local-cp-host-backup-key-0000000000000001",
    });
    hostASim = new InMemoryDockerSimulatorAdapter({
      sharedS3Store: sharedS3,
      hostBackupKey: "worker-a-host-backup-key-aaaaaaaaaaaaaaaa",
    });
    hostBSim = new InMemoryDockerSimulatorAdapter({
      sharedS3Store: sharedS3,
      hostBackupKey: "worker-b-host-backup-key-bbbbbbbbbbbbbbbb",
    });

    const localProxy = new Proxy<DockerExecutorPort>(localSim, {
      get(target, prop) {
        if (prop === "backups") {
          return async (req: BackupsIpcRequest) => {
            localBackupsCalls.push(JSON.parse(JSON.stringify(req)) as BackupsIpcRequest);
            return target.backups(req);
          };
        }
        const value = Reflect.get(target, prop, target) as unknown;
        if (typeof value === "function") {
          return (...args: unknown[]) =>
            (value as (...fnArgs: unknown[]) => unknown).apply(target, args);
        }
        return value;
      },
    });

    app = await createControlPlaneApp({
      listen: true,
      host: "127.0.0.1",
      port: 0,
      databaseClient: dbClient,
      secretsMasterKey: MASTER_KEY,
      jwtSigningKeyPem: generateKeyPairSync("rsa", { modulusLength: 2048 })
        .privateKey.export({ type: "pkcs8", format: "pem" })
        .toString(),
      runtimeBackend: "linux-systemd",
      dockerExecutor: localProxy,
      hostAgent: new InMemoryHostSimulatorAdapter(),
      autoProcessOutbox: false,
      outboxPollIntervalMs: null,
      driftReconcileIntervalMs: null,
      domainReconcileIntervalMs: null,
      mailRelayRetryIntervalMs: null,
      tlsConvergeIntervalMs: null,
      notificationsIntervalMs: null,
      appTaskScheduleIntervalMs: null,
      terminalSweepIntervalMs: null,
      recoverUnknownOnStart: false,
    });

    adminToken = await login("admin@cross-host.test", PASSWORD, admin.totpSecretBase32);

    const createdA = await apiCall<{
      data: { organizationId: string; temporaryPassword: string };
    }>("POST", "/v1/admin/customer-account", {
      token: adminToken,
      body: {
        organizationName: "Alpha Tenant",
        ownerEmail: "alpha@cross-host.test",
        ownerName: "Alpha Owner",
      },
    });
    expect(createdA.status, createdA.raw).toBe(201);
    orgAId = createdA.body.data.organizationId;
    await skipPasswordChange(dbClient.db, "alpha@cross-host.test");
    orgAToken = await login("alpha@cross-host.test", createdA.body.data.temporaryPassword);

    orgBId = `org_beta_${randomUUID().replace(/-/g, "").slice(0, 8)}`;
    await dbClient.db.insert(organizations).values({
      id: orgBId,
      platformInstallationId: installationId,
      name: "Beta Tenant",
      slug: `beta-tenant-${orgBId.slice(-6)}`,
      status: "active",
    });

    hostAId = await insertRemoteHost({
      id: "host_worker_a",
      hostname: "worker-a.cross-host.test",
      ipv4Address: "10.0.20.11",
    });
    hostBId = await insertRemoteHost({
      id: "host_worker_b",
      hostname: "worker-b.cross-host.test",
      ipv4Address: "10.0.20.12",
    });

    const cachedProxies = new Map<string, DockerExecutorPort>();
    const remoteSims = new Map<string, InMemoryDockerSimulatorAdapter>([
      [hostAId, hostASim],
      [hostBId, hostBSim],
    ]);
    const originalGetExecutor = app.nodeRouter.getExecutorForHost.bind(app.nodeRouter);
    vi.spyOn(app.nodeRouter, "getExecutorForHost").mockImplementation(async (hostId: string) => {
      const sim = remoteSims.get(hostId);
      if (sim) {
        await originalGetExecutor(hostId);
        let proxy = cachedProxies.get(hostId);
        if (!proxy) {
          proxy = createTunnelBackedSimulator(
            sim,
            () => app.nodeTunnelHub.isConnected(hostId, "docker-executor"),
            async (req) => {
              const cloned = JSON.parse(JSON.stringify(req)) as BackupsIpcRequest;
              if (hostId === hostAId) {
                hostABackupsCalls.push(cloned);
                if (onHostABackupsCall) {
                  await onHostABackupsCall(cloned);
                }
              } else if (hostId === hostBId) {
                hostBBackupsCalls.push(cloned);
              }
            },
          );
          cachedProxies.set(hostId, proxy);
        }
        return proxy;
      }
      return originalGetExecutor(hostId);
    });

    disconnectHostA = connectTunnel(hostAId);
    disconnectHostB = connectTunnel(hostBId);

    // Seed shared S3 backup target and make it the default site policy target.
    const insertedS3 = await insertS3Target(dbClient.db, MASTER_KEY, {
      ...S3_TARGET_CONFIG,
      actorId: actorAdminId,
    });
    s3TargetId = insertedS3.id;
    const defaultPolicy = await getPolicy(dbClient.db, "default_site");
    await setPolicyTargets(dbClient.db, defaultPolicy.id, [s3TargetId]);
  });

  afterEach(async () => {
    disconnectHostA?.();
    disconnectHostB?.();
    vi.restoreAllMocks();
    await app.close();
    await dbClient.close();
  });

  describe("1. NodeRouterService stack helpers & TenantBackupKeysService helpers", () => {
    it("resolveAppStackHost and getExecutorForAppStack route local/remote stacks and enforce tunnel availability", async () => {
      expect(await app.nodeRouter.resolveAppStackHost("stk_nonexistent")).toBeNull();
      const missingRes = await app.nodeRouter.getExecutorForAppStack("stk_nonexistent");
      expect(missingRes.hostId).toBeNull();
      expect(missingRes.isRemote).toBe(false);

      const allocRemote = await allocateHostTransactional(dbClient.db, {
        hostId: hostAId,
        organizationId: orgAId,
        hostingMode: "dedicated",
      });
      const tpl = await createAppTemplate(dbClient.db, {
        slug: "router-test-app",
        name: "Router Test App",
        description: null,
        category: "web",
        createdBy: null,
        firstVersion: {
          source: "router test",
          specVersion: 1,
          compiledSchema: {},
          specHash: createHash("sha256").update("router-test-app").digest("hex"),
        },
      });
      const stackId = `stk_${randomUUID().replace(/-/g, "").slice(0, 24)}`;
      await dbClient.db.insert(appStacks).values({
        id: stackId,
        organizationId: orgAId,
        hostAllocationId: allocRemote.allocation.id,
        templateId: tpl.template.id,
        templateVersionId: tpl.version.id,
        name: "Remote Stack",
        status: "running",
      });

      const hostInfo = await app.nodeRouter.resolveAppStackHost(stackId);
      expect(hostInfo).toMatchObject({
        stackId,
        hostId: hostAId,
        transportMode: "remote-outbound",
      });

      const onlineExec = await app.nodeRouter.getExecutorForAppStack(stackId);
      expect(onlineExec.hostId).toBe(hostAId);
      expect(onlineExec.isRemote).toBe(true);
      expect(onlineExec.executor.isRuntimeAvailable).toBe(true);

      // Disconnect Host A -> requireAvailable defaults to true -> NODE_TUNNEL_OFFLINE
      disconnectHostA?.();
      disconnectHostA = null;
      await expect(app.nodeRouter.getExecutorForAppStack(stackId)).rejects.toSatisfy(
        (err: unknown) => err instanceof ControlPlaneError && err.code === "NODE_TUNNEL_OFFLINE",
      );

      // With requireAvailable: false -> still resolves remote adapter (never falls back to local)
      const offlineAllowed = await app.nodeRouter.getExecutorForAppStack(stackId, {
        requireAvailable: false,
      });
      expect(offlineAllowed.hostId).toBe(hostAId);
      expect(offlineAllowed.isRemote).toBe(true);
      expect(offlineAllowed.executor.isRuntimeAvailable).toBe(false);
    });

    it("TenantBackupKeysService ensures once without audit spam and resolves rotated/deleted-org key versions cleanly", async () => {
      const keysService = app.nestApp.get(TenantBackupKeysService);

      const first = await keysService.ensureAndResolveLatestTenantBackupKey(orgAId);
      expect(first.organizationId).toBe(orgAId);
      expect(first.keyVersion).toBe(1);
      expect(first.backupKey.length).toBeGreaterThanOrEqual(32);

      // Second call returns same v1 key without adding a duplicate audit row
      const second = await keysService.ensureAndResolveLatestTenantBackupKey(orgAId);
      expect(second.keyVersion).toBe(1);
      expect(second.backupKey).toBe(first.backupKey);

      const ensureAudits = (
        await dbClient.db
          .select()
          .from(auditEvents)
          .where(eq(auditEvents.action, "tenant_backup_key.ensure"))
      ).filter((e) => e.organizationId === orgAId);
      expect(ensureAudits).toHaveLength(1);
      expect(JSON.stringify(ensureAudits)).not.toContain(first.backupKey);

      // Rotate to v2 -> latest returns v2, by-version still resolves v1
      await rotateTenantBackupKey(dbClient.db, {
        organizationId: orgAId,
        masterKey: MASTER_KEY,
      });
      const latest = await keysService.ensureAndResolveLatestTenantBackupKey(orgAId);
      expect(latest.keyVersion).toBe(2);
      expect(latest.backupKey).not.toBe(first.backupKey);

      const v1 = await keysService.resolveDecryptedTenantBackupKeyByVersion(orgAId, 1);
      expect(v1.backupKey).toBe(first.backupKey);

      // Missing version throws NOT_FOUND without echoing any secret
      await expect(
        keysService.resolveDecryptedTenantBackupKeyByVersion(orgAId, 99),
      ).rejects.toSatisfy(
        (err: unknown) =>
          err instanceof ControlPlaneError &&
          err.code === "NOT_FOUND" &&
          !err.message.includes(first.backupKey) &&
          !err.message.includes(latest.backupKey),
      );

      // Soft-delete orgB after ensuring its key -> refused unless allowDeletedOrganization: true
      const orgBKey = await keysService.ensureAndResolveLatestTenantBackupKey(orgBId);
      await dbClient.db
        .update(organizations)
        .set({ deletedAt: new Date() })
        .where(eq(organizations.id, orgBId));

      await expect(
        keysService.resolveDecryptedTenantBackupKeyByVersion(orgBId, 1),
      ).rejects.toSatisfy(
        (err: unknown) => err instanceof ControlPlaneError && err.code === "NOT_FOUND",
      );

      const allowed = await keysService.resolveDecryptedTenantBackupKeyByVersion(orgBId, 1, {
        allowDeletedOrganization: true,
      });
      expect(allowed.backupKey).toBe(orgBKey.backupKey);
    });

    it("SiteBackupsApplier.resolveTenantKeyForCopy fails closed when tenantBackupKeys is unavailable on tenant-keyed copies and returns null for legacy copies", async () => {
      const config = app.nestApp.get<ControlPlaneRuntimeConfig>(CONTROL_PLANE_CONFIG_TOKEN);
      const unwiredApplier = new SiteBackupsApplier(
        dbClient,
        localSim,
        config,
        undefined,
        app.nodeRouter,
        undefined,
      );

      // Legacy copy (both metadata columns null) -> returns null (uses host key)
      await expect(
        unwiredApplier.resolveTenantKeyForCopy({
          backupKeyVersion: null,
          backupKeyOrganizationId: null,
        }),
      ).resolves.toBeNull();

      // Tenant-keyed copy when TenantBackupKeysService is not wired -> MUST fail closed!
      await expect(
        unwiredApplier.resolveTenantKeyForCopy({
          backupKeyVersion: 1,
          backupKeyOrganizationId: orgAId,
        }),
      ).rejects.toSatisfy(
        (err: unknown) =>
          err instanceof ControlPlaneError &&
          err.code === "INTERNAL_ERROR" &&
          err.details.some((d) => d.reason === "key_file_missing"),
      );
    });
  });

  describe("2. Per-tenant encrypted S3 site backup on Host A", () => {
    it("persists (backupKeyVersion: 1, backupKeyOrganizationId: orgId) BEFORE executor dispatch, writes to tenants/<orgId>/v1/sites/<siteId>, and never leaks backupKeyOverride", async () => {
      const { siteId } = await createSiteOnHost("tenant-key-a", hostAId);

      let copyMetadataBeforeStart:
        | { backupKeyVersion: number | null; backupKeyOrganizationId: string | null }
        | null = null;
      onHostABackupsCall = async (req) => {
        if (req.action === "start") {
          const [copyRow] = await dbClient.db
            .select({
              backupKeyVersion: siteBackupCopies.backupKeyVersion,
              backupKeyOrganizationId: siteBackupCopies.backupKeyOrganizationId,
            })
            .from(siteBackupCopies)
            .where(eq(siteBackupCopies.jobId, req.jobId))
            .limit(1);
          copyMetadataBeforeStart = copyRow ?? null;
        }
      };

      const { backupId } = await runSiteBackup(siteId);

      // Crash-recovery rule: metadata was persisted BEFORE executor.backups({ action: "start" }) ran!
      expect(copyMetadataBeforeStart).toEqual({
        backupKeyVersion: 1,
        backupKeyOrganizationId: orgAId,
      });

      const keyRecord = await getTenantBackupKeyByVersion(dbClient.db, {
        organizationId: orgAId,
        keyVersion: 1,
        masterKey: MASTER_KEY,
      });
      expect(keyRecord).not.toBeNull();
      const tenantSecret = keyRecord!.backupKey;

      // Verify executor received backupKeyOverride + repoKeyScope
      const startReq = hostABackupsCalls.find(
        (c): c is Extract<BackupsIpcRequest, { action: "start" }> => c.action === "start",
      );
      expect(startReq).toBeDefined();
      expect(startReq?.backupKeyOverride).toBe(tenantSecret);
      expect(startReq?.repoKeyScope).toEqual({ organizationId: orgAId, keyVersion: 1 });

      // Verify repository path in shared S3 store uses versioned tenant prefix
      const expectedRepoKey = `s3:${S3_TARGET_CONFIG.endpoint}/${S3_TARGET_CONFIG.bucket}/${S3_TARGET_CONFIG.prefix}|tenants/${orgAId}/v1/sites/${siteId}`;
      const repoState = sharedS3.repositories.get(expectedRepoKey);
      expect(repoState).toBeDefined();
      expect(repoState!.snapshots.size).toBe(1);

      // Verify backupKeyOverride NEVER leaks in outbox, audit logs, or customer/admin DTOs
      const outboxDump = JSON.stringify(await dbClient.db.select().from(outboxEvents));
      const auditDump = JSON.stringify(await dbClient.db.select().from(auditEvents));
      const customerBackups = await apiCall(
        "GET",
        `/v1/organizations/${orgAId}/managed-sites/${siteId}/backups`,
        { token: orgAToken },
      );
      const adminBackups = await apiCall("GET", "/v1/admin/backups/sites", {
        token: adminToken,
      });
      expect(customerBackups.status).toBe(200);
      expect(adminBackups.status).toBe(200);

      for (const blob of [outboxDump, auditDump, customerBackups.raw, adminBackups.raw]) {
        expect(blob).not.toContain(tenantSecret);
        expect(blob).not.toContain(S3_CANARY_SECRET);
        expect(blob).not.toContain("backupKeyOverride");
      }

      // Download archive of the tenant-keyed copy also passes backupKeyOverride + repoKeyScope
      hostABackupsCalls.length = 0;
      const dlRes = await apiCall<{ data: { operationId: string } }>(
        "POST",
        `/v1/organizations/${orgAId}/managed-sites/${siteId}/backups/${backupId}/download`,
        {
          token: orgAToken,
          body: {},
          idempotencyKey: `dl-${backupId}`,
        },
      );
      expect(dlRes.status, dlRes.raw).toBe(202);
      await drainOutbox();
      const archiveReq = hostABackupsCalls.find(
        (c): c is Extract<BackupsIpcRequest, { action: "archive" }> => c.action === "archive",
      );
      expect(archiveReq?.backupKeyOverride).toBe(tenantSecret);
      expect(archiveReq?.repoKeyScope).toEqual({ organizationId: orgAId, keyVersion: 1 });
    });
  });

  describe("3. Legacy null-key coexistence, key rotation (v1 + v2), reassignment & orphan deleted-site prune", () => {
    it("restores legacy null-key copies and prunes legacy, v1, v2, and reassigned-org copies in separate forget groups (including orphan deleted-site prune)", async () => {
      const { siteId, siteName, serviceInstanceId } = await createSiteOnHost("mixed-keys", hostAId);

      // 1) Seed a legacy (null-key) backup copy encrypted under Host A's host key (no override / no repoKeyScope)
      const legacyOpId = `op_${randomUUID().replace(/-/g, "")}`;
      const legacyStart = await hostASim.backups({
        action: "start",
        jobId: legacyOpId,
        siteId,
        serviceInstanceId,
        siteType: "wordpress",
        target: {
          endpoint: S3_TARGET_CONFIG.endpoint,
          region: S3_TARGET_CONFIG.region,
          bucket: S3_TARGET_CONFIG.bucket,
          prefix: S3_TARGET_CONFIG.prefix,
          accessKeyId: S3_TARGET_CONFIG.accessKeyId,
          secretAccessKey: S3_TARGET_CONFIG.secretAccessKey,
        },
      });
      const legacyDone =
        legacyStart.state === "running"
          ? await hostASim.backups({ action: "status", jobId: legacyOpId })
          : legacyStart;
      expect(legacyDone.state).toBe("succeeded");
      const legacySnapshotId = legacyDone.snapshot!.snapshotId;
      const legacyBkp = await insertSiteBackup(dbClient.db, {
        siteId,
        kind: "nightly",
        status: "running",
        operationId: null,
        startedAt: new Date("2025-01-01T02:00:00Z"),
      });
      await insertSiteBackupCopies(dbClient.db, legacyBkp.id, legacyOpId, [
        { targetId: s3TargetId, priority: 1, required: true },
      ]);
      const [legacyCopyRow] = (await listSiteBackupCopies(dbClient.db, [legacyBkp.id])).get(legacyBkp.id)!;
      await settleSiteBackupCopy(dbClient.db, legacyCopyRow!.id, {
        status: "succeeded",
        snapshotId: legacySnapshotId,
        sizeBytes: 4096,
      });
      await dbClient.db
        .update(siteBackups)
        .set({ status: "succeeded", snapshotId: legacySnapshotId, sizeBytes: 4096, finishedAt: new Date("2025-01-01T02:01:00Z") })
        .where(eq(siteBackups.id, legacyBkp.id));

      // Verify legacy null-key copy restores cleanly on Host A without backupKeyOverride / repoKeyScope
      hostABackupsCalls.length = 0;
      const restoreLegacy = await apiCall<{ data: { operationId: string } }>(
        "POST",
        `/v1/organizations/${orgAId}/managed-sites/${siteId}/backups/${legacyBkp.id}/restore`,
        {
          token: orgAToken,
          body: { confirmName: siteName },
          idempotencyKey: `restore-legacy-${randomUUID()}`,
        },
      );
      expect(restoreLegacy.status, restoreLegacy.raw).toBe(202);
      await drainOutbox();
      const [legacyRestoreOp] = await dbClient.db
        .select()
        .from(operations)
        .where(eq(operations.id, restoreLegacy.body.data.operationId));
      expect(legacyRestoreOp?.status).toBe("succeeded");
      const legacyRestoreCall = hostABackupsCalls.find(
        (c): c is Extract<BackupsIpcRequest, { action: "restore" }> => c.action === "restore",
      );
      expect(legacyRestoreCall).toBeDefined();
      expect(legacyRestoreCall?.backupKeyOverride).toBeUndefined();
      expect(legacyRestoreCall?.repoKeyScope).toBeUndefined();

      // 2) Take a v1 tenant-key backup (Org A, v1), age it past retention
      const v1Backup = await runSiteBackup(siteId);
      await dbClient.db
        .update(siteBackups)
        .set({ kind: "nightly", startedAt: new Date("2025-02-01T02:00:00Z") })
        .where(eq(siteBackups.id, v1Backup.backupId));

      // 3) Rotate Org A key to v2 and take a v2 tenant-key backup (Org A, v2), age it past retention
      await rotateTenantBackupKey(dbClient.db, {
        organizationId: orgAId,
        masterKey: MASTER_KEY,
      });
      const v2Backup = await runSiteBackup(siteId);
      await dbClient.db
        .update(siteBackups)
        .set({ kind: "nightly", startedAt: new Date("2025-03-01T02:00:00Z") })
        .where(eq(siteBackups.id, v2Backup.backupId));

      // 4) Reassign site Org A -> Org B on Host A using the real transactional mover and take a backup under Org B v1
      const orgBAllocId = `alloc_${randomUUID().replace(/-/g, "")}`;
      await dbClient.db.insert(hostAllocations).values({
        id: orgBAllocId,
        hostId: hostAId,
        organizationId: orgBId,
        status: "active",
        hostingMode: "dedicated",
        dedicatedScope: true,
      });
      await moveSiteToOrganizationTransactional(dbClient.db, {
        siteId,
        fromOrganizationId: orgAId,
        toOrganizationId: orgBId,
        toHostAllocationId: orgBAllocId,
        masterKey: MASTER_KEY.toString("hex"),
      });

      const orgBBackup = await runSiteBackup(siteId);
      const [orgBCopy] = (await listSiteBackupCopies(dbClient.db, [orgBBackup.backupId])).get(orgBBackup.backupId)!;
      expect(orgBCopy?.backupKeyOrganizationId).toBe(orgBId);
      expect(orgBCopy?.backupKeyVersion).toBe(1);

      // Age Org B backup too, soft-delete Org A, and delete the site row to trigger an orphan deleted-site prune!
      await dbClient.db
        .update(siteBackups)
        .set({ kind: "nightly", startedAt: new Date("2025-04-01T02:00:00Z") })
        .where(eq(siteBackups.id, orgBBackup.backupId));
      await dbClient.db
        .update(organizations)
        .set({ deletedAt: new Date() })
        .where(eq(organizations.id, orgAId));
      await dbClient.db.delete(sites).where(eq(sites.id, siteId));

      // Enqueue orphan prune under PLATFORM_OPS_ORG_ID targeting Host A (where the legacy host key lives)
      await ensurePlatformOpsOrg(dbClient.db);
      hostABackupsCalls.length = 0;
      const enqueuedPrune = await enqueueOperationTransactional(dbClient.db, {
        organizationId: PLATFORM_OPS_ORG_ID,
        kind: "site.backups.prune",
        resourceType: "site",
        resourceId: siteId,
        targetHostId: hostAId,
        lockKey: `site:${siteId}`,
        steps: SITE_BACKUP_PRUNE_STEPS,
        outboxPayload: { siteId },
      });
      await drainOutbox();

      const [pruneOp] = await dbClient.db
        .select()
        .from(operations)
        .where(eq(operations.id, enqueuedPrune.operation.id));
      expect(pruneOp?.status).toBe("succeeded");

      // Should have dispatched 4 distinct forget jobs: legacy (null), OrgA v1, OrgA v2, OrgB v1!
      const forgetCalls = hostABackupsCalls.filter(
        (c): c is Extract<BackupsIpcRequest, { action: "forget" }> => c.action === "forget",
      );
      expect(forgetCalls).toHaveLength(4);
      const suffixes = forgetCalls.map((c) => c.jobId.slice(enqueuedPrune.operation.id.length));
      expect(new Set(suffixes)).toEqual(new Set(["-forget", "-forget-t2", "-forget-t3", "-forget-t4"]));

      // Verify each key scope was dispatched accurately
      expect(forgetCalls.some((c) => c.repoKeyScope === undefined && c.backupKeyOverride === undefined)).toBe(true);
      expect(forgetCalls.some((c) => c.repoKeyScope?.organizationId === orgAId && c.repoKeyScope?.keyVersion === 1 && typeof c.backupKeyOverride === "string")).toBe(true);
      expect(forgetCalls.some((c) => c.repoKeyScope?.organizationId === orgAId && c.repoKeyScope?.keyVersion === 2 && typeof c.backupKeyOverride === "string")).toBe(true);
      expect(forgetCalls.some((c) => c.repoKeyScope?.organizationId === orgBId && c.repoKeyScope?.keyVersion === 1 && typeof c.backupKeyOverride === "string")).toBe(true);

      // All 4 logical backups and their copies were deleted from DB after forget succeeded
      expect(await dbClient.db.select().from(siteBackups).where(eq(siteBackups.siteId, siteId))).toHaveLength(0);
    });
  });

  describe("4. Cross-host admin S3 site restore (Host A -> Host B)", () => {
    it("restores Host A's S3 backup onto Host B when Host A is completely OFFLINE, cuts over hostAllocationId, bumps TLS for manual domains, and reconciles SFTP on Host B", async () => {
      const { siteId, siteName, serviceInstanceId } = await createSiteOnHost("dr-offline-a", hostAId);

      // Host B has never hosted this site yet (no files volume, no container)
      hostBSim.backupState.setSiteState(serviceInstanceId, { filesVolume: false, container: false });

      // Mark primary domain as manual TLS (with valid certificate + version row) so we can assert bumpTlsDesiredGeneration
      const certId = `crt_${randomUUID().replace(/-/g, "")}`;
      const certVerId = `crv_${randomUUID().replace(/-/g, "")}`;
      const now = new Date();
      await dbClient.db.insert(tlsCertificates).values({
        id: certId,
        organizationId: orgAId,
        name: "Manual Test Cert",
        source: "manual",
        createdForSiteId: siteId,
      });
      await dbClient.db.insert(tlsCertificateVersions).values({
        id: certVerId,
        certificateId: certId,
        organizationId: orgAId,
        versionNumber: 1,
        leafPem: "-----BEGIN CERTIFICATE-----\nTEST\n-----END CERTIFICATE-----",
        chainPem: "",
        keyCiphertextBase64: "AAAA",
        keyIvBase64: "BBBB",
        keyAuthTagBase64: "CCCC",
        subject: "CN=site-dr-offline-a.example.test",
        issuer: "CN=Test CA",
        serialNumber: "01",
        fingerprintSha256: createHash("sha256").update(certVerId).digest("hex"),
        notBefore: new Date(now.getTime() - 86_400_000),
        notAfter: new Date(now.getTime() + 90 * 86_400_000),
        sanDns: ["site-dr-offline-a.example.test"],
        keyType: "ec",
        keyBits: 256,
        status: "active",
      });
      await dbClient.db
        .update(domains)
        .set({ certMode: "manual", manualCertificateVersionId: certVerId })
        .where(eq(domains.siteId, siteId));
      const [tlsBefore] = await dbClient.db.select().from(tlsPublishState).limit(1);
      const genBefore = Number(tlsBefore?.desiredGeneration ?? 0);

      // Create an SFTP user for the site
      const sftpCreated = await apiCall(
        "POST",
        `/v1/organizations/${orgAId}/managed-sites/${siteId}/sftp/users`,
        {
          token: orgAToken,
          body: { name: "deploy1" },
          idempotencyKey: `sftp-create-${randomUUID()}`,
        },
      );
      expect(sftpCreated.status, sftpCreated.raw).toBe(201);

      // Take tenant-keyed S3 backup on Host A
      const { backupId } = await runSiteBackup(siteId);

      // Completely disconnect Host A (simulating a dead server!)
      disconnectHostA?.();
      disconnectHostA = null;
      hostABackupsCalls.length = 0;
      hostBBackupsCalls.length = 0;

      // Cross-host admin restore targeting Host B
      const restoreRes = await apiCall<{ data: { operationId: string; backupId: string } }>(
        "POST",
        `/v1/admin/backups/sites/${siteId}/restore`,
        {
          token: adminToken,
          body: {
            backupId,
            confirmName: siteName,
            targetHostId: hostBId,
          },
          idempotencyKey: `xhost-dr-${randomUUID()}`,
        },
      );
      expect(restoreRes.status, restoreRes.raw).toBe(202);
      const restoreOpId = restoreRes.body.data.operationId;

      // Before outbox runs: site still points to Host A, operation targets Host B, restoreSourceHostId === Host A
      expect((await findSiteHostInfo(dbClient.db, siteId))?.hostId).toBe(hostAId);
      const [queuedOp] = await dbClient.db.select().from(operations).where(eq(operations.id, restoreOpId));
      expect(queuedOp?.targetHostId).toBe(hostBId);
      const [runningBkp] = await dbClient.db.select().from(siteBackups).where(eq(siteBackups.id, backupId));
      expect(runningBkp?.restoreSourceHostId).toBe(hostAId);

      // Drain outbox: Host B provisions DB, restores snapshot from shared S3 using Org A's tenant key,
      // writes DB password, deploys container on Host B, cuts over sites.hostAllocationId, bumps TLS, reconciles SFTP
      await drainOutbox();

      const [finishedOp] = await dbClient.db.select().from(operations).where(eq(operations.id, restoreOpId));
      expect(finishedOp?.status).toBe("succeeded");

      // Zero backup calls touched offline Host A; restore ran on Host B with tenant key
      expect(hostABackupsCalls).toHaveLength(0);
      const restoreCall = hostBBackupsCalls.find(
        (c): c is Extract<BackupsIpcRequest, { action: "restore" }> => c.action === "restore",
      );
      expect(restoreCall).toBeDefined();
      expect(restoreCall?.createVolume).toBe(true);
      expect(restoreCall?.repoKeyScope).toEqual({ organizationId: orgAId, keyVersion: 1 });
      expect(typeof restoreCall?.backupKeyOverride).toBe("string");

      // Site cut over atomically to Host B, and container is running on Host B
      expect((await findSiteHostInfo(dbClient.db, siteId))?.hostId).toBe(hostBId);
      expect((await hostBSim.getObservedState(serviceInstanceId))?.observedStatus).toBe("running");

      // TLS desired generation bumped for manual domain
      const [tlsAfter] = await dbClient.db.select().from(tlsPublishState).limit(1);
      expect(Number(tlsAfter?.desiredGeneration ?? 0)).toBeGreaterThan(genBefore);

      // SFTP was reconciled on Host B
      expect(hostBSim.sftpUsers.filter((u) => u.siteId === siteId)).toHaveLength(1);

      // Finished audit records oldHostPurged: false because Host A was offline, and restoreSourceHostId cleared
      const [settledBkp] = await dbClient.db.select().from(siteBackups).where(eq(siteBackups.id, backupId));
      expect(settledBkp?.restoreStatus).toBe("succeeded");
      expect(settledBkp?.restoreSourceHostId).toBeNull();
      const finishedAudit = (
        await dbClient.db
          .select()
          .from(auditEvents)
          .where(eq(auditEvents.action, "admin.site.backups.restore.finished"))
      ).find((a) => (a.details as Record<string, unknown>)["operationId"] === restoreOpId);
      expect(finishedAudit?.details).toMatchObject({
        operationId: restoreOpId,
        outcome: "succeeded",
        targetHostId: hostBId,
        sourceHostId: hostAId,
        oldHostPurged: false,
      });
    });

    it("best-effort purges Host A's container, DB, volumes, and SFTP after cutover when Host A is online", async () => {
      const { siteId, siteName, serviceInstanceId } = await createSiteOnHost("migrate-online-a", hostAId);
      hostBSim.backupState.setSiteState(serviceInstanceId, { filesVolume: false, container: false });

      // Add SFTP user and apply on Host A
      const sftpCreated = await apiCall(
        "POST",
        `/v1/organizations/${orgAId}/managed-sites/${siteId}/sftp/users`,
        {
          token: orgAToken,
          body: { name: "migrated1" },
          idempotencyKey: `sftp-mig-${randomUUID()}`,
        },
      );
      expect(sftpCreated.status, sftpCreated.raw).toBe(201);
      await app.siteSftp.ensureApplied(true, hostAId);
      expect(hostASim.sftpUsers.filter((u) => u.siteId === siteId)).toHaveLength(1);
      expect((await hostASim.getObservedState(serviceInstanceId))?.observedStatus).toBe("running");

      const { backupId } = await runSiteBackup(siteId);
      const purgeSpy = vi.spyOn(hostASim, "purgeSite");
      const deleteServiceSpy = vi.spyOn(hostASim, "deleteService");
      const siteDbSpy = vi.spyOn(hostASim, "siteDatabases");

      const restoreRes = await apiCall<{ data: { operationId: string } }>(
        "POST",
        `/v1/admin/backups/sites/${siteId}/restore`,
        {
          token: adminToken,
          body: { backupId, confirmName: siteName, targetHostId: hostBId },
          idempotencyKey: `xhost-online-${randomUUID()}`,
        },
      );
      expect(restoreRes.status, restoreRes.raw).toBe(202);
      await drainOutbox();

      const [op] = await dbClient.db
        .select()
        .from(operations)
        .where(eq(operations.id, restoreRes.body.data.operationId));
      expect(op?.status).toBe("succeeded");

      // Cut over to Host B
      expect((await findSiteHostInfo(dbClient.db, siteId))?.hostId).toBe(hostBId);
      expect((await hostBSim.getObservedState(serviceInstanceId))?.observedStatus).toBe("running");
      expect(hostBSim.sftpUsers.filter((u) => u.siteId === siteId)).toHaveLength(1);

      // Host A was purged: SFTP removed, container deleted, databases dropped, volumes purged
      expect(hostASim.sftpUsers.filter((u) => u.siteId === siteId)).toHaveLength(0);
      expect(deleteServiceSpy).toHaveBeenCalledWith(serviceInstanceId);
      expect(siteDbSpy).toHaveBeenCalledWith({ siteId, op: "dropAll" });
      expect(hostASim.jobs.some((j) => j.kind === "db.drop" && j.siteId === siteId)).toBe(true);
      expect(purgeSpy).toHaveBeenCalledWith(siteId);
      expect(await hostASim.getObservedState(serviceInstanceId)).toBeNull();

      const finishedAudit = (
        await dbClient.db
          .select()
          .from(auditEvents)
          .where(eq(auditEvents.action, "admin.site.backups.restore.finished"))
      ).find(
        (a) =>
          (a.details as Record<string, unknown>)["operationId"] === restoreRes.body.data.operationId,
      );
      expect(finishedAudit?.details).toMatchObject({
        targetHostId: hostBId,
        sourceHostId: hostAId,
        oldHostPurged: true,
      });
    });

    it("cuts over a stopped site to Host B without starting its container", async () => {
      const { siteId, siteName, serviceInstanceId } = await createSiteOnHost("stopped-xhost", hostAId);
      hostBSim.backupState.setSiteState(serviceInstanceId, { filesVolume: false, container: false });
      const { backupId } = await runSiteBackup(siteId);

      // Stop the site explicitly
      const stopRes = await apiCall<{ data: { operationId: string } }>(
        "POST",
        `/v1/organizations/${orgAId}/managed-sites/${siteId}/actions`,
        {
          token: orgAToken,
          body: { action: "stop" },
          idempotencyKey: `stop-${randomUUID()}`,
        },
      );
      expect(stopRes.status, stopRes.raw).toBe(202);
      await drainOutbox();

      const [svcBefore] = await dbClient.db
        .select({ desiredStatus: serviceInstances.desiredStatus })
        .from(serviceInstances)
        .where(eq(serviceInstances.id, serviceInstanceId));
      expect(svcBefore?.desiredStatus).toBe("stopped");

      const restoreRes = await apiCall<{ data: { operationId: string } }>(
        "POST",
        `/v1/admin/backups/sites/${siteId}/restore`,
        {
          token: adminToken,
          body: { backupId, confirmName: siteName, targetHostId: hostBId },
          idempotencyKey: `xhost-stopped-${randomUUID()}`,
        },
      );
      expect(restoreRes.status, restoreRes.raw).toBe(202);
      await drainOutbox();

      const [op] = await dbClient.db
        .select()
        .from(operations)
        .where(eq(operations.id, restoreRes.body.data.operationId));
      expect(op?.status).toBe("succeeded");

      // Cut over to Host B succeeded EVEN THOUGH start_site was skipped, and no container was deployed on Host B!
      expect((await findSiteHostInfo(dbClient.db, siteId))?.hostId).toBe(hostBId);
      expect(hostBSim.deployedSpecs.some((s) => s.serviceInstanceId === serviceInstanceId)).toBe(false);
    });

    it("keeps sites.hostAllocationId on Host A when restore fails on Host B before cutover", async () => {
      const { siteId, siteName } = await createSiteOnHost("fail-no-cutover", hostAId);
      const { backupId } = await runSiteBackup(siteId);

      // Force Host B's restore job to fail
      hostBSim.backupState.failNext("unreachable");

      const restoreRes = await apiCall<{ data: { operationId: string } }>(
        "POST",
        `/v1/admin/backups/sites/${siteId}/restore`,
        {
          token: adminToken,
          body: { backupId, confirmName: siteName, targetHostId: hostBId },
          idempotencyKey: `xhost-fail-${randomUUID()}`,
        },
      );
      expect(restoreRes.status, restoreRes.raw).toBe(202);
      await drainOutbox();

      const [op] = await dbClient.db
        .select()
        .from(operations)
        .where(eq(operations.id, restoreRes.body.data.operationId));
      expect(op?.status).toBe("failed");

      // Host allocation was NEVER cut over to Host B
      expect((await findSiteHostInfo(dbClient.db, siteId))?.hostId).toBe(hostAId);
    });

    it("rejects local-only backup copies (400 cross_host_requires_s3), offline target host (503 NODE_TUNNEL_OFFLINE), invalid/occupied hosts, and idempotency replay with different targetHostId (409 IDEMPOTENCY_CONFLICT)", async () => {
      const { siteId, siteName } = await createSiteOnHost("guards-xhost", hostAId);

      // Create a local backup target and switch site policy to local-only
      const localInserted = await insertLocalTarget(dbClient.db, {
        name: "Local Disk Only",
        customerSelectable: true,
        actorId: actorAdminId,
      });
      const defaultPolicy = await getPolicy(dbClient.db, "default_site");
      await setPolicyTargets(dbClient.db, defaultPolicy.id, [localInserted.id]);

      const localBkp = await runSiteBackup(siteId);

      // 1) Cross-host restore on local-only backup -> 400 cross_host_requires_s3
      const localOnlyRes = await apiCall<ApiErrorEnvelope>(
        "POST",
        `/v1/admin/backups/sites/${siteId}/restore`,
        {
          token: adminToken,
          body: { backupId: localBkp.backupId, confirmName: siteName, targetHostId: hostBId },
          idempotencyKey: `xhost-local-only-${randomUUID()}`,
        },
      );
      expect(localOnlyRes.status, localOnlyRes.raw).toBe(400);
      expect(localOnlyRes.body.error.code).toBe("VALIDATION_ERROR");
      expect(localOnlyRes.body.error.details?.[0]).toMatchObject({
        field: "targetHostId",
        reason: "cross_host_requires_s3",
      });

      // Switch back to S3 + Local dual targets and take a dual-copy backup
      await setPolicyTargets(dbClient.db, defaultPolicy.id, [localInserted.id, s3TargetId]);
      const dualBkp = await runSiteBackup(siteId);

      // Explicit local targetId on a dual backup -> still 400 cross_host_requires_s3
      const explicitLocalRes = await apiCall<ApiErrorEnvelope>(
        "POST",
        `/v1/admin/backups/sites/${siteId}/restore`,
        {
          token: adminToken,
          body: {
            backupId: dualBkp.backupId,
            targetId: localInserted.id,
            confirmName: siteName,
            targetHostId: hostBId,
          },
          idempotencyKey: `xhost-explicit-local-${randomUUID()}`,
        },
      );
      expect(explicitLocalRes.status, explicitLocalRes.raw).toBe(400);
      expect(explicitLocalRes.body.error.details?.[0]?.reason).toBe("cross_host_requires_s3");

      // 2) Offline target host -> 503 NODE_TUNNEL_OFFLINE (opaque message without raw hostId)
      disconnectHostB?.();
      disconnectHostB = null;
      const offlineRes = await apiCall<ApiErrorEnvelope>(
        "POST",
        `/v1/admin/backups/sites/${siteId}/restore`,
        {
          token: adminToken,
          body: { backupId: dualBkp.backupId, confirmName: siteName, targetHostId: hostBId },
          idempotencyKey: `xhost-offline-b-${randomUUID()}`,
        },
      );
      expect(offlineRes.status, offlineRes.raw).toBe(503);
      expect(offlineRes.body.error.code).toBe("NODE_TUNNEL_OFFLINE");
      expect(offlineRes.body.error.retryable).toBe(true);
      expect(offlineRes.body.error.details?.[0]).toMatchObject({
        field: "targetHostId",
        reason: "node_tunnel_offline",
      });
      expect(offlineRes.raw).not.toContain(hostBId);

      // Reconnect Host B
      disconnectHostB = connectTunnel(hostBId);

      // 3) Non-existent target host -> 404 host_not_found
      const missingHostRes = await apiCall<ApiErrorEnvelope>(
        "POST",
        `/v1/admin/backups/sites/${siteId}/restore`,
        {
          token: adminToken,
          body: { backupId: dualBkp.backupId, confirmName: siteName, targetHostId: "host_missing_999" },
          idempotencyKey: `xhost-missing-${randomUUID()}`,
        },
      );
      expect(missingHostRes.status, missingHostRes.raw).toBe(404);
      expect(missingHostRes.body.error.details?.[0]).toMatchObject({
        field: "targetHostId",
        reason: "host_not_found",
      });

      // 4) Non-worker target host -> 403 host_not_worker
      const edgeOnlyHostId = await insertRemoteHost({
        id: "host_edge_only",
        hostname: "edge-only.cross-host.test",
        ipv4Address: "10.0.20.30",
        nodeRoles: ["edge"],
      });
      const nonWorkerRes = await apiCall<ApiErrorEnvelope>(
        "POST",
        `/v1/admin/backups/sites/${siteId}/restore`,
        {
          token: adminToken,
          body: { backupId: dualBkp.backupId, confirmName: siteName, targetHostId: edgeOnlyHostId },
          idempotencyKey: `xhost-non-worker-${randomUUID()}`,
        },
      );
      expect(nonWorkerRes.status, nonWorkerRes.raw).toBe(403);
      expect(nonWorkerRes.body.error.details?.[0]).toMatchObject({
        field: "targetHostId",
        reason: "host_not_worker",
      });

      // 5) Dedicated target host occupied by Org B -> 409 dedicated_host_occupied
      const occupiedHostId = await insertRemoteHost({
        id: "host_occupied_beta",
        hostname: "occupied-beta.cross-host.test",
        ipv4Address: "10.0.20.31",
        hostingMode: "dedicated",
      });
      const disconnectOccupied = connectTunnel(occupiedHostId);
      try {
        await allocateHostTransactional(dbClient.db, {
          hostId: occupiedHostId,
          organizationId: orgBId,
          hostingMode: "dedicated",
        });
        const occupiedRes = await apiCall<ApiErrorEnvelope>(
          "POST",
          `/v1/admin/backups/sites/${siteId}/restore`,
          {
            token: adminToken,
            body: { backupId: dualBkp.backupId, confirmName: siteName, targetHostId: occupiedHostId },
            idempotencyKey: `xhost-occupied-${randomUUID()}`,
          },
        );
        expect(occupiedRes.status, occupiedRes.raw).toBe(409);
        expect(occupiedRes.body.error.code).toBe("DEDICATED_HOST_OCCUPIED");
        expect(occupiedRes.body.error.details?.[0]).toMatchObject({
          field: "targetHostId",
          reason: "dedicated_host_occupied",
        });
      } finally {
        disconnectOccupied();
      }

      // 6) Idempotency replay with SAME targetHostId succeeds; replay with DIFFERENT targetHostId -> 409 IDEMPOTENCY_CONFLICT
      const hostCId = await insertRemoteHost({
        id: "host_worker_c",
        hostname: "worker-c.cross-host.test",
        ipv4Address: "10.0.20.13",
      });
      const disconnectHostC = connectTunnel(hostCId);
      try {
        const sharedKey = `xhost-idem-${randomUUID()}`;
        const firstReq = await apiCall<{ data: { operationId: string } }>(
          "POST",
          `/v1/admin/backups/sites/${siteId}/restore`,
          {
            token: adminToken,
            body: { backupId: dualBkp.backupId, confirmName: siteName, targetHostId: hostBId },
            idempotencyKey: sharedKey,
          },
        );
        expect(firstReq.status, firstReq.raw).toBe(202);

        const sameReplay = await apiCall<{ data: { operationId: string } }>(
          "POST",
          `/v1/admin/backups/sites/${siteId}/restore`,
          {
            token: adminToken,
            body: { backupId: dualBkp.backupId, confirmName: siteName, targetHostId: hostBId },
            idempotencyKey: sharedKey,
          },
        );
        expect(sameReplay.status, sameReplay.raw).toBe(202);
        expect(sameReplay.body.data.operationId).toBe(firstReq.body.data.operationId);

        const diffHostReplay = await apiCall<ApiErrorEnvelope>(
          "POST",
          `/v1/admin/backups/sites/${siteId}/restore`,
          {
            token: adminToken,
            body: { backupId: dualBkp.backupId, confirmName: siteName, targetHostId: hostCId },
            idempotencyKey: sharedKey,
          },
        );
        expect(diffHostReplay.status, diffHostReplay.raw).toBe(409);
        expect(diffHostReplay.body.error.code).toBe("IDEMPOTENCY_CONFLICT");
      } finally {
        disconnectHostC();
      }
    });

    it("pollJobStatus prioritizes opRow.targetHostId over sites.hostAllocationId when polling without an explicit executor", async () => {
      const { siteId, siteName } = await createSiteOnHost("poll-priority", hostAId);
      const { backupId } = await runSiteBackup(siteId);

      // Disconnect Host A, queue cross-host restore to Host B
      disconnectHostA?.();
      disconnectHostA = null;
      const restoreRes = await apiCall<{ data: { operationId: string } }>(
        "POST",
        `/v1/admin/backups/sites/${siteId}/restore`,
        {
          token: adminToken,
          body: { backupId, confirmName: siteName, targetHostId: hostBId },
          idempotencyKey: `poll-prio-${randomUUID()}`,
        },
      );
      expect(restoreRes.status, restoreRes.raw).toBe(202);
      const opId = restoreRes.body.data.operationId;

      // Seed a simulated running->succeeded status on Host B and invoke pollJobStatus WITHOUT explicit executor
      const applier = app.nestApp.get(SiteBackupsApplier);
      applier.pollMs = 0;
      const statusSpy = vi
        .spyOn(hostBSim, "backups")
        .mockResolvedValueOnce({ jobId: opId, state: "succeeded", failure: null, snapshot: null } as BackupJobStatus);

      const initial: BackupJobStatus = { jobId: opId, state: "running", failure: null, snapshot: null };
      const finalStatus = await applier.pollJobStatus(opId, opId, initial);
      expect(finalStatus.state).toBe("succeeded");
      expect(statusSpy).toHaveBeenCalledWith({ action: "status", jobId: opId });
    });

    it("never purges old host when two local-uds hosts share the same Docker executor instance", async () => {
      // Create a second local-uds host sharing localSim with localHostId
      const localHostBId = "host_local_uds_b";
      await dbClient.db.insert(hosts).values({
        id: localHostBId,
        platformInstallationId: installationId,
        clusterId: DEFAULT_CLUSTER_ID,
        faultDomainId: DEFAULT_FAULT_DOMAIN_ID,
        nodePoolId: null,
        name: "local-uds-b.test",
        hostname: "local-uds-b.test",
        ipv4Address: "10.0.0.2",
        hostingMode: "dedicated",
        status: "ready",
        transportMode: "local-uds",
        enrollmentStatus: "enrolled",
        nodeRoles: ["worker"],
        totalCpuMilli: 8_000,
        totalMemoryBytes: "17179869184",
        totalStorageBytes: "214748648000",
      });

      const { siteId, siteName, serviceInstanceId } = await createSiteOnHost("same-daemon", localHostId);
      const { backupId } = await runSiteBackup(siteId);

      const purgeSpy = vi.spyOn(localSim, "purgeSite");
      const deleteSpy = vi.spyOn(localSim, "deleteService");

      const restoreRes = await apiCall<{ data: { operationId: string } }>(
        "POST",
        `/v1/admin/backups/sites/${siteId}/restore`,
        {
          token: adminToken,
          body: { backupId, confirmName: siteName, targetHostId: localHostBId },
          idempotencyKey: `xhost-same-daemon-${randomUUID()}`,
        },
      );
      expect(restoreRes.status, restoreRes.raw).toBe(202);
      await drainOutbox();

      const [op] = await dbClient.db
        .select()
        .from(operations)
        .where(eq(operations.id, restoreRes.body.data.operationId));
      expect(op?.status).toBe("succeeded");

      // Cut over to localHostBId, but purge was skipped because both hosts share the same executor!
      expect((await findSiteHostInfo(dbClient.db, siteId))?.hostId).toBe(localHostBId);
      expect(purgeSpy).not.toHaveBeenCalled();
      expect(deleteSpy).not.toHaveBeenCalled();
      expect((await localSim.getObservedState(serviceInstanceId))?.observedStatus).toBe("running");

      const finishedAudit = (
        await dbClient.db
          .select()
          .from(auditEvents)
          .where(eq(auditEvents.action, "admin.site.backups.restore.finished"))
      ).find(
        (a) =>
          (a.details as Record<string, unknown>)["operationId"] === restoreRes.body.data.operationId,
      );
      expect(finishedAudit?.details).toMatchObject({
        targetHostId: localHostBId,
        sourceHostId: localHostId,
        oldHostPurged: false,
      });
    });

    it("replays accepted cross-host restore Idempotency-Key cleanly after targetHostId goes offline and preserves replayed.restoreTargetId across multi-S3-copy retries", async () => {
      const { siteId, siteName } = await createSiteOnHost("xhost-replay-s3", hostAId);

      // Seed a second S3 target so backups hold two S3 copies (s3Target2 priority 1, s3TargetId priority 2).
      const secondS3 = await insertS3Target(dbClient.db, MASTER_KEY, {
        ...S3_TARGET_CONFIG,
        name: "Secondary Offsite S3",
        bucket: "shared-cross-host-bucket-2",
        prefix: "panel-secondary",
        actorId: actorAdminId,
      });
      const defaultPolicy = await getPolicy(dbClient.db, "default_site");
      await setPolicyTargets(dbClient.db, defaultPolicy.id, [s3TargetId, secondS3.id]);

      const { backupId } = await runSiteBackup(siteId);
      const copiesBefore = (await listSiteBackupCopies(dbClient.db, [backupId])).get(backupId) ?? [];
      expect(copiesBefore.map((c) => c.targetId)).toEqual([s3TargetId, secondS3.id]);
      const copyPrimaryS3 = copiesBefore.find((c) => c.targetId === s3TargetId)!;
      const primarySnapshotId = copyPrimaryS3.snapshotId!;

      // Simulate priority-1 S3 copy not yet succeeded when the first restore request arrives, so omitted targetId picks priority-2 (secondS3).
      await dbClient.db
        .update(siteBackupCopies)
        .set({ status: "failed", snapshotId: null })
        .where(eq(siteBackupCopies.id, copyPrimaryS3.id));

      // 1) Queue cross-host restore to Host B with omitted backupId & omitted targetId -> picks secondS3 (priority 2).
      const idemKey = `xhost-replay-multi-${randomUUID()}`;
      const first = await apiCall<{ data: { siteId: string; backupId: string; operationId: string } }>(
        "POST",
        `/v1/admin/backups/sites/${siteId}/restore`,
        {
          token: adminToken,
          body: { confirmName: siteName, targetHostId: hostBId },
          idempotencyKey: idemKey,
        },
      );
      expect(first.status, first.raw).toBe(202);
      expect(first.body.data.backupId).toBe(backupId);

      const [bkpAfterFirst] = await dbClient.db
        .select({ restoreTargetId: siteBackups.restoreTargetId })
        .from(siteBackups)
        .where(eq(siteBackups.id, backupId));
      expect(bkpAfterFirst?.restoreTargetId).toBe(secondS3.id);

      // Now priority-1 S3 copy (s3TargetId) is also succeeded and sorts FIRST ahead of secondS3!
      await dbClient.db
        .update(siteBackupCopies)
        .set({ status: "succeeded", snapshotId: primarySnapshotId })
        .where(eq(siteBackupCopies.id, copyPrimaryS3.id));

      // Take Host B completely offline AND put it in maintenance to verify live host checks are skipped on valid replay!
      disconnectHostB?.();
      disconnectHostB = null;
      await dbClient.db.update(hosts).set({ status: "maintenance" }).where(eq(hosts.id, hostBId));

      // 2) Identical retry (still omitting backupId & targetId) MUST replay cleanly using preserved restoreTargetId!
      const replay = await apiCall<{ data: { siteId: string; backupId: string; operationId: string } }>(
        "POST",
        `/v1/admin/backups/sites/${siteId}/restore`,
        {
          token: adminToken,
          body: { confirmName: siteName, targetHostId: hostBId },
          idempotencyKey: idemKey,
        },
      );
      expect(replay.status, replay.raw).toBe(202);
      expect(replay.body.data).toEqual(first.body.data);

      // 3) Conflicting retry (explicit different S3 targetId or different targetHostId) -> 409 IDEMPOTENCY_CONFLICT!
      const diffTarget = await apiCall<ApiErrorEnvelope>(
        "POST",
        `/v1/admin/backups/sites/${siteId}/restore`,
        {
          token: adminToken,
          body: { targetId: s3TargetId, confirmName: siteName, targetHostId: hostBId },
          idempotencyKey: idemKey,
        },
      );
      expect(diffTarget.status, diffTarget.raw).toBe(409);
      expect(diffTarget.body.error.code).toBe("IDEMPOTENCY_CONFLICT");

      const diffHost = await apiCall<ApiErrorEnvelope>(
        "POST",
        `/v1/admin/backups/sites/${siteId}/restore`,
        {
          token: adminToken,
          body: { confirmName: siteName, targetHostId: localHostId },
          idempotencyKey: idemKey,
        },
      );
      expect(diffHost.status, diffHost.raw).toBe(409);
      expect(diffHost.body.error.code).toBe("IDEMPOTENCY_CONFLICT");

      // 4) Same-host local restore key replayed with cross-host targetHostId -> 409 IDEMPOTENCY_CONFLICT (not cross_host_requires_s3)!
      const localInserted = await insertLocalTarget(dbClient.db, {
        name: "Local Replay Target",
        customerSelectable: false,
        actorId: actorAdminId,
      });
      await setPolicyTargets(dbClient.db, defaultPolicy.id, [localInserted.id, s3TargetId]);
      // Restore Host B ready & online for the clean conflict check
      await dbClient.db.update(hosts).set({ status: "ready" }).where(eq(hosts.id, hostBId));
      disconnectHostB = connectTunnel(hostBId);
      // Clear active lock from first restore op so we can enqueue a fresh same-host restore
      await dbClient.db
        .update(operations)
        .set({ status: "succeeded" })
        .where(eq(operations.id, first.body.data.operationId));

      const dualBkp = await runSiteBackup(siteId);
      const localKey = `same-host-local-${randomUUID()}`;
      const sameHostLocal = await apiCall<{ data: { operationId: string } }>(
        "POST",
        `/v1/admin/backups/sites/${siteId}/restore`,
        {
          token: adminToken,
          body: { backupId: dualBkp.backupId, confirmName: siteName },
          idempotencyKey: localKey,
        },
      );
      expect(sameHostLocal.status, sameHostLocal.raw).toBe(202);
      const [dualBkpRow] = await dbClient.db
        .select({ restoreTargetId: siteBackups.restoreTargetId })
        .from(siteBackups)
        .where(eq(siteBackups.id, dualBkp.backupId));
      expect(dualBkpRow?.restoreTargetId).toBe(localInserted.id);

      const conflictCrossHost = await apiCall<ApiErrorEnvelope>(
        "POST",
        `/v1/admin/backups/sites/${siteId}/restore`,
        {
          token: adminToken,
          body: { backupId: dualBkp.backupId, confirmName: siteName, targetHostId: hostBId },
          idempotencyKey: localKey,
        },
      );
      expect(conflictCrossHost.status, conflictCrossHost.raw).toBe(409);
      expect(conflictCrossHost.body.error.code).toBe("IDEMPOTENCY_CONFLICT");

      // Only the 2 genuinely accepted restore ops exist for this site (no duplicates created on replays/conflicts)
      const restoreOps = await dbClient.db
        .select()
        .from(operations)
        .where(and(eq(operations.resourceId, siteId), eq(operations.kind, "site.backups.restore")));
      expect(restoreOps).toHaveLength(2);
    });
  });

  describe("5. Remote S3 target testing (POST /v1/admin/backup-targets/:targetId/test)", () => {
    it("dispatches probeOnly: true to the remote worker, records hostId in audit, rejects local targets on remote hosts, and returns 503 NODE_TUNNEL_OFFLINE when offline", async () => {
      hostABackupsCalls.length = 0;
      localBackupsCalls.length = 0;

      // 1) Remote S3 target test -> dispatches probeOnly: true to Host A without initializing <prefix>/panel
      const remoteOk = await apiCall<{ data: { outcome: string; problem: string | null } }>(
        "POST",
        `/v1/admin/backup-targets/${s3TargetId}/test`,
        {
          token: adminToken,
          body: { hostId: hostAId },
        },
      );
      expect(remoteOk.status, remoteOk.raw).toBe(200);
      expect(remoteOk.body.data).toEqual({ outcome: "ok", problem: null });
      expect(localBackupsCalls).toHaveLength(0);
      expect(hostABackupsCalls).toHaveLength(1);
      expect(hostABackupsCalls[0]).toMatchObject({
        action: "test",
        probeOnly: true,
        target: {
          endpoint: S3_TARGET_CONFIG.endpoint,
          bucket: S3_TARGET_CONFIG.bucket,
        },
      });
      // probeOnly must NOT initialize the panel repository in S3
      expect(
        sharedS3.repositories.has(
          `s3:${S3_TARGET_CONFIG.endpoint}/${S3_TARGET_CONFIG.bucket}/${S3_TARGET_CONFIG.prefix}|panel`,
        ),
      ).toBe(false);

      const testAudit = (
        await dbClient.db
          .select()
          .from(auditEvents)
          .where(eq(auditEvents.action, "admin.backup_target.test"))
      ).at(-1);
      expect(testAudit?.details).toMatchObject({
        targetId: s3TargetId,
        targetKind: "s3",
        outcome: "ok",
        problem: null,
        hostId: hostAId,
      });

      // 2) Local target tested on remote host -> 400 local_target_host_mismatch
      const localInserted = await insertLocalTarget(dbClient.db, {
        name: "Local Target",
        customerSelectable: false,
        actorId: actorAdminId,
      });
      hostABackupsCalls.length = 0;
      const localMismatch = await apiCall<ApiErrorEnvelope>(
        "POST",
        `/v1/admin/backup-targets/${localInserted.id}/test`,
        {
          token: adminToken,
          body: { hostId: hostAId },
        },
      );
      expect(localMismatch.status, localMismatch.raw).toBe(400);
      expect(localMismatch.body.error.code).toBe("VALIDATION_ERROR");
      expect(localMismatch.body.error.details?.[0]).toMatchObject({
        field: "hostId",
        reason: "local_target_host_mismatch",
      });
      expect(hostABackupsCalls).toHaveLength(0);

      // Local target tested on local CP host -> succeeds without probeOnly
      const localOnCp = await apiCall<{ data: { outcome: string; problem: string | null } }>(
        "POST",
        `/v1/admin/backup-targets/${localInserted.id}/test`,
        {
          token: adminToken,
          body: { hostId: localHostId },
        },
      );
      expect(localOnCp.status, localOnCp.raw).toBe(200);
      expect(localOnCp.body.data.outcome).toBe("ok");
      expect(localBackupsCalls[0]).toEqual({
        action: "test",
        target: { kind: "local", targetId: localInserted.id },
      });

      // 3) Offline remote worker -> 503 NODE_TUNNEL_OFFLINE (retryable: true, opaque message without hostId)
      disconnectHostA?.();
      disconnectHostA = null;
      const offlineTest = await apiCall<ApiErrorEnvelope>(
        "POST",
        `/v1/admin/backup-targets/${s3TargetId}/test`,
        {
          token: adminToken,
          body: { hostId: hostAId },
        },
      );
      expect(offlineTest.status, offlineTest.raw).toBe(503);
      expect(offlineTest.body.error.code).toBe("NODE_TUNNEL_OFFLINE");
      expect(offlineTest.body.error.retryable).toBe(true);
      expect(offlineTest.body.error.details?.[0]).toMatchObject({
        field: "hostId",
        reason: "node_tunnel_offline",
      });
      expect(offlineTest.raw).not.toContain(hostAId);

      // 4) Unknown host -> 404 host_not_found
      const unknownHostTest = await apiCall<ApiErrorEnvelope>(
        "POST",
        `/v1/admin/backup-targets/${s3TargetId}/test`,
        {
          token: adminToken,
          body: { hostId: "host_does_not_exist" },
        },
      );
      expect(unknownHostTest.status, unknownHostTest.raw).toBe(404);
      expect(unknownHostTest.body.error.details?.[0]).toMatchObject({
        field: "hostId",
        reason: "host_not_found",
      });
    });

    it("never overwrites persisted lastTest (or legacy backup_settings lastTest) during remote worker probeOnly tests", async () => {
      // 1) Local CP test fails (e.g. broken control-plane backup.key) -> persisted lastTest = failed / key_file_missing
      localSim.backupState.failNext("key_file_missing");
      const localFail = await apiCall<{ data: { outcome: string; problem: string | null } }>(
        "POST",
        `/v1/admin/backup-targets/${s3TargetId}/test`,
        { token: adminToken, body: {} },
      );
      expect(localFail.status, localFail.raw).toBe(200);
      expect(localFail.body.data).toEqual({ outcome: "failed", problem: "key_file_missing" });

      const [afterLocalFail] = await dbClient.db
        .select()
        .from(backupTargets)
        .where(eq(backupTargets.id, s3TargetId));
      expect(afterLocalFail?.lastTestOutcome).toBe("failed");
      expect(afterLocalFail?.lastTestProblem).toBe("key_file_missing");
      const failedAt = afterLocalFail?.lastTestAt;
      expect(failedAt).toBeInstanceOf(Date);

      // 2) Remote worker probe succeeds -> returns ok + writes audit row, MUST NOT mask local failed lastTest!
      const remoteOk = await apiCall<{ data: { outcome: string; problem: string | null } }>(
        "POST",
        `/v1/admin/backup-targets/${s3TargetId}/test`,
        { token: adminToken, body: { hostId: hostAId } },
      );
      expect(remoteOk.status, remoteOk.raw).toBe(200);
      expect(remoteOk.body.data).toEqual({ outcome: "ok", problem: null });

      const [afterRemoteOk] = await dbClient.db
        .select()
        .from(backupTargets)
        .where(eq(backupTargets.id, s3TargetId));
      expect(afterRemoteOk?.lastTestOutcome).toBe("failed");
      expect(afterRemoteOk?.lastTestProblem).toBe("key_file_missing");
      expect(afterRemoteOk?.lastTestAt?.getTime()).toBe(failedAt!.getTime());

      // 3) Local CP test succeeds -> persisted lastTest = ok
      const localOk = await apiCall<{ data: { outcome: string; problem: string | null } }>(
        "POST",
        `/v1/admin/backup-targets/${s3TargetId}/test`,
        { token: adminToken, body: {} },
      );
      expect(localOk.status, localOk.raw).toBe(200);
      expect(localOk.body.data).toEqual({ outcome: "ok", problem: null });

      const [afterLocalOk] = await dbClient.db
        .select()
        .from(backupTargets)
        .where(eq(backupTargets.id, s3TargetId));
      expect(afterLocalOk?.lastTestOutcome).toBe("ok");
      expect(afterLocalOk?.lastTestProblem).toBeNull();
      const okAt = afterLocalOk?.lastTestAt;
      expect(okAt).toBeInstanceOf(Date);

      // 4) Remote worker probe fails -> returns failed + writes audit row, MUST NOT overwrite healthy CP lastTest!
      hostASim.backupState.failNext("unreachable");
      const remoteFail = await apiCall<{ data: { outcome: string; problem: string | null } }>(
        "POST",
        `/v1/admin/backup-targets/${s3TargetId}/test`,
        { token: adminToken, body: { hostId: hostAId } },
      );
      expect(remoteFail.status, remoteFail.raw).toBe(200);
      expect(remoteFail.body.data).toEqual({ outcome: "failed", problem: "unreachable" });

      const [afterRemoteFail] = await dbClient.db
        .select()
        .from(backupTargets)
        .where(eq(backupTargets.id, s3TargetId));
      expect(afterRemoteFail?.lastTestOutcome).toBe("ok");
      expect(afterRemoteFail?.lastTestProblem).toBeNull();
      expect(afterRemoteFail?.lastTestAt?.getTime()).toBe(okAt!.getTime());

      const failAudit = (
        await dbClient.db
          .select()
          .from(auditEvents)
          .where(eq(auditEvents.action, "admin.backup_target.test"))
      ).at(-1);
      expect(failAudit?.details).toMatchObject({
        targetId: s3TargetId,
        targetKind: "s3",
        outcome: "failed",
        problem: "unreachable",
        hostId: hostAId,
      });

      // 5) Legacy backup_settings mirror is also untouched by remote probeOnly tests
      await upsertBackupSettings(dbClient.db, MASTER_KEY, {
        endpoint: S3_TARGET_CONFIG.endpoint,
        region: S3_TARGET_CONFIG.region,
        bucket: "legacy-probe-bucket",
        prefix: "legacy",
        accessKeyId: S3_TARGET_CONFIG.accessKeyId,
        secretAccessKey: S3_CANARY_SECRET,
        scheduleHourUtc: 2,
        retentionDays: 14,
        updatedByUserId: actorAdminId,
      });
      const [legacyRow] = await dbClient.db
        .select()
        .from(backupTargets)
        .where(eq(backupTargets.legacySettings, true))
        .limit(1);
      expect(legacyRow).toBeDefined();

      const legacyLocal = await apiCall<{ data: { outcome: string; problem: string | null } }>(
        "POST",
        `/v1/admin/backup-targets/${legacyRow!.id}/test`,
        { token: adminToken, body: {} },
      );
      expect(legacyLocal.status, legacyLocal.raw).toBe(200);
      expect(legacyLocal.body.data).toEqual({ outcome: "ok", problem: null });

      hostASim.backupState.failNext("auth_failed");
      const legacyRemoteFail = await apiCall<{ data: { outcome: string; problem: string | null } }>(
        "POST",
        `/v1/admin/backup-targets/${legacyRow!.id}/test`,
        { token: adminToken, body: { hostId: hostAId } },
      );
      expect(legacyRemoteFail.status, legacyRemoteFail.raw).toBe(200);
      expect(legacyRemoteFail.body.data).toEqual({ outcome: "failed", problem: "auth_failed" });

      const [settingsRow] = await dbClient.db.select().from(backupSettings).limit(1);
      expect(settingsRow?.lastTestOutcome).toBe("ok");
      expect(settingsRow?.lastTestProblem).toBeNull();
    });
  });
});
