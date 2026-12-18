import { randomUUID } from "node:crypto";
import {
  PLATFORM_OPS_ORG_ID,
  type AdminSiteDto,
  type AdminSitesListDto,
  type ApiErrorEnvelope,
  type BackupArchiveChunk,
  type BackupJobStatus,
  type BackupsIpcRequest,
  type BackupsResultByAction,
  type ManagedSiteDto,
  type SharedReadinessReport,
} from "@hosting-panel/contracts";
import {
  DEFAULT_CLUSTER_ID,
  DEFAULT_FAULT_DOMAIN_ID,
  allocateHostTransactional,
  and,
  appendStackRevisionTransactional,
  createDatabaseClient,
  createFaultDomain,
  createNodePool,
  createPoolAllocation,
  enqueueOperationTransactional,
  eq,
  findSiteHostInfo,
  hostAllocations,
  hosts,
  insertSiteBackup,
  nodePools,
  operationSteps,
  operations,
  organizations,
  outboxEvents,
  repairLegacyBackupCopies,
  serviceInstances,
  settleOperation,
  siteBackups,
  sites,
  stackRevisions,
  transitionOperation,
  upsertBackupSettings,
  type DatabaseClient,
} from "@hosting-panel/database";
import {
  ExecutorIpcClientError,
  InMemoryDockerSimulatorAdapter,
} from "@hosting-panel/docker-executor";
import type { DockerExecutorPort } from "@hosting-panel/executor-contracts";
import { InMemoryHostSimulatorAdapter } from "@hosting-panel/host-agent";
import type { FastifyRequest } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { totpCodeAt } from "../src/auth/totp.js";
import { BackupSchedulerService } from "../src/backups/backup-scheduler.service.js";
import {
  REMOTE_SITE_UNAVAILABLE_MSG,
  SiteBackupsApplier,
} from "../src/backups/site-backups-applier.js";
import { SiteBackupsService } from "../src/backups/site-backups.service.js";
import { SiteRestoreService } from "../src/backups/site-restore.service.js";
import { createServerAdmin, setupInstallation } from "../src/cli/accounts.js";
import { ControlPlaneError } from "../src/common/control-plane.error.js";
import { createControlPlaneApp, type ControlPlaneAppHandle } from "../src/index.js";
import { upgradeSitesToSiteMail } from "../src/mail/site-mail-upgrade.js";
import { TunnelDockerExecutorAdapter } from "../src/nodes/node-router.service.js";
import {
  RECOVERY_READ_GIVE_UP_MS,
  RecoveryReadBound,
  isHonestRecoveryWait,
} from "../src/runtime/recovery-read-bound.js";
import { SiteProvisioner } from "../src/runtime/site-provisioner.js";
import { ManagedSitesService } from "../src/sites/managed-sites.service.js";
import { CONTROL_PLANE_CONFIG_TOKEN, type ControlPlaneRuntimeConfig } from "../src/tokens.js";
import { skipPasswordChange } from "./fixtures/password-change.js";

const MASTER_KEY = Buffer.alloc(32, 11);
const PASSWORD = "correct horse battery";
const SETUP = {
  installationName: "Multi-Node Test",
  hostHostname: "panel.test",
  hostIpv4: "10.0.0.1",
};

interface AcceptedSiteEnvelope {
  readonly data: {
    readonly siteId: string;
    readonly operationId: string;
  };
}

interface SiteCreateFixture {
  readonly name: string;
  readonly domain: string;
  readonly includeWww: boolean;
  readonly title: string;
  readonly adminUser: string;
  readonly adminEmail: string;
  readonly adminPassword: string;
  readonly hostId?: string;
  readonly nodePoolId?: string;
}

function makeSitePayload(
  suffix: string,
  extra?: Partial<SiteCreateFixture>,
): SiteCreateFixture {
  const safeLabel = suffix.toLowerCase().replace(/[^a-z0-9-]+/g, "-");
  return {
    name: `Site ${suffix}`,
    domain: `site-${safeLabel}.example.test`,
    includeWww: false,
    title: `Site ${suffix} Title`,
    adminUser: "admin",
    adminEmail: `admin-${safeLabel}@example.test`,
    adminPassword: "StrongPassword!1234",
    ...extra,
  };
}

function makeSharedReadiness(ready = true): SharedReadinessReport {
  return {
    ready,
    checkedAt: "2026-12-18T12:00:00.000Z",
    diskQuotaBackend: ready ? "xfs-pquota" : "none",
    gates: {
      diskQuota: {
        passed: ready,
        detail: ready ? "XFS pquota active" : "Missing pquota",
      },
      cgroupV2: { passed: true, detail: "cgroup v2 unified" },
      usernsAndHardening: { passed: true, detail: "userns-remap active" },
      isolatedNetworks: { passed: true, detail: "nftables isolation active" },
      catalogOnlyPolicy: { passed: true, detail: "catalog-only enforced" },
    },
  };
}

function createTunnelBackedSimulator(
  sim: InMemoryDockerSimulatorAdapter,
  isConnected: () => boolean,
): DockerExecutorPort {
  return new Proxy<DockerExecutorPort>(sim, {
    get(target, prop, receiver) {
      if (prop === "isRuntimeAvailable") {
        return isConnected();
      }
      const value = Reflect.get(target, prop, receiver) as unknown;
      if (typeof value === "function") {
        return (...args: unknown[]) =>
          (value as (...fnArgs: unknown[]) => unknown).apply(target, args);
      }
      return value;
    },
  });
}

describe("Wave 2A — Multi-Node Site Placement, Host Router, Provisioner, Outbox & Backups", () => {
  let dbClient: DatabaseClient;
  let app: ControlPlaneAppHandle;
  let localSim: InMemoryDockerSimulatorAdapter;
  let adminToken: string;
  let localHostId: string;
  let installationId: string;
  let orgAId: string;
  let orgAToken: string;
  let orgBId: string;
  let actorAdminId: string;

  async function login(
    email: string,
    password: string,
    totpSecret?: string,
  ): Promise<string> {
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

  async function insertRemoteHost(opts: {
    readonly id: string;
    readonly hostname: string;
    readonly ipv4Address: string;
    readonly status?: "ready" | "maintenance" | "provisioning" | "drained" | "offline";
    readonly enrollmentStatus?: "pending" | "enrolled" | "revoked";
    readonly nodeRoles?: ("control-plane" | "worker" | "edge" | "data")[];
    readonly hostingMode?: "dedicated" | "shared";
    readonly nodePoolId?: string | null;
    readonly faultDomainId?: string | null;
    readonly sharedReadinessSnapshot?: SharedReadinessReport | null;
    readonly totalCpuMilli?: number;
    readonly totalMemoryBytes?: string;
    readonly totalStorageBytes?: string;
  }): Promise<string> {
    await dbClient.db.insert(hosts).values({
      id: opts.id,
      platformInstallationId: installationId,
      clusterId: DEFAULT_CLUSTER_ID,
      faultDomainId: opts.faultDomainId ?? DEFAULT_FAULT_DOMAIN_ID,
      nodePoolId: opts.nodePoolId ?? null,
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
      totalCpuMilli: opts.totalCpuMilli ?? 8_000,
      totalMemoryBytes: opts.totalMemoryBytes ?? "17179869184",
      totalStorageBytes: opts.totalStorageBytes ?? "214748364800",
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

  function wireRemoteSimulator(
    remoteSims: ReadonlyMap<string, InMemoryDockerSimulatorAdapter>,
  ): void {
    const originalGetExecutor = app.nodeRouter.getExecutorForHost.bind(app.nodeRouter);
    vi.spyOn(app.nodeRouter, "getExecutorForHost").mockImplementation(async (hostId: string) => {
      const sim = remoteSims.get(hostId);
      if (sim) {
        // Still exercise real DB enrollment validation before returning the test simulator.
        await originalGetExecutor(hostId);
        return createTunnelBackedSimulator(sim, () =>
          app.nodeTunnelHub.isConnected(hostId, "docker-executor"),
        );
      }
      return originalGetExecutor(hostId);
    });
  }

  beforeEach(async () => {
    dbClient = createDatabaseClient({ mode: "pglite" });
    await dbClient.migrate();
    const setup = await setupInstallation(dbClient.db, SETUP);
    localHostId = setup.hostId;
    installationId = setup.installationId;

    const admin = await createServerAdmin(dbClient.db, MASTER_KEY, {
      email: "admin@panel.test",
      name: "Admin",
      password: PASSWORD,
    });
    actorAdminId = admin.userId;

    localSim = new InMemoryDockerSimulatorAdapter();
    app = await createControlPlaneApp({
      listen: true,
      host: "127.0.0.1",
      port: 0,
      databaseClient: dbClient,
      secretsMasterKey: MASTER_KEY,
      runtimeBackend: "local-simulator",
      dockerExecutor: localSim,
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

    adminToken = await login("admin@panel.test", PASSWORD, admin.totpSecretBase32);

    const createdA = await apiCall<{
      data: { organizationId: string; temporaryPassword: string };
    }>("POST", "/v1/admin/customer-account", {
      token: adminToken,
      body: {
        organizationName: "Alpha Co",
        ownerEmail: "alpha@example.test",
        ownerName: "Alpha Owner",
      },
    });
    expect(createdA.status).toBe(201);
    orgAId = createdA.body.data.organizationId;
    await skipPasswordChange(dbClient.db, "alpha@example.test");
    orgAToken = await login("alpha@example.test", createdA.body.data.temporaryPassword);

    // Create a second customer org allocated on its own dedicated remote host so localHostId stays solely occupied by Alpha Co.
    const hostBetaInit = await insertRemoteHost({
      id: "host_beta_home",
      hostname: "beta-home.test",
      ipv4Address: "10.0.0.99",
    });
    orgBId = `org_beta_${randomUUID().replace(/-/g, "").slice(0, 8)}`;
    await dbClient.db.insert(organizations).values({
      id: orgBId,
      platformInstallationId: installationId,
      name: "Beta Co",
      slug: `beta-co-${orgBId.slice(-6)}`,
      status: "active",
    });
    await allocateHostTransactional(dbClient.db, {
      hostId: hostBetaInit,
      organizationId: orgBId,
      hostingMode: "dedicated",
    });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await app.close();
    await dbClient.close();
  });

  describe("1. NodeRouterService — resolveSiteHost, resolveHostExecutor, getExecutorForSite", () => {
    it("resolves local host to local executor, remote online to TunnelDockerExecutorAdapter, remote offline to NODE_TUNNEL_OFFLINE, and revoked to NODE_ENROLLMENT_INVALID", async () => {
      const remoteHostId = await insertRemoteHost({
        id: "host_router_remote",
        hostname: "worker-router.test",
        ipv4Address: "10.0.10.2",
      });

      // Null hostId -> local executor
      const nullRes = await app.nodeRouter.resolveHostExecutor(null);
      expect(nullRes.hostId).toBeNull();
      expect(nullRes.isRemote).toBe(false);
      expect(nullRes.executor).toBe(localSim);

      // Local host -> local executor
      const localRes = await app.nodeRouter.resolveHostExecutor(localHostId);
      expect(localRes.hostId).toBe(localHostId);
      expect(localRes.isRemote).toBe(false);
      expect(localRes.executor).toBe(localSim);

      // Remote host offline (default requireAvailable=true) -> NODE_TUNNEL_OFFLINE (retryable: true, never falls back to local, never leaks hostId/tunnel internals)
      await expect(app.nodeRouter.resolveHostExecutor(remoteHostId)).rejects.toSatisfy(
        (err: unknown) =>
          err instanceof ControlPlaneError &&
          err.code === "NODE_TUNNEL_OFFLINE" &&
          err.retryable === true &&
          err.details[0]?.reason === "node_tunnel_offline" &&
          !err.message.includes(remoteHostId) &&
          !err.message.includes("Outbound tunnel") &&
          !err.message.includes("docker-executor") &&
          !(err.details[0]?.message ?? "").includes(remoteHostId),
      );

      // Remote host offline with requireAvailable: false -> returns remote adapter with isRuntimeAvailable=false
      const offlineAllowed = await app.nodeRouter.resolveHostExecutor(remoteHostId, {
        requireAvailable: false,
      });
      expect(offlineAllowed.hostId).toBe(remoteHostId);
      expect(offlineAllowed.isRemote).toBe(true);
      expect(offlineAllowed.executor).toBeInstanceOf(TunnelDockerExecutorAdapter);
      expect(offlineAllowed.executor).not.toBe(localSim);
      expect(offlineAllowed.executor.isRuntimeAvailable).toBe(false);

      // Connect tunnel -> online remote adapter
      const disconnect = connectTunnel(remoteHostId);
      try {
        const onlineRes = await app.nodeRouter.resolveHostExecutor(remoteHostId);
        expect(onlineRes.hostId).toBe(remoteHostId);
        expect(onlineRes.isRemote).toBe(true);
        expect(onlineRes.executor).toBeInstanceOf(TunnelDockerExecutorAdapter);
        expect(onlineRes.executor.isRuntimeAvailable).toBe(true);

        // Create a site on the remote host and verify resolveSiteHost + getExecutorForSite
        const createRes = await apiCall<AcceptedSiteEnvelope>("POST", "/v1/admin/sites", {
          token: adminToken,
          idempotencyKey: randomUUID(),
          body: {
            ...makeSitePayload("router-1", { hostId: remoteHostId }),
            ownerOrganizationId: orgAId,
          },
        });
        expect(createRes.status).toBe(202);
        const siteId = createRes.body.data.siteId;

        const hostInfo = await app.nodeRouter.resolveSiteHost(siteId);
        expect(hostInfo?.hostId).toBe(remoteHostId);
        expect(hostInfo?.hostHostname).toBe("worker-router.test");
        expect(hostInfo?.transportMode).toBe("remote-outbound");

        const siteExecOnline = await app.nodeRouter.getExecutorForSite(siteId);
        expect(siteExecOnline.hostId).toBe(remoteHostId);
        expect(siteExecOnline.isRemote).toBe(true);
        expect(siteExecOnline.executor).toBeInstanceOf(TunnelDockerExecutorAdapter);

        // Disconnect tunnel -> getExecutorForSite throws NODE_TUNNEL_OFFLINE
        disconnect();
        await expect(app.nodeRouter.getExecutorForSite(siteId)).rejects.toSatisfy(
          (err: unknown) =>
            err instanceof ControlPlaneError &&
            err.code === "NODE_TUNNEL_OFFLINE" &&
            err.retryable === true,
        );

        // Missing site -> local fallback
        const missingSiteExec = await app.nodeRouter.getExecutorForSite("site_does_not_exist");
        expect(missingSiteExec.hostId).toBeNull();
        expect(missingSiteExec.isRemote).toBe(false);
        expect(missingSiteExec.executor).toBe(localSim);

        // Revoked host -> NODE_ENROLLMENT_INVALID (even with requireAvailable: false)
        await dbClient.db
          .update(hosts)
          .set({ enrollmentStatus: "revoked" })
          .where(eq(hosts.id, remoteHostId));

        await expect(
          app.nodeRouter.resolveHostExecutor(remoteHostId, { requireAvailable: false }),
        ).rejects.toSatisfy(
          (err: unknown) =>
            err instanceof ControlPlaneError &&
            err.code === "NODE_ENROLLMENT_INVALID" &&
            !err.message.includes(remoteHostId),
        );
        await expect(app.nodeRouter.getExecutorForSite(siteId)).rejects.toSatisfy(
          (err: unknown) =>
            err instanceof ControlPlaneError &&
            err.code === "NODE_ENROLLMENT_INVALID" &&
            !err.message.includes(remoteHostId),
        );
      } finally {
        disconnect();
      }
    });
  });

  describe("2. ManagedSitesService.create — Multi-node placement, DTO isolation & policy checks", () => {
    it("places sites for the same org on Host A and remote Host B, records targetHostId, enriches AdminSiteDto, and keeps customer DTOs free of host metadata", async () => {
      const fdEu = await createFaultDomain(dbClient.db, {
        clusterId: DEFAULT_CLUSTER_ID,
        name: "EU-Central-1",
        slug: "eu-central-1",
        providerLabel: "hetzner",
      });
      const poolEu = await createNodePool(dbClient.db, {
        clusterId: DEFAULT_CLUSTER_ID,
        name: "EU Dedicated Pool",
        slug: "eu-dedicated",
        isolationPolicy: "dedicated",
      });
      const remoteHostId = await insertRemoteHost({
        id: "host_eu_worker_1",
        hostname: "worker-eu.test",
        ipv4Address: "10.0.20.10",
        nodePoolId: poolEu.id,
        faultDomainId: fdEu.id,
      });
      const disconnect = connectTunnel(remoteHostId);

      try {
        // Site 1 on default local Host A
        const localCreate = await apiCall<AcceptedSiteEnvelope>("POST", "/v1/admin/sites", {
          token: adminToken,
          idempotencyKey: randomUUID(),
          body: { ...makeSitePayload("local-a"), ownerOrganizationId: orgAId },
        });
        expect(localCreate.status).toBe(202);

        // Site 2 for the SAME customer org on remote Host B
        const remoteCreate = await apiCall<AcceptedSiteEnvelope>("POST", "/v1/admin/sites", {
          token: adminToken,
          idempotencyKey: randomUUID(),
          body: {
            ...makeSitePayload("remote-b", { hostId: remoteHostId }),
            ownerOrganizationId: orgAId,
          },
        });
        expect(remoteCreate.status).toBe(202);

        // Verify orgA now holds TWO active host_allocations (one on localHostId, one on remoteHostId)
        const allocs = await dbClient.db
          .select()
          .from(hostAllocations)
          .where(and(eq(hostAllocations.organizationId, orgAId), eq(hostAllocations.status, "active")));
        expect(allocs.map((a) => a.hostId).sort()).toEqual([localHostId, remoteHostId].sort());

        // Verify queued operations & outbox events carry targetHostId
        const [remoteOp] = await dbClient.db
          .select()
          .from(operations)
          .where(eq(operations.id, remoteCreate.body.data.operationId));
        expect(remoteOp?.targetHostId).toBe(remoteHostId);

        const [remoteOutbox] = await dbClient.db
          .select()
          .from(outboxEvents)
          .where(eq(outboxEvents.aggregateId, remoteCreate.body.data.siteId));
        expect(remoteOutbox?.targetHostId).toBe(remoteHostId);

        // Admin listAll() exposes hostId, hostHostname, nodePoolId, faultDomainName
        const adminListRes = await apiCall<{ data: AdminSitesListDto }>("GET", "/v1/admin/sites", {
          token: adminToken,
        });
        expect(adminListRes.status).toBe(200);
        const adminRemoteSite = adminListRes.body.data.sites.find(
          (s) => s.id === remoteCreate.body.data.siteId,
        );
        expect(adminRemoteSite).toMatchObject({
          id: remoteCreate.body.data.siteId,
          hostId: remoteHostId,
          hostHostname: "worker-eu.test",
          nodePoolId: poolEu.id,
          faultDomainName: "EU-Central-1",
        });

        // Single-site Admin GET /v1/admin/sites/:siteId returns one AdminSiteDto with host metadata
        const adminGetRes = await apiCall<{ data: AdminSiteDto }>(
          "GET",
          `/v1/admin/sites/${remoteCreate.body.data.siteId}`,
          { token: adminToken },
        );
        expect(adminGetRes.status).toBe(200);
        expect(adminGetRes.body.data).toMatchObject({
          id: remoteCreate.body.data.siteId,
          hostId: remoteHostId,
          hostHostname: "worker-eu.test",
          nodePoolId: poolEu.id,
          faultDomainName: "EU-Central-1",
        });

        // Single-site Admin GET rejects customers with 403 and unknown siteIds with 404
        const custAdminGet = await apiCall<ApiErrorEnvelope>(
          "GET",
          `/v1/admin/sites/${remoteCreate.body.data.siteId}`,
          { token: orgAToken },
        );
        expect(custAdminGet.status).toBe(403);

        const missingAdminGet = await apiCall<ApiErrorEnvelope>(
          "GET",
          "/v1/admin/sites/site_does_not_exist",
          { token: adminToken },
        );
        expect(missingAdminGet.status).toBe(404);

        // Customer list() and get() MUST NEVER leak infrastructure hostnames or host placement fields
        const custListRes = await apiCall<{ data: ManagedSiteDto[] }>(
          "GET",
          `/v1/organizations/${orgAId}/managed-sites`,
          { token: orgAToken },
        );
        expect(custListRes.status).toBe(200);
        expect(custListRes.raw).not.toContain("worker-eu.test");
        expect(custListRes.raw).not.toContain("panel.test");
        expect(custListRes.raw).not.toContain("EU-Central-1");
        for (const item of custListRes.body.data) {
          expect(Object.keys(item)).not.toContain("hostId");
          expect(Object.keys(item)).not.toContain("hostHostname");
          expect(Object.keys(item)).not.toContain("nodePoolId");
          expect(Object.keys(item)).not.toContain("faultDomainName");
        }

        const custGetRes = await apiCall<{ data: ManagedSiteDto }>(
          "GET",
          `/v1/organizations/${orgAId}/managed-sites/${remoteCreate.body.data.siteId}`,
          { token: orgAToken },
        );
        expect(custGetRes.status).toBe(200);
        expect(custGetRes.raw).not.toContain("worker-eu.test");
        expect(Object.keys(custGetRes.body.data)).not.toContain("hostHostname");
        expect(Object.keys(custGetRes.body.data)).not.toContain("hostId");
      } finally {
        disconnect();
      }
    });

    it("schedules via nodePoolId, excluding occupied dedicated hosts and offline remote workers, and rejects when none qualify", async () => {
      const dedPool = await createNodePool(dbClient.db, {
        clusterId: DEFAULT_CLUSTER_ID,
        name: "Multi-Host Dedicated Pool",
        slug: "multi-dedicated",
        isolationPolicy: "dedicated",
      });
      const hostOccupied = await insertRemoteHost({
        id: "host_pool_occupied",
        hostname: "pool-occ.test",
        ipv4Address: "10.0.30.1",
        nodePoolId: dedPool.id,
        totalCpuMilli: 16_000,
      });
      const hostOffline = await insertRemoteHost({
        id: "host_pool_offline",
        hostname: "pool-off.test",
        ipv4Address: "10.0.30.2",
        nodePoolId: dedPool.id,
        totalCpuMilli: 32_000,
      });
      const hostFree = await insertRemoteHost({
        id: "host_pool_free",
        hostname: "pool-free.test",
        ipv4Address: "10.0.30.3",
        nodePoolId: dedPool.id,
        totalCpuMilli: 4_000,
      });

      // Connect hostOccupied and hostFree; leave hostOffline disconnected!
      const discOcc = connectTunnel(hostOccupied);
      const discFree = connectTunnel(hostFree);

      try {
        // Place Org B on hostOccupied first so it is occupied by another customer org
        const occCreate = await apiCall<AcceptedSiteEnvelope>("POST", "/v1/admin/sites", {
          token: adminToken,
          idempotencyKey: randomUUID(),
          body: {
            ...makeSitePayload("occ-b", { hostId: hostOccupied }),
            ownerOrganizationId: orgBId,
          },
        });
        expect(occCreate.status).toBe(202);

        // Now place Org A into dedPool: must skip hostOccupied (Org B) and hostOffline (disconnected), choosing hostFree!
        const poolCreate = await apiCall<AcceptedSiteEnvelope>("POST", "/v1/admin/sites", {
          token: adminToken,
          idempotencyKey: randomUUID(),
          body: {
            ...makeSitePayload("pool-a", { nodePoolId: dedPool.id }),
            ownerOrganizationId: orgAId,
          },
        });
        expect(poolCreate.status).toBe(202);
        const placedHost = await findSiteHostInfo(dbClient.db, poolCreate.body.data.siteId);
        expect(placedHost?.hostId).toBe(hostFree);
        expect(placedHost?.hostId).not.toBe(hostOccupied);
        expect(placedHost?.hostId).not.toBe(hostOffline);

        // Disconnect hostFree too -> now NO eligible host remains for Org A in dedPool
        discFree();
        const noHostRes = await apiCall<ApiErrorEnvelope>("POST", "/v1/admin/sites", {
          token: adminToken,
          idempotencyKey: randomUUID(),
          body: {
            ...makeSitePayload("pool-none", { nodePoolId: dedPool.id }),
            ownerOrganizationId: orgAId,
          },
        });
        expect(noHostRes.status).toBe(403);
        expect(noHostRes.body.error.code).toBe("HOST_POLICY_DENIED");
        expect(noHostRes.body.error.details[0]?.reason).toBe("pool_no_eligible_hosts");
      } finally {
        discOcc();
        discFree();
      }
    });

    it("allocates PLATFORM_OPS_ORG_ID on the requested host (not Host 1) for admin unassigned sites with explicit hostId", async () => {
      const remoteHostId = await insertRemoteHost({
        id: "host_unassigned_target",
        hostname: "unassigned-target.test",
        ipv4Address: "10.0.40.1",
      });
      const disconnect = connectTunnel(remoteHostId);

      try {
        const res = await apiCall<AcceptedSiteEnvelope>("POST", "/v1/admin/sites", {
          token: adminToken,
          idempotencyKey: randomUUID(),
          body: {
            ...makeSitePayload("unassigned-remote", { hostId: remoteHostId }),
            ownerOrganizationId: null,
          },
        });
        expect(res.status).toBe(202);

        const siteHost = await findSiteHostInfo(dbClient.db, res.body.data.siteId);
        expect(siteHost?.hostId).toBe(remoteHostId);

        // Verify PLATFORM_OPS_ORG_ID was allocated ONLY on remoteHostId, NOT on localHostId
        const opsAllocs = await dbClient.db
          .select()
          .from(hostAllocations)
          .where(eq(hostAllocations.organizationId, PLATFORM_OPS_ORG_ID));
        expect(opsAllocs).toHaveLength(1);
        expect(opsAllocs[0]?.hostId).toBe(remoteHostId);
      } finally {
        disconnect();
      }
    });

    it("enforces all host, pool, shared-mode, conflict, and customer placement authorization policy rejections", async () => {
      const hostEdgeOnly = await insertRemoteHost({
        id: "host_edge_only",
        hostname: "edge-only.test",
        ipv4Address: "10.0.50.1",
        nodeRoles: ["edge"],
      });
      const hostDraining = await insertRemoteHost({
        id: "host_draining",
        hostname: "draining.test",
        ipv4Address: "10.0.50.2",
        status: "drained",
      });
      const hostPending = await insertRemoteHost({
        id: "host_pending_enroll",
        hostname: "pending.test",
        ipv4Address: "10.0.50.3",
        enrollmentStatus: "pending",
      });
      const hostOffline = await insertRemoteHost({
        id: "host_offline_policy",
        hostname: "offline-policy.test",
        ipv4Address: "10.0.50.4",
      });
      const hostDedicated = await insertRemoteHost({
        id: "host_dedicated_occ",
        hostname: "ded-occ.test",
        ipv4Address: "10.0.50.5",
      });
      const sharedPool = await createNodePool(dbClient.db, {
        clusterId: DEFAULT_CLUSTER_ID,
        name: "Shared Pool",
        slug: "shared-policy-pool",
        isolationPolicy: "shared",
      });
      const hostSharedNotReady = await insertRemoteHost({
        id: "host_shared_unready",
        hostname: "shared-unready.test",
        ipv4Address: "10.0.50.6",
        nodePoolId: sharedPool.id,
        hostingMode: "shared",
        sharedReadinessSnapshot: makeSharedReadiness(false),
      });
      const hostSharedReady = await insertRemoteHost({
        id: "host_shared_ready",
        hostname: "shared-ready.test",
        ipv4Address: "10.0.50.7",
        nodePoolId: sharedPool.id,
        hostingMode: "shared",
        sharedReadinessSnapshot: makeSharedReadiness(true),
      });

      const disconnects = [
        connectTunnel(hostEdgeOnly),
        connectTunnel(hostDraining),
        connectTunnel(hostPending),
        connectTunnel(hostDedicated),
        connectTunnel(hostSharedNotReady),
        connectTunnel(hostSharedReady),
      ];

      try {
        // 1. placement_conflict (both hostId and nodePoolId) via HTTP
        const conflictHttp = await apiCall<ApiErrorEnvelope>("POST", "/v1/admin/sites", {
          token: adminToken,
          idempotencyKey: randomUUID(),
          body: {
            ...makeSitePayload("conflict-http", {
              hostId: hostDedicated,
              nodePoolId: sharedPool.id,
            }),
            ownerOrganizationId: orgAId,
          },
        });
        expect(conflictHttp.status).toBe(400);
        expect(conflictHttp.body.error.code).toBe("VALIDATION_ERROR");

        // 1b. placement_conflict directly on ManagedSitesService (bypassing Zod schema)
        const managedSites = app.nestApp.get(ManagedSitesService);
        await expect(
          managedSites.create({
            organizationId: orgAId,
            body: makeSitePayload("conflict-svc", {
              hostId: hostDedicated,
              nodePoolId: sharedPool.id,
            }),
            actorId: actorAdminId,
            idempotencyKey: randomUUID(),
            placementAccess: "admin",
          }),
        ).rejects.toSatisfy(
          (err: unknown) =>
            err instanceof ControlPlaneError &&
            err.code === "VALIDATION_ERROR" &&
            err.details[0]?.reason === "placement_conflict",
        );

        // 2. host_not_found
        const notFound = await apiCall<ApiErrorEnvelope>("POST", "/v1/admin/sites", {
          token: adminToken,
          idempotencyKey: randomUUID(),
          body: {
            ...makeSitePayload("not-found", { hostId: "host_nonexistent" }),
            ownerOrganizationId: orgAId,
          },
        });
        expect(notFound.status).toBe(404);
        expect(notFound.body.error.code).toBe("NOT_FOUND");
        expect(notFound.body.error.details[0]?.reason).toBe("host_not_found");

        // 3. host_not_worker
        const notWorker = await apiCall<ApiErrorEnvelope>("POST", "/v1/admin/sites", {
          token: adminToken,
          idempotencyKey: randomUUID(),
          body: {
            ...makeSitePayload("not-worker", { hostId: hostEdgeOnly }),
            ownerOrganizationId: orgAId,
          },
        });
        expect(notWorker.status).toBe(403);
        expect(notWorker.body.error.code).toBe("HOST_POLICY_DENIED");
        expect(notWorker.body.error.details[0]?.reason).toBe("host_not_worker");

        // 4. host_not_ready
        const notReady = await apiCall<ApiErrorEnvelope>("POST", "/v1/admin/sites", {
          token: adminToken,
          idempotencyKey: randomUUID(),
          body: {
            ...makeSitePayload("not-ready", { hostId: hostDraining }),
            ownerOrganizationId: orgAId,
          },
        });
        expect(notReady.status).toBe(403);
        expect(notReady.body.error.code).toBe("HOST_POLICY_DENIED");
        expect(notReady.body.error.details[0]?.reason).toBe("host_not_ready");

        // 5. host_not_enrolled
        const notEnrolled = await apiCall<ApiErrorEnvelope>("POST", "/v1/admin/sites", {
          token: adminToken,
          idempotencyKey: randomUUID(),
          body: {
            ...makeSitePayload("not-enrolled", { hostId: hostPending }),
            ownerOrganizationId: orgAId,
          },
        });
        expect(notEnrolled.status).toBe(403);
        expect(notEnrolled.body.error.code).toBe("HOST_POLICY_DENIED");
        expect(notEnrolled.body.error.details[0]?.reason).toBe("host_not_enrolled");

        // 6. node_tunnel_offline (zero raw hostId / "Outbound tunnel" / "docker-executor" leakage)
        const offlineRes = await apiCall<ApiErrorEnvelope>("POST", "/v1/admin/sites", {
          token: adminToken,
          idempotencyKey: randomUUID(),
          body: {
            ...makeSitePayload("offline", { hostId: hostOffline }),
            ownerOrganizationId: orgAId,
          },
        });
        expect(offlineRes.status).toBe(503);
        expect(offlineRes.body.error.code).toBe("NODE_TUNNEL_OFFLINE");
        expect(offlineRes.body.error.retryable).toBe(true);
        expect(offlineRes.body.error.details[0]?.reason).toBe("node_tunnel_offline");
        expect(offlineRes.raw).not.toContain(hostOffline);
        expect(offlineRes.raw).not.toContain("Outbound tunnel");
        expect(offlineRes.raw).not.toContain("docker-executor");

        // 7. dedicated_host_occupied
        const firstDed = await apiCall<AcceptedSiteEnvelope>("POST", "/v1/admin/sites", {
          token: adminToken,
          idempotencyKey: randomUUID(),
          body: {
            ...makeSitePayload("ded-first", { hostId: hostDedicated }),
            ownerOrganizationId: orgAId,
          },
        });
        expect(firstDed.status).toBe(202);

        const secondDed = await apiCall<ApiErrorEnvelope>("POST", "/v1/admin/sites", {
          token: adminToken,
          idempotencyKey: randomUUID(),
          body: {
            ...makeSitePayload("ded-second", { hostId: hostDedicated }),
            ownerOrganizationId: orgBId,
          },
        });
        expect(secondDed.status).toBe(409);
        expect(secondDed.body.error.code).toBe("DEDICATED_HOST_OCCUPIED");
        expect(secondDed.body.error.details[0]?.reason).toBe("dedicated_host_occupied");

        // 8. shared_mode_gated
        const sharedGated = await apiCall<ApiErrorEnvelope>("POST", "/v1/admin/sites", {
          token: adminToken,
          idempotencyKey: randomUUID(),
          body: {
            ...makeSitePayload("shared-gated", { hostId: hostSharedNotReady }),
            ownerOrganizationId: orgAId,
          },
        });
        expect(sharedGated.status).toBe(409);
        expect(sharedGated.body.error.code).toBe("SHARED_MODE_GATED");
        expect(sharedGated.body.error.details[0]?.reason).toBe("shared_mode_gated");

        // 9. Customer unauthorized placement (unallocated host AND nonexistent host -> 403 placement_not_allowed, zero existence leak)
        for (const targetHost of [hostSharedReady, "host_completely_unknown"]) {
          const custDeniedHost = await apiCall<ApiErrorEnvelope>(
            "POST",
            `/v1/organizations/${orgAId}/managed-sites`,
            {
              token: orgAToken,
              idempotencyKey: randomUUID(),
              body: makeSitePayload(`cust-host-${targetHost}`, { hostId: targetHost }),
            },
          );
          expect(custDeniedHost.status).toBe(403);
          expect(custDeniedHost.body.error.code).toBe("HOST_POLICY_DENIED");
          expect(custDeniedHost.body.error.details[0]?.reason).toBe("placement_not_allowed");
        }

        // 10. Customer unauthorized pool placement (unallocated pool AND nonexistent pool -> 403 placement_not_allowed)
        for (const targetPool of [sharedPool.id, "pool_completely_unknown"]) {
          const custDeniedPool = await apiCall<ApiErrorEnvelope>(
            "POST",
            `/v1/organizations/${orgAId}/managed-sites`,
            {
              token: orgAToken,
              idempotencyKey: randomUUID(),
              body: makeSitePayload(`cust-pool-${targetPool}`, { nodePoolId: targetPool }),
            },
          );
          expect(custDeniedPool.status).toBe(403);
          expect(custDeniedPool.body.error.code).toBe("HOST_POLICY_DENIED");
          expect(custDeniedPool.body.error.details[0]?.reason).toBe("placement_not_allowed");
        }

        // 11. Customer authorized host placement (Org A already has active allocation on hostDedicated from step 7)
        const custAllowedHost = await apiCall<AcceptedSiteEnvelope>(
          "POST",
          `/v1/organizations/${orgAId}/managed-sites`,
          {
            token: orgAToken,
            idempotencyKey: randomUUID(),
            body: makeSitePayload("cust-host-ok", { hostId: hostDedicated }),
          },
        );
        expect(custAllowedHost.status).toBe(202);
        expect((await findSiteHostInfo(dbClient.db, custAllowedHost.body.data.siteId))?.hostId).toBe(
          hostDedicated,
        );

        // 12. Customer authorized pool placement (grant active pool_allocations on sharedPool to Org A)
        await createPoolAllocation(dbClient.db, {
          organizationId: orgAId,
          nodePoolId: sharedPool.id,
          maxWorkloads: 10,
          maxReplicas: 10,
          maxCpuMilli: 8_000,
          maxMemoryBytes: 8_589_934_592,
          maxStorageBytes: 53_687_091_200,
        });
        const custAllowedPool = await apiCall<AcceptedSiteEnvelope>(
          "POST",
          `/v1/organizations/${orgAId}/managed-sites`,
          {
            token: orgAToken,
            idempotencyKey: randomUUID(),
            body: makeSitePayload("cust-pool-ok", { nodePoolId: sharedPool.id }),
          },
        );
        expect(custAllowedPool.status).toBe(202);
        expect((await findSiteHostInfo(dbClient.db, custAllowedPool.body.data.siteId))?.hostId).toBe(
          hostSharedReady,
        );

        // 13. Pool drains AFTER orgA already holds an active allocation on hostSharedReady -> explicit hostId is rejected (no stale allocation bypass!)
        await dbClient.db
          .update(nodePools)
          .set({ status: "draining" })
          .where(eq(nodePools.id, sharedPool.id));
        const drainingExplicit = await apiCall<ApiErrorEnvelope>("POST", "/v1/admin/sites", {
          token: adminToken,
          idempotencyKey: randomUUID(),
          body: {
            ...makeSitePayload("draining-explicit", { hostId: hostSharedReady }),
            ownerOrganizationId: orgAId,
          },
        });
        expect(drainingExplicit.status).toBe(403);
        expect(drainingExplicit.body.error.code).toBe("HOST_POLICY_DENIED");
        expect(drainingExplicit.body.error.details[0]?.reason).toBe("pool_not_active");
        expect(drainingExplicit.raw).not.toContain(sharedPool.id);
        expect(drainingExplicit.raw).not.toContain(hostSharedReady);

        // 14. Customer TOCTOU guard: if active allocation on hostDedicated is released between pre-check and tx,
        // ensureSiteHostAllocationTransactional rejects with placement_not_allowed and creates no new allocation.
        await dbClient.db
          .update(hostAllocations)
          .set({ status: "released" })
          .where(
            and(
              eq(hostAllocations.organizationId, orgAId),
              eq(hostAllocations.hostId, hostDedicated),
            ),
          );
        const custAfterRelease = await apiCall<ApiErrorEnvelope>(
          "POST",
          `/v1/organizations/${orgAId}/managed-sites`,
          {
            token: orgAToken,
            idempotencyKey: randomUUID(),
            body: makeSitePayload("cust-toctou-revoked", { hostId: hostDedicated }),
          },
        );
        expect(custAfterRelease.status).toBe(403);
        expect(custAfterRelease.body.error.code).toBe("HOST_POLICY_DENIED");
        expect(custAfterRelease.body.error.details[0]?.reason).toBe("placement_not_allowed");
        const activeOnDed = await dbClient.db
          .select()
          .from(hostAllocations)
          .where(
            and(
              eq(hostAllocations.organizationId, orgAId),
              eq(hostAllocations.hostId, hostDedicated),
              eq(hostAllocations.status, "active"),
            ),
          );
        expect(activeOnDed).toHaveLength(0);
      } finally {
        for (const disconnect of disconnects) disconnect();
      }
    });
  });

  describe("3. SiteProvisioner & OutboxWorker — Remote execution, isolation, offline recovery & host-preserving reassign", () => {
    it("routes provision, runtime actions, and remove exclusively to the remote executor with ZERO local executor calls", async () => {
      const remoteHostId = await insertRemoteHost({
        id: "host_exec_remote",
        hostname: "exec-remote.test",
        ipv4Address: "10.0.60.1",
      });
      const remoteSim = new InMemoryDockerSimulatorAdapter();
      wireRemoteSimulator(new Map([[remoteHostId, remoteSim]]));
      const disconnect = connectTunnel(remoteHostId);

      const localDeploySpy = vi.spyOn(localSim, "deployService");
      const localJobSpy = vi.spyOn(localSim, "runSiteJob");
      const localDbSpy = vi.spyOn(localSim, "siteDatabases");
      const localDeleteSpy = vi.spyOn(localSim, "deleteService");
      const localPurgeSpy = vi.spyOn(localSim, "purgeSite");
      const localBackupsSpy = vi.spyOn(localSim, "backups");

      const remoteDeploySpy = vi.spyOn(remoteSim, "deployService");
      const remoteJobSpy = vi.spyOn(remoteSim, "runSiteJob");
      const remoteDbSpy = vi.spyOn(remoteSim, "siteDatabases");
      const remoteDeleteSpy = vi.spyOn(remoteSim, "deleteService");
      const remotePurgeSpy = vi.spyOn(remoteSim, "purgeSite");
      const remoteBackupsSpy = vi.spyOn(remoteSim, "backups");

      try {
        // 1. Provision site on remoteHostId
        const createRes = await apiCall<AcceptedSiteEnvelope>("POST", "/v1/admin/sites", {
          token: adminToken,
          idempotencyKey: randomUUID(),
          body: {
            ...makeSitePayload("remote-lifecycle", { hostId: remoteHostId }),
            ownerOrganizationId: orgAId,
          },
        });
        expect(createRes.status).toBe(202);
        const { siteId, operationId } = createRes.body.data;

        await app.outboxWorker.processPendingOnce();

        const [provOp] = await dbClient.db
          .select()
          .from(operations)
          .where(eq(operations.id, operationId));
        expect(provOp?.status).toBe("succeeded");

        // Remote executor ran deployService + db.provision + wordpress.install; local received ZERO calls
        expect(remoteDeploySpy).toHaveBeenCalled();
        expect(remoteJobSpy.mock.calls.map(([req]) => req.kind)).toEqual([
          "db.provision",
          "wordpress.install",
        ]);
        expect(localDeploySpy).not.toHaveBeenCalled();
        expect(localJobSpy).not.toHaveBeenCalled();

        // 2. Delete site -> #assertSiteIdle + remove run on remote executor ONLY
        const deleteRes = await apiCall<AcceptedSiteEnvelope>(
          "DELETE",
          `/v1/admin/sites/${siteId}`,
          {
            token: adminToken,
            idempotencyKey: randomUUID(),
            body: { confirmName: "Site remote-lifecycle" },
          },
        );
        expect(deleteRes.status).toBe(202);
        const [delOpQueued] = await dbClient.db
          .select()
          .from(operations)
          .where(eq(operations.id, deleteRes.body.data.operationId));
        expect(delOpQueued?.targetHostId).toBe(remoteHostId);

        // #assertSiteIdle hit remote executor, NOT local
        expect(remoteBackupsSpy).toHaveBeenCalledWith({ action: "siteIdle", siteId });
        expect(localBackupsSpy).not.toHaveBeenCalled();

        await app.outboxWorker.processPendingOnce();

        const [delOp] = await dbClient.db
          .select()
          .from(operations)
          .where(eq(operations.id, deleteRes.body.data.operationId));
        expect(delOp?.status).toBe("succeeded");

        expect(remoteJobSpy.mock.calls.some(([req]) => req.kind === "db.drop")).toBe(true);
        expect(remoteDbSpy).toHaveBeenCalledWith({ siteId, op: "dropAll" });
        expect(remoteDeleteSpy).toHaveBeenCalledTimes(1);
        expect(remotePurgeSpy).toHaveBeenCalledWith(siteId);

        // Local executor remained 100% untouched throughout the entire remote lifecycle
        expect(localDeploySpy).not.toHaveBeenCalled();
        expect(localJobSpy).not.toHaveBeenCalled();
        expect(localDbSpy).not.toHaveBeenCalled();
        expect(localDeleteSpy).not.toHaveBeenCalled();
        expect(localPurgeSpy).not.toHaveBeenCalled();
        expect(localBackupsSpy).not.toHaveBeenCalled();
      } finally {
        disconnect();
      }
    });

    it("fails remote provision with NODE_TUNNEL_OFFLINE when disconnected, and waits via RecoveryReadBound in SiteProvisioner.recover and OutboxWorker.recoverUnknownOperations", async () => {
      const remoteHostId = await insertRemoteHost({
        id: "host_offline_recovery",
        hostname: "offline-rec.test",
        ipv4Address: "10.0.61.1",
      });
      const remoteSim = new InMemoryDockerSimulatorAdapter();
      wireRemoteSimulator(new Map([[remoteHostId, remoteSim]]));
      let disconnect = connectTunnel(remoteHostId);

      try {
        // Queue provision while tunnel is online, then disconnect before outbox runs
        const createRes = await apiCall<AcceptedSiteEnvelope>("POST", "/v1/admin/sites", {
          token: adminToken,
          idempotencyKey: randomUUID(),
          body: {
            ...makeSitePayload("offline-prov", { hostId: remoteHostId }),
            ownerOrganizationId: orgAId,
          },
        });
        expect(createRes.status).toBe(202);
        const { siteId, operationId } = createRes.body.data;

        disconnect();
        await app.outboxWorker.processPendingOnce();

        const [failedOp] = await dbClient.db
          .select()
          .from(operations)
          .where(eq(operations.id, operationId));
        expect(failedOp?.status).toBe("failed");
        expect(failedOp?.errorCode).toBe("NODE_TUNNEL_OFFLINE");

        // Reconnect, retry provision to completion so site has a service for recovery testing
        disconnect = connectTunnel(remoteHostId);
        const retryRes = await apiCall<AcceptedSiteEnvelope>(
          "POST",
          `/v1/admin/sites/${siteId}/actions`,
          {
            token: adminToken,
            idempotencyKey: randomUUID(),
            body: { action: "retry" },
          },
        );
        expect(retryRes.status).toBe(202);
        await app.outboxWorker.processPendingOnce();

        const [retryOp] = await dbClient.db
          .select()
          .from(operations)
          .where(eq(operations.id, retryRes.body.data.operationId));
        expect(retryOp?.status).toBe("succeeded");

        // Test RecoveryReadBound + SiteProvisioner.recover() + OutboxWorkerService.recoverUnknownOperations():
        // NODE_TUNNEL_OFFLINE is an honest wait (never counts toward give-up bound), while non-honest errors
        // like NODE_ENROLLMENT_INVALID count toward the bound and close as unconfirmed.
        expect(
          isHonestRecoveryWait(
            new ControlPlaneError(
              "NODE_TUNNEL_OFFLINE",
              "The server hosting this resource is temporarily unavailable. Try again in a moment.",
              { retryable: true },
            ),
          ),
        ).toBe(true);

        const { operation: unknownSiteOp } = await enqueueOperationTransactional(dbClient.db, {
          organizationId: orgAId,
          kind: "site.provision",
          resourceType: "site",
          resourceId: siteId,
          targetHostId: remoteHostId,
          lockKey: `site:${siteId}`,
          steps: [{ key: "deploy_site", label: "Start the site" }],
        });
        await transitionOperation(dbClient.db, unknownSiteOp.id, "processing");
        await transitionOperation(dbClient.db, unknownSiteOp.id, "unknown", {
          errorCode: "OPERATION_AMBIGUOUS",
          errorMessage: "In doubt",
        });

        disconnect();
        const provisioner = app.nestApp.get(SiteProvisioner);
        let clockMs = 1_000_000;
        const reads = new RecoveryReadBound(() => clockMs);

        const [opRow] = await dbClient.db
          .select()
          .from(operations)
          .where(eq(operations.id, unknownSiteOp.id));

        // First recovery pass while offline -> "pending" (honest wait, NOT settled/OPERATION_INTERRUPTED!)
        const outcome1 = await provisioner.recover(opRow!, reads);
        expect(outcome1).toBe("pending");
        const [stillUnknown] = await dbClient.db
          .select()
          .from(operations)
          .where(eq(operations.id, unknownSiteOp.id));
        expect(stillUnknown?.status).toBe("unknown");

        // Even past RECOVERY_READ_GIVE_UP_MS, NODE_TUNNEL_OFFLINE remains an honest wait ("pending")
        clockMs += RECOVERY_READ_GIVE_UP_MS + 1;
        const outcome2 = await provisioner.recover(opRow!, reads);
        expect(outcome2).toBe("pending");
        const [stillUnknownAfterBound] = await dbClient.db
          .select()
          .from(operations)
          .where(eq(operations.id, unknownSiteOp.id));
        expect(stillUnknownAfterBound?.status).toBe("unknown");

        // Revoking enrollment produces NODE_ENROLLMENT_INVALID (NOT an honest wait) -> counts and closes as "unconfirmed"
        await dbClient.db
          .update(hosts)
          .set({ enrollmentStatus: "revoked" })
          .where(eq(hosts.id, remoteHostId));
        const revokedPass1 = await provisioner.recover(opRow!, reads);
        expect(revokedPass1).toBe("pending");
        clockMs += RECOVERY_READ_GIVE_UP_MS + 1;
        const revokedPass2 = await provisioner.recover(opRow!, reads);
        expect(revokedPass2).toBe("unconfirmed");
        const [closedOp] = await dbClient.db
          .select()
          .from(operations)
          .where(eq(operations.id, unknownSiteOp.id));
        expect(closedOp?.status).toBe("failed");
        expect(closedOp?.errorCode).toBe("OPERATION_AMBIGUOUS");

        // Restore enrollment to test OutboxWorkerService.recoverUnknownOperations() for a remote service.deploy while offline
        await dbClient.db
          .update(hosts)
          .set({ enrollmentStatus: "enrolled" })
          .where(eq(hosts.id, remoteHostId));
        const [svc] = await dbClient.db
          .select()
          .from(serviceInstances)
          .where(eq(serviceInstances.siteId, siteId));
        const { operation: unknownSvcOp } = await enqueueOperationTransactional(dbClient.db, {
          organizationId: orgAId,
          kind: "service.deploy",
          resourceType: "service",
          resourceId: svc!.id,
          targetHostId: remoteHostId,
          lockKey: `site:${siteId}`,
          steps: [{ key: "dispatch_ipc", label: "Apply the change" }],
        });
        await transitionOperation(dbClient.db, unknownSvcOp.id, "processing");
        await transitionOperation(dbClient.db, unknownSvcOp.id, "unknown", {
          errorCode: "OPERATION_AMBIGUOUS",
          errorMessage: "In doubt",
        });

        let workerClockMs = 2_000_000;
        app.outboxWorker.recoveryReads = new RecoveryReadBound(() => workerClockMs);

        // Passes while tunnel is offline: honest wait -> stays unknown (convergedFailed === 0) even past give-up bound!
        const rec1 = await app.outboxWorker.recoverUnknownOperations();
        expect(rec1.convergedFailed).toBe(0);
        workerClockMs += RECOVERY_READ_GIVE_UP_MS + 1;
        const rec2 = await app.outboxWorker.recoverUnknownOperations();
        expect(rec2.convergedFailed).toBe(0);
        const [svcOpStillUnknown] = await dbClient.db
          .select()
          .from(operations)
          .where(eq(operations.id, unknownSvcOp.id));
        expect(svcOpStillUnknown?.status).toBe("unknown");

        // Reconnect tunnel and simulate a non-honest read error (INTERNAL_ERROR) -> counts and closes as unconfirmed after bound
        disconnect = connectTunnel(remoteHostId);
        const obsSpy = vi
          .spyOn(remoteSim, "getObservedState")
          .mockRejectedValue(
            new ExecutorIpcClientError("Corrupt state payload", "INTERNAL_ERROR", 500, false),
          );
        const rec3 = await app.outboxWorker.recoverUnknownOperations();
        expect(rec3.convergedFailed).toBe(0);
        workerClockMs += RECOVERY_READ_GIVE_UP_MS + 1;
        const rec4 = await app.outboxWorker.recoverUnknownOperations();
        expect(rec4.convergedFailed).toBe(1);
        obsSpy.mockRestore();
        const [svcOpClosed] = await dbClient.db
          .select()
          .from(operations)
          .where(eq(operations.id, unknownSvcOp.id));
        expect(svcOpClosed?.status).toBe("failed");
        expect(svcOpClosed?.errorCode).toBe("OPERATION_AMBIGUOUS");
      } finally {
        disconnect();
      }
    });

    it("preserves a site on its existing host during reassign (never corrupts hostAllocationId to another host) and rejects dedicated cross-org reassignment", async () => {
      const sharedPool = await createNodePool(dbClient.db, {
        clusterId: DEFAULT_CLUSTER_ID,
        name: "Shared Reassign Pool",
        slug: "shared-reassign",
        isolationPolicy: "shared",
      });
      const sharedRemoteHost = await insertRemoteHost({
        id: "host_shared_reassign",
        hostname: "shared-reassign.test",
        ipv4Address: "10.0.70.1",
        nodePoolId: sharedPool.id,
        hostingMode: "shared",
        sharedReadinessSnapshot: makeSharedReadiness(true),
      });
      const dedicatedRemoteHost = await insertRemoteHost({
        id: "host_ded_reassign",
        hostname: "ded-reassign.test",
        ipv4Address: "10.0.70.2",
        hostingMode: "dedicated",
      });

      const sharedSim = new InMemoryDockerSimulatorAdapter();
      const dedSim = new InMemoryDockerSimulatorAdapter();
      wireRemoteSimulator(
        new Map([
          [sharedRemoteHost, sharedSim],
          [dedicatedRemoteHost, dedSim],
        ]),
      );
      const discShared = connectTunnel(sharedRemoteHost);
      const discDed = connectTunnel(dedicatedRemoteHost);

      const localDeploySpy = vi.spyOn(localSim, "deployService");
      const sharedDeploySpy = vi.spyOn(sharedSim, "deployService");
      const sftpApplySpy = vi.spyOn(app.siteSftp, "ensureApplied");

      try {
        // 1. Provision Org A site on sharedRemoteHost (note: Org B already has an allocation on host_beta_home, NOT sharedRemoteHost!)
        const createShared = await apiCall<AcceptedSiteEnvelope>("POST", "/v1/admin/sites", {
          token: adminToken,
          idempotencyKey: randomUUID(),
          body: {
            ...makeSitePayload("shared-move", { hostId: sharedRemoteHost }),
            ownerOrganizationId: orgAId,
          },
        });
        expect(createShared.status).toBe(202);
        const sharedSiteId = createShared.body.data.siteId;
        await app.outboxWorker.processPendingOnce();

        localDeploySpy.mockClear();
        sharedDeploySpy.mockClear();
        sftpApplySpy.mockClear();

        // Reassign from Org A -> Org B: MUST keep site on sharedRemoteHost (NOT host_beta_home!)
        const reassignRes = await apiCall<AcceptedSiteEnvelope>(
          "POST",
          `/v1/admin/sites/${sharedSiteId}/owner`,
          {
            token: adminToken,
            idempotencyKey: randomUUID(),
            body: { ownerOrganizationId: orgBId },
          },
        );
        expect(reassignRes.status).toBe(202);
        await app.outboxWorker.processPendingOnce();

        const [reassignOp] = await dbClient.db
          .select()
          .from(operations)
          .where(eq(operations.id, reassignRes.body.data.operationId));
        expect(reassignOp?.status).toBe("succeeded");
        expect(reassignOp?.targetHostId).toBe(sharedRemoteHost);

        // Verify site still lives on sharedRemoteHost under Org B's allocation on THAT host
        const hostAfter = await findSiteHostInfo(dbClient.db, sharedSiteId);
        expect(hostAfter?.hostId).toBe(sharedRemoteHost);
        const [movedSite] = await dbClient.db
          .select()
          .from(sites)
          .where(eq(sites.id, sharedSiteId));
        expect(movedSite?.organizationId).toBe(orgBId);
        const [boundAlloc] = await dbClient.db
          .select()
          .from(hostAllocations)
          .where(eq(hostAllocations.id, movedSite!.hostAllocationId));
        expect(boundAlloc?.organizationId).toBe(orgBId);
        expect(boundAlloc?.hostId).toBe(sharedRemoteHost);

        // Verify redeploy ran ONLY on sharedSim, and SFTP ensureApplied received (false, sharedRemoteHost)
        expect(sharedDeploySpy).toHaveBeenCalled();
        expect(localDeploySpy).not.toHaveBeenCalled();
        expect(sftpApplySpy).toHaveBeenCalledWith(false, sharedRemoteHost);

        // 2. Dedicated remote host: provision Org A site, then try reassigning to Org B -> rejected upfront with DEDICATED_HOST_OCCUPIED
        const createDed = await apiCall<AcceptedSiteEnvelope>("POST", "/v1/admin/sites", {
          token: adminToken,
          idempotencyKey: randomUUID(),
          body: {
            ...makeSitePayload("ded-move", { hostId: dedicatedRemoteHost }),
            ownerOrganizationId: orgAId,
          },
        });
        expect(createDed.status).toBe(202);
        const dedSiteId = createDed.body.data.siteId;
        await app.outboxWorker.processPendingOnce();

        const blockedReassign = await apiCall<ApiErrorEnvelope>(
          "POST",
          `/v1/admin/sites/${dedSiteId}/owner`,
          {
            token: adminToken,
            idempotencyKey: randomUUID(),
            body: { ownerOrganizationId: orgBId },
          },
        );
        expect(blockedReassign.status).toBe(409);
        expect(blockedReassign.body.error.code).toBe("DEDICATED_HOST_OCCUPIED");

        // 3. Dedicated remote host: reassigning Org A -> unassigned (null) succeeds and allocates PLATFORM_OPS_ORG_ID on dedicatedRemoteHost (not localHostId)
        const unassignRes = await apiCall<AcceptedSiteEnvelope>(
          "POST",
          `/v1/admin/sites/${dedSiteId}/owner`,
          {
            token: adminToken,
            idempotencyKey: randomUUID(),
            body: { ownerOrganizationId: null },
          },
        );
        expect(unassignRes.status).toBe(202);
        await app.outboxWorker.processPendingOnce();

        const [unassignOp] = await dbClient.db
          .select()
          .from(operations)
          .where(eq(operations.id, unassignRes.body.data.operationId));
        expect(unassignOp?.status).toBe("succeeded");
        expect((await findSiteHostInfo(dbClient.db, dedSiteId))?.hostId).toBe(dedicatedRemoteHost);

        const opsAllocs = await dbClient.db
          .select()
          .from(hostAllocations)
          .where(eq(hostAllocations.organizationId, PLATFORM_OPS_ORG_ID));
        expect(opsAllocs.some((a) => a.hostId === dedicatedRemoteHost)).toBe(true);
        expect(opsAllocs.some((a) => a.hostId === localHostId)).toBe(false);

        // 4. Cross-machine isolation (local-uds -> remote-outbound): site on localHostId owned by Org A cannot be reassigned
        // to Org B (which only holds a remote-outbound allocation on host_beta_home) -> 409 DEDICATED_HOST_OCCUPIED.
        const createLocal = await apiCall<AcceptedSiteEnvelope>("POST", "/v1/admin/sites", {
          token: adminToken,
          idempotencyKey: randomUUID(),
          body: {
            ...makeSitePayload("local-cross-machine"),
            ownerOrganizationId: orgAId,
          },
        });
        expect(createLocal.status).toBe(202);
        const localSiteId = createLocal.body.data.siteId;
        await app.outboxWorker.processPendingOnce();

        const blockedCrossMachine = await apiCall<ApiErrorEnvelope>(
          "POST",
          `/v1/admin/sites/${localSiteId}/owner`,
          {
            token: adminToken,
            idempotencyKey: randomUUID(),
            body: { ownerOrganizationId: orgBId },
          },
        );
        expect(blockedCrossMachine.status).toBe(409);
        expect(blockedCrossMachine.body.error.code).toBe("DEDICATED_HOST_OCCUPIED");
        expect((await findSiteHostInfo(dbClient.db, localSiteId))?.hostId).toBe(localHostId);
      } finally {
        discShared();
        discDed();
      }
    });

    it("refuses remote reassign upfront when worker is offline AND fails before mutating sites.organizationId if tunnel drops before outbox execution", async () => {
      const sharedPool = await createNodePool(dbClient.db, {
        clusterId: DEFAULT_CLUSTER_ID,
        name: "Shared Reassign Offline Pool",
        slug: "shared-reassign-offline",
        isolationPolicy: "shared",
      });
      const remoteHostId = await insertRemoteHost({
        id: "host_reassign_offline",
        hostname: "reassign-offline.test",
        ipv4Address: "10.0.72.1",
        nodePoolId: sharedPool.id,
        hostingMode: "shared",
        sharedReadinessSnapshot: makeSharedReadiness(true),
      });
      const remoteSim = new InMemoryDockerSimulatorAdapter();
      wireRemoteSimulator(new Map([[remoteHostId, remoteSim]]));
      let disconnect = connectTunnel(remoteHostId);

      try {
        const createRes = await apiCall<AcceptedSiteEnvelope>("POST", "/v1/admin/sites", {
          token: adminToken,
          idempotencyKey: randomUUID(),
          body: {
            ...makeSitePayload("reassign-offline-site", { hostId: remoteHostId }),
            ownerOrganizationId: orgAId,
          },
        });
        expect(createRes.status).toBe(202);
        const siteId = createRes.body.data.siteId;
        await app.outboxWorker.processPendingOnce();

        // 1. Tunnel offline at HTTP request time -> refused 503 NODE_TUNNEL_OFFLINE without leaking hostId/tunnel internals
        disconnect();
        const httpOffline = await apiCall<ApiErrorEnvelope>(
          "POST",
          `/v1/admin/sites/${siteId}/owner`,
          {
            token: adminToken,
            idempotencyKey: randomUUID(),
            body: { ownerOrganizationId: orgBId },
          },
        );
        expect(httpOffline.status).toBe(503);
        expect(httpOffline.body.error.code).toBe("NODE_TUNNEL_OFFLINE");
        expect(httpOffline.body.error.retryable).toBe(true);
        expect(httpOffline.raw).not.toContain(remoteHostId);
        expect(httpOffline.raw).not.toContain("Outbound tunnel");
        expect(httpOffline.raw).not.toContain("docker-executor");

        // 2. Enqueue while online, then drop tunnel BEFORE outbox runs -> SiteProvisioner.reassign refuses BEFORE move_ownership!
        disconnect = connectTunnel(remoteHostId);
        const accepted = await apiCall<AcceptedSiteEnvelope>(
          "POST",
          `/v1/admin/sites/${siteId}/owner`,
          {
            token: adminToken,
            idempotencyKey: randomUUID(),
            body: { ownerOrganizationId: orgBId },
          },
        );
        expect(accepted.status).toBe(202);

        disconnect();
        await app.outboxWorker.processPendingOnce();

        const [failedOp] = await dbClient.db
          .select()
          .from(operations)
          .where(eq(operations.id, accepted.body.data.operationId));
        expect(failedOp?.status).toBe("failed");
        expect(failedOp?.errorCode).toBe("NODE_TUNNEL_OFFLINE");

        // Ownership MUST remain with orgAId because executor check ran before move_ownership!
        const [siteRow] = await dbClient.db
          .select({ organizationId: sites.organizationId })
          .from(sites)
          .where(eq(sites.id, siteId));
        expect(siteRow?.organizationId).toBe(orgAId);
      } finally {
        disconnect();
      }
    });

    it("never probes local Docker in OutboxWorker.#deployToTakeBack when a remote worker is offline", async () => {
      const remoteHostId = await insertRemoteHost({
        id: "host_takeback_remote",
        hostname: "takeback.test",
        ipv4Address: "10.0.75.1",
      });
      const remoteSim = new InMemoryDockerSimulatorAdapter();
      wireRemoteSimulator(new Map([[remoteHostId, remoteSim]]));
      const disconnect = connectTunnel(remoteHostId);

      const localObservedSpy = vi.spyOn(localSim, "getObservedState");

      try {
        const createRes = await apiCall<AcceptedSiteEnvelope>("POST", "/v1/admin/sites", {
          token: adminToken,
          idempotencyKey: randomUUID(),
          body: {
            ...makeSitePayload("takeback-site", { hostId: remoteHostId }),
            ownerOrganizationId: orgAId,
          },
        });
        expect(createRes.status).toBe(202);
        const siteId = createRes.body.data.siteId;
        await app.outboxWorker.processPendingOnce();

        // Queue a PHP runtime change (records deployReplaces in outbox payload)
        const runtimeRes = await apiCall<AcceptedSiteEnvelope>(
          "PATCH",
          `/v1/organizations/${orgAId}/managed-sites/${siteId}/runtime`,
          {
            token: orgAToken,
            idempotencyKey: randomUUID(),
            body: { phpVersion: "8.5" },
          },
        );
        expect(runtimeRes.status).toBe(202);

        // Disconnect remote tunnel before processing -> deploy fails with NODE_TUNNEL_OFFLINE and #deployToTakeBack MUST NOT probe localSim
        localObservedSpy.mockClear();
        disconnect();
        await app.outboxWorker.processPendingOnce();

        const [rtOp] = await dbClient.db
          .select()
          .from(operations)
          .where(eq(operations.id, runtimeRes.body.data.operationId));
        expect(rtOp?.status).toBe("failed");
        expect(rtOp?.errorCode).toBe("NODE_TUNNEL_OFFLINE");
        expect(localObservedSpy).not.toHaveBeenCalled();
      } finally {
        disconnect();
      }
    });
  });

  describe("4. ManagedSitesService.logs & #assertSiteIdle — Remote routing & NODE_TUNNEL_OFFLINE propagation", () => {
    it("routes logs() and delete idle check to remote executor and propagates NODE_TUNNEL_OFFLINE cleanly", async () => {
      const remoteHostId = await insertRemoteHost({
        id: "host_logs_remote",
        hostname: "logs-remote.test",
        ipv4Address: "10.0.80.1",
      });
      const remoteSim = new InMemoryDockerSimulatorAdapter();
      wireRemoteSimulator(new Map([[remoteHostId, remoteSim]]));
      let disconnect = connectTunnel(remoteHostId);

      const localLogsSpy = vi.spyOn(localSim, "getServiceLogs");
      const remoteLogsSpy = vi.spyOn(remoteSim, "getServiceLogs");
      const localBackupsSpy = vi.spyOn(localSim, "backups");
      const remoteBackupsSpy = vi.spyOn(remoteSim, "backups");

      try {
        const createRes = await apiCall<AcceptedSiteEnvelope>("POST", "/v1/admin/sites", {
          token: adminToken,
          idempotencyKey: randomUUID(),
          body: {
            ...makeSitePayload("logs-site", { hostId: remoteHostId }),
            ownerOrganizationId: orgAId,
          },
        });
        expect(createRes.status).toBe(202);
        const siteId = createRes.body.data.siteId;
        await app.outboxWorker.processPendingOnce();

        // 1. Online logs() hits remote executor ONLY
        const logsOk = await apiCall<{ data: unknown[] }>(
          "GET",
          `/v1/organizations/${orgAId}/managed-sites/${siteId}/logs?tail=50`,
          { token: orgAToken },
        );
        expect(logsOk.status).toBe(200);
        expect(remoteLogsSpy).toHaveBeenCalledTimes(1);
        expect(localLogsSpy).not.toHaveBeenCalled();

        // 2. Tunnel drops mid-getServiceLogs call -> propagates NODE_TUNNEL_OFFLINE (NOT DOCKER_ENGINE_UNAVAILABLE)
        remoteLogsSpy.mockRejectedValueOnce(
          new ExecutorIpcClientError(
            "Outbound tunnel dropped",
            "NODE_TUNNEL_OFFLINE",
            503,
            false,
          ),
        );
        const logsMidDrop = await apiCall<ApiErrorEnvelope>(
          "GET",
          `/v1/organizations/${orgAId}/managed-sites/${siteId}/logs?tail=50`,
          { token: orgAToken },
        );
        expect(logsMidDrop.status).toBe(503);
        expect(logsMidDrop.body.error.code).toBe("NODE_TUNNEL_OFFLINE");
        expect(logsMidDrop.body.error.retryable).toBe(true);

        // 3. Tunnel offline upfront -> logs() AND remove (#assertSiteIdle) propagate NODE_TUNNEL_OFFLINE
        disconnect();
        const logsOffline = await apiCall<ApiErrorEnvelope>(
          "GET",
          `/v1/organizations/${orgAId}/managed-sites/${siteId}/logs?tail=50`,
          { token: orgAToken },
        );
        expect(logsOffline.status).toBe(503);
        expect(logsOffline.body.error.code).toBe("NODE_TUNNEL_OFFLINE");
        expect(logsOffline.body.error.retryable).toBe(true);

        const deleteOffline = await apiCall<ApiErrorEnvelope>(
          "DELETE",
          `/v1/organizations/${orgAId}/managed-sites/${siteId}`,
          {
            token: orgAToken,
            idempotencyKey: randomUUID(),
            body: { confirmName: "Site logs-site" },
          },
        );
        expect(deleteOffline.status).toBe(503);
        expect(deleteOffline.body.error.code).toBe("NODE_TUNNEL_OFFLINE");
        expect(deleteOffline.body.error.retryable).toBe(true);
        expect(localBackupsSpy).not.toHaveBeenCalled();

        // 4. Reconnect -> delete idle check routes to remote executor and succeeds
        disconnect = connectTunnel(remoteHostId);
        remoteBackupsSpy.mockClear();
        const deleteOnline = await apiCall<AcceptedSiteEnvelope>(
          "DELETE",
          `/v1/organizations/${orgAId}/managed-sites/${siteId}`,
          {
            token: orgAToken,
            idempotencyKey: randomUUID(),
            body: { confirmName: "Site logs-site" },
          },
        );
        expect(deleteOnline.status).toBe(202);
        expect(remoteBackupsSpy).toHaveBeenCalledWith({ action: "siteIdle", siteId });
        expect(localBackupsSpy).not.toHaveBeenCalled();
      } finally {
        disconnect();
      }
    });
  });

  describe("5. SiteBackupsApplier — Remote site backup routing vs local panel backup", () => {
    it("routes site backup creation and polling exclusively to the site's remote worker executor", async () => {
      const remoteHostId = await insertRemoteHost({
        id: "host_backup_remote",
        hostname: "backup-remote.test",
        ipv4Address: "10.0.90.1",
      });
      const remoteSim = new InMemoryDockerSimulatorAdapter();
      wireRemoteSimulator(new Map([[remoteHostId, remoteSim]]));
      const disconnect = connectTunnel(remoteHostId);

      const localBackupsSpy = vi.spyOn(localSim, "backups");
      const remoteBackupsActions: BackupsIpcRequest["action"][] = [];
      vi.spyOn(remoteSim, "backups").mockImplementation((async (
        req: BackupsIpcRequest,
      ): Promise<BackupsResultByAction[BackupsIpcRequest["action"]]> => {
        remoteBackupsActions.push(req.action);
        if (req.action === "start") {
          const started: BackupJobStatus = {
            jobId: req.jobId,
            state: "running",
            snapshot: null,
            failure: null,
          };
          return started;
        }
        if (req.action === "status") {
          const done: BackupJobStatus = {
            jobId: req.jobId,
            state: "succeeded",
            snapshot: {
              snapshotId: "a1b2c3d4",
              bytesAdded: 4096,
              totalBytes: 4096,
              fileCount: 42,
              durationMs: 1200,
            },
            failure: null,
          };
          return done;
        }
        return { busy: null };
      }) as DockerExecutorPort["backups"]);

      try {
        // Configure an S3 backup target so site backups can run
        await upsertBackupSettings(dbClient.db, MASTER_KEY, {
          endpoint: "https://s3.example.test",
          bucket: "backups-bucket",
          region: "eu-central-1",
          prefix: "panel",
          accessKeyId: "AKIAEXAMPLE123",
          secretAccessKey: "secret-access-key-value",
          retentionDays: 14,
          scheduleHourUtc: 2,
          updatedByUserId: actorAdminId,
        });

        const createRes = await apiCall<AcceptedSiteEnvelope>("POST", "/v1/admin/sites", {
          token: adminToken,
          idempotencyKey: randomUUID(),
          body: {
            ...makeSitePayload("backup-remote-site", { hostId: remoteHostId }),
            ownerOrganizationId: orgAId,
          },
        });
        expect(createRes.status).toBe(202);
        const siteId = createRes.body.data.siteId;
        await app.outboxWorker.processPendingOnce();

        // Enqueue a site.backups.create operation and run via SiteBackupsApplier
        const { operation: backupOp } = await enqueueOperationTransactional(dbClient.db, {
          organizationId: orgAId,
          kind: "site.backups.create",
          resourceType: "site",
          resourceId: siteId,
          targetHostId: remoteHostId,
          lockKey: `site:${siteId}`,
          steps: [
            { key: "backup", label: "Backup" },
            { key: "retention", label: "Retention" },
          ],
        });
        await insertSiteBackup(dbClient.db, {
          siteId,
          kind: "manual",
          status: "running",
          operationId: backupOp.id,
        });
        await repairLegacyBackupCopies(dbClient.db);

        const backupsApplier = app.nestApp.get(SiteBackupsApplier);
        backupsApplier.pollMs = 0;

        await app.outboxWorker.processPendingOnce();

        const [doneOp] = await dbClient.db
          .select()
          .from(operations)
          .where(eq(operations.id, backupOp.id));
        expect(doneOp?.status).toBe("succeeded");

        // Remote executor received start + status; local executor received ZERO backup calls!
        expect(remoteBackupsActions).toEqual(["start", "status"]);
        expect(localBackupsSpy).not.toHaveBeenCalled();
      } finally {
        disconnect();
      }
    });

    it("routes SiteRestoreApplier restore, archive download, and post-restore jobs exclusively to the site's remote worker executor", async () => {
      const remoteHostId = await insertRemoteHost({
        id: "host_restore_remote",
        hostname: "restore-remote.test",
        ipv4Address: "10.0.91.1",
      });
      const remoteSim = new InMemoryDockerSimulatorAdapter();
      wireRemoteSimulator(new Map([[remoteHostId, remoteSim]]));
      const disconnect = connectTunnel(remoteHostId);

      const localBackupsSpy = vi.spyOn(localSim, "backups");
      const localJobSpy = vi.spyOn(localSim, "runSiteJob");
      const localDeploySpy = vi.spyOn(localSim, "deployService");
      const remoteJobSpy = vi.spyOn(remoteSim, "runSiteJob");
      const remoteBackupsActions: BackupsIpcRequest["action"][] = [];

      vi.spyOn(remoteSim, "backups").mockImplementation((async (
        req: BackupsIpcRequest,
      ): Promise<BackupsResultByAction[BackupsIpcRequest["action"]]> => {
        remoteBackupsActions.push(req.action);
        if (req.action === "restore") {
          const started: BackupJobStatus = {
            jobId: req.jobId,
            state: "running",
            snapshot: null,
            failure: null,
          };
          return started;
        }
        if (req.action === "archive") {
          const started: BackupJobStatus = {
            jobId: req.jobId,
            state: "running",
            snapshot: null,
            failure: null,
          };
          return started;
        }
        if (req.action === "status") {
          const done: BackupJobStatus = {
            jobId: req.jobId,
            state: "succeeded",
            snapshot: null,
            failure: null,
            archive: {
              readyAt: "2026-12-18T13:00:00.000Z",
              expiresAt: "2026-12-18T14:00:00.000Z",
              sizeBytes: 2048,
            },
          };
          return done;
        }
        return { busy: null };
      }) as DockerExecutorPort["backups"]);

      try {
        await upsertBackupSettings(dbClient.db, MASTER_KEY, {
          endpoint: "https://s3.example.test",
          bucket: "backups-bucket",
          region: "eu-central-1",
          prefix: "panel",
          accessKeyId: "AKIAEXAMPLE123",
          secretAccessKey: "secret-access-key-value",
          retentionDays: 14,
          scheduleHourUtc: 2,
          updatedByUserId: actorAdminId,
        });

        const createRes = await apiCall<AcceptedSiteEnvelope>("POST", "/v1/admin/sites", {
          token: adminToken,
          idempotencyKey: randomUUID(),
          body: {
            ...makeSitePayload("restore-remote-site", { hostId: remoteHostId }),
            ownerOrganizationId: orgAId,
          },
        });
        expect(createRes.status).toBe(202);
        const siteId = createRes.body.data.siteId;
        await app.outboxWorker.processPendingOnce();

        localBackupsSpy.mockClear();
        localJobSpy.mockClear();
        localDeploySpy.mockClear();
        remoteJobSpy.mockClear();
        remoteBackupsActions.length = 0;

        // Seed a completed backup row with a known snapshot
        const { id: backupId } = await insertSiteBackup(dbClient.db, {
          siteId,
          kind: "manual",
          status: "running",
          operationId: null,
        });
        await dbClient.db
          .update(siteBackups)
          .set({
            status: "succeeded",
            snapshotId: "b2c3d4e5",
            siteUrl: "http://site-restore-remote-site.example.test",
          })
          .where(eq(siteBackups.id, backupId));

        const backupsApplier = app.nestApp.get(SiteBackupsApplier);
        backupsApplier.pollMs = 0;

        // 1. Run site.backups.download (archive) -> must route to remoteSim ONLY
        const { operation: downloadOp } = await enqueueOperationTransactional(dbClient.db, {
          organizationId: orgAId,
          kind: "site.backups.download",
          resourceType: "site",
          resourceId: siteId,
          targetHostId: remoteHostId,
          lockKey: `site:${siteId}`,
          steps: [{ key: "prepare", label: "Prepare" }],
        });
        await dbClient.db
          .update(siteBackups)
          .set({ archiveOperationId: downloadOp.id, archiveStatus: "preparing" })
          .where(eq(siteBackups.id, backupId));

        await app.outboxWorker.processPendingOnce();

        const [doneDownload] = await dbClient.db
          .select()
          .from(operations)
          .where(eq(operations.id, downloadOp.id));
        expect(doneDownload?.status).toBe("succeeded");
        expect(remoteBackupsActions).toEqual(["archive", "status"]);
        expect(localBackupsSpy).not.toHaveBeenCalled();

        // 2. Run site.backups.restore -> must route restore + polling + post-restore DB password job to remoteSim ONLY
        remoteBackupsActions.length = 0;
        remoteJobSpy.mockClear();

        const { operation: restoreOp } = await enqueueOperationTransactional(dbClient.db, {
          organizationId: orgAId,
          kind: "site.backups.restore",
          resourceType: "site",
          resourceId: siteId,
          targetHostId: remoteHostId,
          lockKey: `site:${siteId}`,
          steps: [
            { key: "restore", label: "Put the backup back" },
            { key: "update_address", label: "Update the site address" },
          ],
        });
        await dbClient.db
          .update(siteBackups)
          .set({ restoreOperationId: restoreOp.id, restoreStatus: "running" })
          .where(eq(siteBackups.id, backupId));

        await app.outboxWorker.processPendingOnce();

        const [doneRestore] = await dbClient.db
          .select()
          .from(operations)
          .where(eq(operations.id, restoreOp.id));
        expect(doneRestore?.status).toBe("succeeded");
        expect(remoteBackupsActions).toEqual(["restore", "status"]);
        expect(remoteJobSpy).toHaveBeenCalled();
        expect(localBackupsSpy).not.toHaveBeenCalled();
        expect(localJobSpy).not.toHaveBeenCalled();
        expect(localDeploySpy).not.toHaveBeenCalled();
      } finally {
        disconnect();
      }
    });

    it("routes SiteRestoreService.readArchive to remote worker, preserves archive metadata on NODE_TUNNEL_OFFLINE, populates targetHostId on backup/restore/download/orphan-prune/mail-upgrade, and keeps failed backup error messages customer-safe", async () => {
      const remoteHostId = await insertRemoteHost({
        id: "host_backup_full_remote",
        hostname: "backup-full.test",
        ipv4Address: "10.0.95.1",
      });
      const remoteSim = new InMemoryDockerSimulatorAdapter();
      wireRemoteSimulator(new Map([[remoteHostId, remoteSim]]));
      let disconnect = connectTunnel(remoteHostId);

      const localBackupsSpy = vi.spyOn(localSim, "backups");
      const remoteBackupsActions: BackupsIpcRequest["action"][] = [];

      vi.spyOn(remoteSim, "backups").mockImplementation((async (
        req: BackupsIpcRequest,
      ): Promise<BackupsResultByAction[BackupsIpcRequest["action"]]> => {
        remoteBackupsActions.push(req.action);
        if (req.action === "readArchive") {
          const chunk: BackupArchiveChunk = {
            dataBase64: Buffer.from("PK-remote-zip-data").toString("base64"),
            size: 18,
            eof: true,
          };
          return chunk;
        }
        if (req.action === "forget") {
          return {
            jobId: req.jobId,
            state: "succeeded",
            snapshot: null,
            failure: null,
          };
        }
        return { busy: null };
      }) as DockerExecutorPort["backups"]);

      try {
        await upsertBackupSettings(dbClient.db, MASTER_KEY, {
          endpoint: "https://s3.example.test",
          bucket: "backups-bucket",
          region: "eu-central-1",
          prefix: "panel",
          accessKeyId: "AKIAEXAMPLE123",
          secretAccessKey: "secret-access-key-value",
          retentionDays: 1,
          scheduleHourUtc: 0,
          updatedByUserId: actorAdminId,
        });

        const createRes = await apiCall<AcceptedSiteEnvelope>("POST", "/v1/admin/sites", {
          token: adminToken,
          idempotencyKey: randomUUID(),
          body: {
            ...makeSitePayload("backup-routing-full", { hostId: remoteHostId }),
            ownerOrganizationId: orgAId,
          },
        });
        expect(createRes.status).toBe(202);
        const siteId = createRes.body.data.siteId;
        await app.outboxWorker.processPendingOnce();

        // 1. upgradeSitesToSiteMail populates targetHostId on service.deploy
        const [svcRow] = await dbClient.db
          .select()
          .from(serviceInstances)
          .where(eq(serviceInstances.siteId, siteId));
        const [curRev] = await dbClient.db
          .select()
          .from(stackRevisions)
          .where(eq(stackRevisions.id, svcRow!.currentRevisionId!));
        const { siteMail: _omitted, ...preSiteMailConfig } = (curRev?.declarativeConfig ?? {}) as Record<
          string,
          unknown
        >;
        await appendStackRevisionTransactional(dbClient.db, {
          serviceInstanceId: svcRow!.id,
          organizationId: orgAId,
          declarativeConfig: preSiteMailConfig,
          secretRefs: (curRev?.secretRefs ?? {}) as Record<string, string>,
        });
        const upgraded = await upgradeSitesToSiteMail(dbClient.db);
        expect(upgraded).toBeGreaterThanOrEqual(1);
        const [mailOp] = await dbClient.db
          .select()
          .from(operations)
          .where(
            and(
              eq(operations.resourceId, svcRow!.id),
              eq(operations.kind, "service.deploy"),
            ),
          );
        expect(mailOp?.targetHostId).toBe(remoteHostId);
        await app.outboxWorker.processPendingOnce();

        // Construct a linux-systemd SiteRestoreService & SiteBackupsService wired to the real NodeRouterService
        const baseConfig = app.nestApp.get<ControlPlaneRuntimeConfig>(CONTROL_PLANE_CONFIG_TOKEN);
        const linuxConfig: ControlPlaneRuntimeConfig = {
          ...baseConfig,
          runtimeBackend: "linux-systemd",
        };
        const restoreService = new SiteRestoreService(
          dbClient,
          localSim,
          linuxConfig,
          app.nodeRouter,
        );
        const [siteRow] = await dbClient.db.select().from(sites).where(eq(sites.id, siteId));
        const actor = {
          auth: { user: { id: actorAdminId } },
          req: { headers: {}, ip: "127.0.0.1" } as unknown as FastifyRequest,
          actionPrefix: "admin.site.backups" as const,
        } as Parameters<SiteRestoreService["restore"]>[1];

        // 2. SiteBackupsService.enqueueBackupTx populates targetHostId on site.backups.create
        const createdBkp = await dbClient.db.transaction((tx) =>
          SiteBackupsService.enqueueBackupTx(tx, {
            id: siteId,
            organizationId: orgAId,
            status: siteRow!.status,
          }, {
            kind: "manual",
            requestedByUserId: actorAdminId,
            idempotencyKey: randomUUID(),
          }),
        );
        const [createBkpOp] = await dbClient.db
          .select()
          .from(operations)
          .where(eq(operations.id, createdBkp.operationId));
        expect(createBkpOp?.targetHostId).toBe(remoteHostId);

        // Settle the backup op as failed via OutboxWorker when tunnel is offline and verify customer-safe message (zero hostId/tunnel leak)
        disconnect();
        const backupsApplier = app.nestApp.get(SiteBackupsApplier);
        backupsApplier.pollMs = 0;
        await app.outboxWorker.processPendingOnce();
        const [failedBkpOp] = await dbClient.db
          .select()
          .from(operations)
          .where(eq(operations.id, createdBkp.operationId));
        expect(failedBkpOp?.status).toBe("failed");
        expect(failedBkpOp?.errorCode).toBe("NODE_TUNNEL_OFFLINE");
        expect(failedBkpOp?.errorMessage).toBe(REMOTE_SITE_UNAVAILABLE_MSG);
        const bkpSteps = await dbClient.db
          .select()
          .from(operationSteps)
          .where(eq(operationSteps.operationId, createdBkp.operationId));
        for (const s of bkpSteps) {
          expect(s.message ?? "").not.toContain(remoteHostId);
          expect(s.message ?? "").not.toContain("Outbound tunnel");
          expect(s.message ?? "").not.toContain("docker-executor");
        }

        // Reconnect and mark a succeeded backup row for download + readArchive + restore tests
        disconnect = connectTunnel(remoteHostId);
        const { id: goodBackupId } = await insertSiteBackup(dbClient.db, {
          siteId,
          kind: "manual",
          status: "running",
          operationId: null,
        });
        await dbClient.db
          .update(siteBackups)
          .set({
            status: "succeeded",
            snapshotId: "c3d4e5f6",
            siteUrl: siteRow!.siteUrl,
            startedAt: new Date("2020-01-01T00:00:00.000Z"),
          })
          .where(eq(siteBackups.id, goodBackupId));

        // 3. prepareDownload populates targetHostId on site.backups.download
        const dlAccepted = await restoreService.prepareDownload(
          { id: siteId, organizationId: orgAId, status: "ready", name: siteRow!.name },
          actor,
          goodBackupId,
          randomUUID(),
        );
        const [dlOp] = await dbClient.db
          .select()
          .from(operations)
          .where(eq(operations.id, dlAccepted.operationId));
        expect(dlOp?.targetHostId).toBe(remoteHostId);

        // Settle archive row as ready so we can exercise readArchive online & offline
        await transitionOperation(dbClient.db, dlOp!.id, "processing");
        await settleOperation(dbClient.db, dlOp!.id, { status: "succeeded" });
        const futureExpiry = new Date(Date.now() + 60 * 60_000);
        await dbClient.db
          .update(siteBackups)
          .set({
            archiveStatus: "ready",
            archiveOperationId: dlOp!.id,
            archiveReadyUntil: futureExpiry,
          })
          .where(eq(siteBackups.id, goodBackupId));

        // 4. readArchive online routes exclusively to remoteSim (zero local calls!)
        localBackupsSpy.mockClear();
        remoteBackupsActions.length = 0;
        const chunk = await restoreService.readArchive(
          { id: siteId, organizationId: orgAId, status: "ready", name: siteRow!.name },
          actor,
          goodBackupId,
          { offset: 0, length: 65_536 },
        );
        expect(Buffer.from(chunk.dataBase64, "base64").toString("utf8")).toBe("PK-remote-zip-data");
        expect(remoteBackupsActions).toEqual(["readArchive"]);
        expect(localBackupsSpy).not.toHaveBeenCalled();

        // 5. readArchive while remote tunnel is offline throws retryable NODE_TUNNEL_OFFLINE WITHOUT clearing archive metadata!
        disconnect();
        await expect(
          restoreService.readArchive(
            { id: siteId, organizationId: orgAId, status: "ready", name: siteRow!.name },
            actor,
            goodBackupId,
            { offset: 0, length: 65_536 },
          ),
        ).rejects.toSatisfy(
          (err: unknown) =>
            err instanceof ControlPlaneError &&
            err.code === "NODE_TUNNEL_OFFLINE" &&
            err.retryable === true &&
            !err.message.includes(remoteHostId) &&
            !err.message.includes("Outbound tunnel") &&
            !err.message.includes("docker-executor"),
        );
        const [bkpAfterOfflineRead] = await dbClient.db
          .select()
          .from(siteBackups)
          .where(eq(siteBackups.id, goodBackupId));
        expect(bkpAfterOfflineRead?.archiveStatus).toBe("ready");
        expect(bkpAfterOfflineRead?.archiveOperationId).toBe(dlOp!.id);

        // 6. restore populates targetHostId on site.backups.restore
        disconnect = connectTunnel(remoteHostId);
        const restoreAccepted = await restoreService.restore(
          { id: siteId, organizationId: orgAId, status: "ready", name: siteRow!.name },
          actor,
          goodBackupId,
          { confirmName: siteRow!.name },
          randomUUID(),
        );
        const [rstOp] = await dbClient.db
          .select()
          .from(operations)
          .where(eq(operations.id, restoreAccepted.operationId));
        expect(rstOp?.targetHostId).toBe(remoteHostId);
        await transitionOperation(dbClient.db, rstOp!.id, "processing");
        await settleOperation(dbClient.db, rstOp!.id, { status: "succeeded" });

        // 7. Orphan deleted site prune: BackupSchedulerService populates targetHostId from last operation,
        // and SiteBackupsApplier routes forget to remoteSim (never silently falling back to localSim!).
        await dbClient.db.delete(sites).where(eq(sites.id, siteId));
        const appNightsStub = { run: vi.fn().mockResolvedValue(false) };
        const scheduler = new BackupSchedulerService(
          dbClient,
          linuxConfig,
          app.outboxWorker,
          appNightsStub as unknown as ConstructorParameters<typeof BackupSchedulerService>[3],
        );
        await scheduler.tick(new Date("2026-12-18T12:00:00.000Z"));

        const [pruneOp] = await dbClient.db
          .select()
          .from(operations)
          .where(
            and(
              eq(operations.resourceId, siteId),
              eq(operations.kind, "site.backups.prune"),
            ),
          );
        expect(pruneOp).toBeDefined();
        expect(pruneOp?.targetHostId).toBe(remoteHostId);

        localBackupsSpy.mockClear();
        remoteBackupsActions.length = 0;
        await app.outboxWorker.processPendingOnce();

        const [donePrune] = await dbClient.db
          .select()
          .from(operations)
          .where(eq(operations.id, pruneOp!.id));
        expect(donePrune?.status).toBe("succeeded");
        expect(remoteBackupsActions).toContain("forget");
        expect(localBackupsSpy).not.toHaveBeenCalled();
      } finally {
        disconnect();
      }
    });
  });
});
