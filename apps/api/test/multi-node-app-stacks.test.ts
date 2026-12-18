import { generateKeyPairSync, randomUUID } from "node:crypto";
import {
  APP_BUILT_IN_TEMPLATES,
  APP_IMAGE_ALLOWLIST,
  AdminAppStackDtoSchema,
  AdminAppStacksDtoSchema,
  AppStackDetailDtoSchema,
  AppStackSummaryDtoSchema,
  PLATFORM_OPS_ORG_ID,
  type AdminAppStackDto,
  type AdminAppStacksDto,
  type ApiErrorEnvelope,
  type BackupsIpcRequest,
  type BackupsResultByAction,
  type SharedReadinessReport,
} from "@hosting-panel/contracts";
import {
  DEFAULT_CLUSTER_ID,
  DEFAULT_FAULT_DOMAIN_ID,
  adminTerminalSessions,
  and,
  appStackBackupCopies,
  appStackBackupSchedules,
  appStackBackups,
  appStackComponents,
  appStackDeployments,
  appStackDomains,
  appStackLinks,
  appStackTaskRuns,
  appStackTaskSchedules,
  appStacks,
  auditEvents,
  backupPolicies,
  backupTargets,
  builtInAppTemplateItems,
  createDatabaseClient,
  createFaultDomain,
  createNodePool,
  createPoolAllocation,
  ensureBuiltInAppTemplates,
  eq,
  getPolicy,
  hostAllocations,
  hosts,
  insertS3Target,
  listAppStackBackupCopies,
  listAppStackLinkProvidersDue,
  membershipRoles,
  memberships,
  nodePools,
  operations,
  organizations,
  outboxEvents,
  poolAllocations,
  rotateTenantBackupKey,
  setPolicyTargets,
  sql,
  transitionOperation,
  users,
  type DatabaseClient,
} from "@hosting-panel/database";
import { InMemoryDockerSimulatorAdapter } from "@hosting-panel/docker-executor";
import type { DockerExecutorPort } from "@hosting-panel/executor-contracts";
import { InMemoryHostSimulatorAdapter } from "@hosting-panel/host-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import { enqueueAppStackPrune } from "../src/app-stacks/app-stack-backup-retention.js";
import { AppStackBackupsService } from "../src/app-stacks/app-stack-backups.service.js";
import { AppStackDownloadsService } from "../src/app-stacks/app-stack-downloads.service.js";
import { AppStackFilesService } from "../src/app-stacks/app-stack-files.service.js";
import { AppStackLinksApplier } from "../src/app-stacks/app-stack-links-applier.js";
import { AppStackNightlyBackupsService } from "../src/app-stacks/app-stack-nightly-backups.service.js";
import { AppStackObserverService } from "../src/app-stacks/app-stack-observer.service.js";
import { recoverAppStackOperation } from "../src/app-stacks/app-stack-recovery.js";
import { AppStackRuntime } from "../src/app-stacks/app-stack-runtime.js";
import { AppStackTaskRuntime } from "../src/app-stacks/app-stack-task-runtime.js";
import { AppStackTaskSchedulerService } from "../src/app-stacks/app-stack-task-scheduler.service.js";
import { AppStackTasksService } from "../src/app-stacks/app-stack-tasks.service.js";
import { hashPassword } from "../src/auth/password.js";
import { totpCodeAt } from "../src/auth/totp.js";
import { createServerAdmin, setupInstallation } from "../src/cli/accounts.js";
import { ControlPlaneError } from "../src/common/control-plane.error.js";
import { TenantBackupKeysService } from "../src/ha/tenant-backup-keys.service.js";
import { createControlPlaneApp, type ControlPlaneAppHandle } from "../src/index.js";
import { OutboxWorkerService } from "../src/runtime/outbox-worker.service.js";
import { RecoveryReadBound } from "../src/runtime/recovery-read-bound.js";
import type { DnsLookup } from "../src/sites/dns-check.js";
import { AdminTerminalService } from "../src/terminal/admin-terminal.service.js";
import { CONTROL_PLANE_CONFIG_TOKEN, type ControlPlaneRuntimeConfig } from "../src/tokens.js";
import { APP_TEST_ALLOWLIST, NOTES_DEMO_SOURCE } from "./fixtures/app-stack-harness.js";
import { skipPasswordChange } from "./fixtures/password-change.js";

const MASTER_KEY = Buffer.alloc(32, 13);
const PASSWORD = "correct horse battery";
const SETUP = {
  installationName: "Multi-Node App Stacks Test",
  hostHostname: "panel.test",
  hostIpv4: "10.0.0.1",
};

const LOCAL_BACKUP_TARGET_ID = `bkt_${"7".repeat(32)}`;
const HTTP_CACHE_TEMPLATE = APP_BUILT_IN_TEMPLATES.find((t) => t.slug === "http-cache")!;
const WORKER_STORAGE_TEMPLATE = APP_BUILT_IN_TEMPLATES.find((t) => t.slug === "worker-storage")!;
const WORDPRESS_TEMPLATE = APP_BUILT_IN_TEMPLATES.find((t) => t.slug === "wordpress-mariadb")!;
const VALKEY_TEMPLATE = APP_BUILT_IN_TEMPLATES.find((t) => t.slug === "valkey")!;
const WORKER_TASKS_SOURCE = `${WORKER_STORAGE_TEMPLATE.source.trimEnd()}
x-hp-tasks:
  - key: save
    label: Save snapshot
    description: Persist store to disk.
    service: storage
    command: ["valkey-cli", "BGSAVE"]
`;

interface StackCreateAccepted {
  readonly data: {
    readonly stackId: string;
    readonly operationId: string | null;
    readonly revisionId: string | null;
    readonly status: string;
  };
}

interface BackupAccepted {
  readonly data: {
    readonly stackId: string;
    readonly backupId: string;
    readonly operationId: string;
  };
}

interface OperationAccepted {
  readonly data: {
    readonly operationId: string;
  };
}

interface TaskRunAccepted {
  readonly data: {
    readonly runId: string;
    readonly operationId: string;
  };
}

function makeSharedReadiness(ready = true): SharedReadinessReport {
  return {
    ready,
    checkedAt: "2026-12-18T12:00:00.000Z",
    diskQuotaBackend: ready ? "xfs-pquota" : "none",
    gates: {
      diskQuota: { passed: ready, detail: ready ? "XFS pquota active" : "Missing pquota" },
      cgroupV2: { passed: true, detail: "cgroup v2 unified" },
      usernsAndHardening: { passed: true, detail: "userns-remap active" },
      isolatedNetworks: { passed: true, detail: "nftables isolation active" },
      catalogOnlyPolicy: { passed: true, detail: "catalog-only enforced" },
    },
  };
}

/**
 * Wraps a simulator behind the tunnel availability bit so tests can toggle remote connectivity
 * dynamically while keeping full StackExecutorPort / Task / Files / Terminal / Backups capabilities.
 */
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

/** Records every method invocation on the local simulator to prove zero fallback for remote stacks. */
function createRecordingExecutor(
  sim: InMemoryDockerSimulatorAdapter,
  calls: string[],
): DockerExecutorPort {
  return new Proxy<DockerExecutorPort>(sim, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver) as unknown;
      if (typeof value === "function") {
        const name = String(prop);
        return (...args: unknown[]) => {
          calls.push(name);
          return (value as (...fnArgs: unknown[]) => unknown).apply(target, args);
        };
      }
      return value;
    },
  });
}

interface MultiNodeAppHarness {
  readonly dbClient: DatabaseClient;
  readonly app: ControlPlaneAppHandle;
  readonly localSim: InMemoryDockerSimulatorAdapter;
  readonly localCalls: string[];
  readonly localHostId: string;
  readonly installationId: string;
  readonly adminToken: string;
  readonly adminUserId: string;
  readonly adminTotpSecret: string;
  readonly orgAId: string;
  readonly orgAToken: string;
  readonly orgUnassignedId: string;
  readonly orgUnassignedToken: string;
  readonly remoteSims: Map<string, InMemoryDockerSimulatorAdapter>;
  api<T = unknown>(
    method: string,
    urlPath: string,
    options: {
      readonly token: string;
      readonly body?: unknown;
      readonly idempotencyKey?: string;
    },
  ): Promise<{ status: number; body: T; raw: string }>;
  publishTemplate(source: string, slug?: string): Promise<{ templateId: string; versionId: string }>;
  insertRemoteHost(opts: {
    readonly id: string;
    readonly hostname: string;
    readonly ipv4Address: string;
    readonly publicIpv4?: string | null;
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
  }): Promise<InMemoryDockerSimulatorAdapter>;
  connectTunnel(hostId: string): () => void;
  drainOutbox(limit?: number): Promise<void>;
  close(): Promise<void>;
}

async function startMultiNodeAppHarness(options?: {
  readonly runtimeBackend?: "local-simulator" | "linux-systemd";
  readonly dnsLookup?: DnsLookup;
}): Promise<MultiNodeAppHarness> {
  const dbClient = createDatabaseClient({ mode: "pglite" });
  await dbClient.migrate();
  const setup = await setupInstallation(dbClient.db, SETUP);
  const admin = await createServerAdmin(dbClient.db, MASTER_KEY, {
    email: "admin@panel.test",
    name: "Admin",
    password: PASSWORD,
  });

  const localSim = new InMemoryDockerSimulatorAdapter();
  const localCalls: string[] = [];
  const recordedLocal = createRecordingExecutor(localSim, localCalls);
  const installed = options?.runtimeBackend === "linux-systemd";

  const app = await createControlPlaneApp({
    listen: true,
    host: "127.0.0.1",
    port: 0,
    databaseClient: dbClient,
    secretsMasterKey: MASTER_KEY,
    ...(installed
      ? {
          runtimeBackend: "linux-systemd" as const,
          hostAgent: new InMemoryHostSimulatorAdapter(),
          jwtSigningKeyPem: generateKeyPairSync("rsa", { modulusLength: 2048 })
            .privateKey.export({ type: "pkcs8", format: "pem" })
            .toString(),
        }
      : {
          runtimeBackend: "local-simulator" as const,
          hostAgent: new InMemoryHostSimulatorAdapter(),
        }),
    dockerExecutor: recordedLocal,
    autoProcessOutbox: false,
    outboxPollIntervalMs: null,
    driftReconcileIntervalMs: null,
    domainReconcileIntervalMs: null,
    mailRelayRetryIntervalMs: null,
    sftpRetryIntervalMs: null,
    backupScheduleIntervalMs: null,
    tlsConvergeIntervalMs: null,
    notificationsIntervalMs: null,
    appTaskScheduleIntervalMs: null,
    terminalSweepIntervalMs: null,
    recoverUnknownOnStart: false,
    appFeatures: { applicationTemplatesAvailable: true, applicationStacksAvailable: true },
    appTemplateValidation: { allowlist: [...APP_TEST_ALLOWLIST, ...APP_IMAGE_ALLOWLIST] },
    ...(options?.dnsLookup ? { dnsLookup: options.dnsLookup } : {}),
  });

  await ensureBuiltInAppTemplates(dbClient.db, builtInAppTemplateItems());
  await dbClient.db
    .insert(organizations)
    .values({
      id: PLATFORM_OPS_ORG_ID,
      platformInstallationId: setup.installationId,
      name: "Platform Operations",
      slug: "platform-operations",
      status: "active",
    })
    .onConflictDoNothing();

  const api: MultiNodeAppHarness["api"] = async <T = unknown>(
    method: string,
    urlPath: string,
    opts: { readonly token: string; readonly body?: unknown; readonly idempotencyKey?: string },
  ) => {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${opts.token}`,
    };
    if (opts.body !== undefined) headers["Content-Type"] = "application/json";
    if (opts.idempotencyKey) headers["Idempotency-Key"] = opts.idempotencyKey;
    const res = await fetch(`${app.baseUrl!}${urlPath}`, {
      method,
      headers,
      body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
    });
    const raw = await res.text();
    return { status: res.status, raw, body: (raw ? (JSON.parse(raw) as unknown) : {}) as T };
  };

  const login = async (email: string, password: string, totpSecret?: string): Promise<string> => {
    const res = await fetch(`${app.baseUrl!}/v1/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        email,
        password,
        ...(totpSecret ? { totpCode: totpCodeAt(totpSecret, Math.floor(Date.now() / 30_000)) } : {}),
      }),
    });
    expect(res.status).toBe(200);
    const json = (await res.json()) as { data: { accessToken: string } };
    return json.data.accessToken;
  };

  const adminToken = await login("admin@panel.test", PASSWORD, admin.totpSecretBase32);

  // Customer A: allocated on local host
  const createdA = await api<{ data: { organizationId: string; temporaryPassword: string } }>(
    "POST",
    "/v1/admin/customer-account",
    {
      token: adminToken,
      body: {
        organizationName: "Alpha Apps Co",
        ownerEmail: "alpha@apps.test",
        ownerName: "Alpha Owner",
      },
    },
  );
  expect(createdA.status, createdA.raw).toBe(201);
  const orgAId = createdA.body.data.organizationId;
  await skipPasswordChange(dbClient.db, "alpha@apps.test");
  const orgAToken = await login("alpha@apps.test", createdA.body.data.temporaryPassword);

  // Customer Unassigned: active org with NO host_allocations row (tests admin onboarding onto a remote host/pool)
  const orgUnassignedId = `org_new_${randomUUID().replace(/-/g, "").slice(0, 8)}`;
  await dbClient.db.insert(organizations).values({
    id: orgUnassignedId,
    platformInstallationId: setup.installationId,
    name: "Fresh Customer Co",
    slug: `fresh-co-${orgUnassignedId.slice(-6)}`,
    status: "active",
  });
  const freshUserId = `usr_${randomUUID()}`;
  const freshMembershipId = `mem_${randomUUID()}`;
  const freshEmail = `fresh-${freshUserId.slice(-6)}@apps.test`;
  await dbClient.db.insert(users).values({
    id: freshUserId,
    email: freshEmail,
    name: "Fresh Owner",
    passwordHash: await hashPassword(PASSWORD),
  });
  await dbClient.db.insert(memberships).values({
    id: freshMembershipId,
    organizationId: orgUnassignedId,
    userId: freshUserId,
  });
  await dbClient.db.insert(membershipRoles).values({
    id: `mrl_${randomUUID()}`,
    membershipId: freshMembershipId,
    roleId: "role_customer_owner",
  });
  const orgUnassignedToken = await login(freshEmail, PASSWORD);

  const remoteSims = new Map<string, InMemoryDockerSimulatorAdapter>();
  const originalGetExecutor = app.nodeRouter.getExecutorForHost.bind(app.nodeRouter);
  vi.spyOn(app.nodeRouter, "getExecutorForHost").mockImplementation(async (hostId: string) => {
    const sim = remoteSims.get(hostId);
    if (sim) {
      await originalGetExecutor(hostId);
      return createTunnelBackedSimulator(sim, () =>
        app.nodeTunnelHub.isConnected(hostId, "docker-executor"),
      );
    }
    return originalGetExecutor(hostId);
  });

  const publishTemplate: MultiNodeAppHarness["publishTemplate"] = async (
    source,
    slug = `tpl-${randomUUID().slice(0, 8)}`,
  ) => {
    const created = await api<{ data: { id: string; defaultVersionId: string } }>(
      "POST",
      "/v1/admin/app-templates",
      { token: adminToken, body: { slug, source } },
    );
    expect(created.status, created.raw).toBe(201);
    const enabled = await api("PATCH", `/v1/admin/app-templates/${created.body.data.id}`, {
      token: adminToken,
      body: { enabled: true },
    });
    expect(enabled.status, enabled.raw).toBe(200);
    return { templateId: created.body.data.id, versionId: created.body.data.defaultVersionId };
  };

  const insertRemoteHost: MultiNodeAppHarness["insertRemoteHost"] = async (opts) => {
    await dbClient.db.insert(hosts).values({
      id: opts.id,
      platformInstallationId: setup.installationId,
      clusterId: DEFAULT_CLUSTER_ID,
      faultDomainId: opts.faultDomainId ?? DEFAULT_FAULT_DOMAIN_ID,
      nodePoolId: opts.nodePoolId ?? null,
      name: opts.hostname,
      hostname: opts.hostname,
      ipv4Address: opts.ipv4Address,
      publicIpv4: opts.publicIpv4 ?? null,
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
    const sim = new InMemoryDockerSimulatorAdapter();
    remoteSims.set(opts.id, sim);
    return sim;
  };

  const connectTunnel = (hostId: string): (() => void) =>
    app.nodeTunnelHub.registerStream(
      hostId,
      "docker-executor",
      () => undefined,
      () => undefined,
    );

  const worker = app.nestApp.get(OutboxWorkerService);
  const drainOutbox = async (limit = 10): Promise<void> => {
    for (let i = 0; i < limit; i += 1) {
      const result = await worker.processPendingOnce(10);
      if (result.claimed === 0) break;
    }
  };

  return {
    dbClient,
    app,
    localSim,
    localCalls,
    localHostId: setup.hostId,
    installationId: setup.installationId,
    adminToken,
    adminUserId: admin.userId,
    adminTotpSecret: admin.totpSecretBase32,
    orgAId,
    orgAToken,
    orgUnassignedId,
    orgUnassignedToken,
    remoteSims,
    api,
    publishTemplate,
    insertRemoteHost,
    connectTunnel,
    drainOutbox,
    async close() {
      vi.restoreAllMocks();
      await app.close();
      await dbClient.close();
    },
  };
}

describe("M1-B Wave 2C — Multi-Node App Stacks Placement, Remote Execution, Per-Tenant Backups & Terminal", () => {
  let h: MultiNodeAppHarness | null = null;

  afterEach(async () => {
    if (h) {
      await h.close();
      h = null;
    }
  });

  describe("1. Placement (hostId / nodePoolId), authorization, new customer onboarding, idempotency & admin host metadata", () => {
    it("supports admin explicit hostId placement for a brand-new customer without prior host_allocations, stamps targetHostId, enriches admin DTOs, and hides host fields from customer DTOs", async () => {
      h = await startMultiNodeAppHarness();
      const { versionId } = await h.publishTemplate(HTTP_CACHE_TEMPLATE.source);

      // Without hostId/nodePoolId, an unassigned customer is still refused.
      const refusedNoHost = await h.api<ApiErrorEnvelope>("POST", "/v1/admin/app-stacks", {
        token: h.adminToken,
        idempotencyKey: "unassigned-no-host",
        body: {
          ownerOrganizationId: h.orgUnassignedId,
          templateVersionId: versionId,
          name: "Needs Server",
          deploy: true,
        },
      });
      expect(refusedNoHost.status, refusedNoHost.raw).toBe(404);

      const fd = await createFaultDomain(h.dbClient.db, {
        clusterId: DEFAULT_CLUSTER_ID,
        name: "rack-eu-west-1",
        slug: "rack-eu-west-1",
      });
      await h.insertRemoteHost({
        id: "hst_remote_new_cust",
        hostname: "worker-eu-1.test",
        ipv4Address: "10.20.0.10",
        faultDomainId: fd.id,
      });

      // Disconnected remote host is rejected with 503 NODE_TUNNEL_OFFLINE (opaque message, never leaks hostId).
      const offline = await h.api<ApiErrorEnvelope>("POST", "/v1/admin/app-stacks", {
        token: h.adminToken,
        idempotencyKey: "remote-offline-create",
        body: {
          ownerOrganizationId: h.orgUnassignedId,
          templateVersionId: versionId,
          name: "Fresh Remote App",
          deploy: true,
          hostId: "hst_remote_new_cust",
        },
      });
      expect(offline.status, offline.raw).toBe(503);
      expect(offline.body.error.code).toBe("NODE_TUNNEL_OFFLINE");
      expect(offline.body.error.retryable).toBe(true);
      expect(offline.raw).not.toContain("hst_remote_new_cust");

      // Connect tunnel and create stack for the previously-unassigned customer.
      const disconnect = h.connectTunnel("hst_remote_new_cust");
      const created = await h.api<StackCreateAccepted>("POST", "/v1/admin/app-stacks", {
        token: h.adminToken,
        idempotencyKey: "remote-online-create",
        body: {
          ownerOrganizationId: h.orgUnassignedId,
          templateVersionId: versionId,
          name: "Fresh Remote App",
          deploy: true,
          hostId: "hst_remote_new_cust",
        },
      });
      expect(created.status, created.raw).toBe(202);
      const { stackId, operationId } = created.body.data;
      expect(operationId).toBeTruthy();

      // Verify DB placement + operations.targetHostId stamped.
      const [opRow] = await h.dbClient.db
        .select()
        .from(operations)
        .where(eq(operations.id, operationId!));
      expect(opRow?.targetHostId).toBe("hst_remote_new_cust");

      const [allocRow] = await h.dbClient.db
        .select()
        .from(hostAllocations)
        .where(
          and(
            eq(hostAllocations.organizationId, h.orgUnassignedId),
            eq(hostAllocations.hostId, "hst_remote_new_cust"),
          ),
        );
      expect(allocRow?.status).toBe("active");

      // Idempotent replay runs BEFORE placement resolution: disconnecting tunnel must STILL replay cleanly!
      disconnect();
      const replayed = await h.api<StackCreateAccepted>("POST", "/v1/admin/app-stacks", {
        token: h.adminToken,
        idempotencyKey: "remote-online-create",
        body: {
          ownerOrganizationId: h.orgUnassignedId,
          templateVersionId: versionId,
          name: "Fresh Remote App",
          deploy: true,
          hostId: "hst_remote_new_cust",
        },
      });
      expect(replayed.status, replayed.raw).toBe(202);
      expect(replayed.body.data.stackId).toBe(stackId);
      expect(replayed.body.data.operationId).toBe(operationId);

      // Admin list DTO exposes hostId, hostHostname, nodePoolId, faultDomainName.
      const adminList = await h.api<{ data: AdminAppStacksDto }>("GET", "/v1/admin/app-stacks", {
        token: h.adminToken,
      });
      expect(adminList.status, adminList.raw).toBe(200);
      const parsedList = AdminAppStacksDtoSchema.parse(adminList.body.data);
      const listed = parsedList.stacks.find((s) => s.id === stackId);
      expect(listed).toMatchObject({
        id: stackId,
        hostId: "hst_remote_new_cust",
        hostHostname: "worker-eu-1.test",
        nodePoolId: null,
        faultDomainName: "rack-eu-west-1",
      });

      // Admin detail DTO exposes hostId, hostHostname, nodePoolId, faultDomainName.
      const adminDetail = await h.api<{ data: AdminAppStackDto }>(
        "GET",
        `/v1/admin/app-stacks/${stackId}`,
        { token: h.adminToken },
      );
      expect(adminDetail.status, adminDetail.raw).toBe(200);
      const parsedDetail = AdminAppStackDtoSchema.parse(adminDetail.body.data);
      expect(parsedDetail).toMatchObject({
        id: stackId,
        hostId: "hst_remote_new_cust",
        hostHostname: "worker-eu-1.test",
        nodePoolId: null,
        faultDomainName: "rack-eu-west-1",
      });

      // Customer list & detail DTOs MUST NEVER expose hostId, hostHostname, or faultDomainName.
      const custList = await h.api<{ data: Record<string, unknown>[] }>(
        "GET",
        `/v1/organizations/${h.orgUnassignedId}/app-stacks`,
        { token: h.orgUnassignedToken },
      );
      expect(custList.status, custList.raw).toBe(200);
      const custSummary = custList.body.data.find((s) => s["id"] === stackId)!;
      AppStackSummaryDtoSchema.parse(custSummary);
      expect(custSummary).not.toHaveProperty("hostId");
      expect(custSummary).not.toHaveProperty("hostHostname");
      expect(custSummary).not.toHaveProperty("faultDomainName");

      const custDetail = await h.api<{ data: Record<string, unknown> }>(
        "GET",
        `/v1/organizations/${h.orgUnassignedId}/app-stacks/${stackId}`,
        { token: h.orgUnassignedToken },
      );
      expect(custDetail.status, custDetail.raw).toBe(200);
      AppStackDetailDtoSchema.parse(custDetail.body.data);
      expect(custDetail.body.data).not.toHaveProperty("hostId");
      expect(custDetail.body.data).not.toHaveProperty("hostHostname");
      expect(custDetail.body.data).not.toHaveProperty("faultDomainName");
    });

    it("enforces host/pool validation rules, customer placement authorization without existence leaks, and pool replica scheduling", async () => {
      h = await startMultiNodeAppHarness();
      const { versionId } = await h.publishTemplate(NOTES_DEMO_SOURCE);
      const { versionId: webVersionId } = await h.publishTemplate(HTTP_CACHE_TEMPLATE.source);

      // 1. Both hostId and nodePoolId -> 400 placement_conflict.
      const conflict = await h.api<ApiErrorEnvelope>("POST", "/v1/admin/app-stacks", {
        token: h.adminToken,
        idempotencyKey: "conflict-both",
        body: {
          ownerOrganizationId: h.orgAId,
          templateVersionId: webVersionId,
          name: "Both",
          deploy: false,
          hostId: h.localHostId,
          nodePoolId: "np_fake",
        },
      });
      expect(conflict.status, conflict.raw).toBe(400);
      expect(conflict.body.error.code).toBe("VALIDATION_ERROR");
      expect(conflict.body.error.details).toContainEqual(
        expect.objectContaining({ reason: "placement_conflict" }),
      );

      // 2. Host validation matrix (admin): not found, revoked, pending enrollment, not ready, non-worker.
      const notFound = await h.api<ApiErrorEnvelope>("POST", "/v1/admin/app-stacks", {
        token: h.adminToken,
        idempotencyKey: "host-missing",
        body: {
          ownerOrganizationId: h.orgAId,
          templateVersionId: webVersionId,
          name: "Missing",
          deploy: false,
          hostId: "hst_does_not_exist_99",
        },
      });
      expect(notFound.status).toBe(404);
      expect(notFound.body.error.details).toContainEqual(
        expect.objectContaining({ reason: "host_not_found" }),
      );
      expect(notFound.raw).not.toContain("hst_does_not_exist_99");

      await h.insertRemoteHost({
        id: "hst_revoked",
        hostname: "revoked.test",
        ipv4Address: "10.20.1.1",
        enrollmentStatus: "revoked",
      });
      const revoked = await h.api<ApiErrorEnvelope>("POST", "/v1/admin/app-stacks", {
        token: h.adminToken,
        idempotencyKey: "host-revoked",
        body: {
          ownerOrganizationId: h.orgAId,
          templateVersionId: webVersionId,
          name: "Revoked",
          deploy: false,
          hostId: "hst_revoked",
        },
      });
      expect(revoked.status).toBe(403);
      expect(revoked.body.error.details).toContainEqual(
        expect.objectContaining({ reason: "host_revoked" }),
      );
      expect(revoked.raw).not.toContain("hst_revoked");

      await h.insertRemoteHost({
        id: "hst_pending",
        hostname: "pending.test",
        ipv4Address: "10.20.1.2",
        enrollmentStatus: "pending",
      });
      const pending = await h.api<ApiErrorEnvelope>("POST", "/v1/admin/app-stacks", {
        token: h.adminToken,
        idempotencyKey: "host-pending",
        body: {
          ownerOrganizationId: h.orgAId,
          templateVersionId: webVersionId,
          name: "Pending",
          deploy: false,
          hostId: "hst_pending",
        },
      });
      expect(pending.status).toBe(403);
      expect(pending.body.error.details).toContainEqual(
        expect.objectContaining({ reason: "host_not_enrolled" }),
      );

      await h.insertRemoteHost({
        id: "hst_maint",
        hostname: "maint.test",
        ipv4Address: "10.20.1.3",
        status: "maintenance",
      });
      const notReady = await h.api<ApiErrorEnvelope>("POST", "/v1/admin/app-stacks", {
        token: h.adminToken,
        idempotencyKey: "host-maint",
        body: {
          ownerOrganizationId: h.orgAId,
          templateVersionId: webVersionId,
          name: "Maint",
          deploy: false,
          hostId: "hst_maint",
        },
      });
      expect(notReady.status).toBe(403);
      expect(notReady.body.error.details).toContainEqual(
        expect.objectContaining({ reason: "host_not_ready" }),
      );

      await h.insertRemoteHost({
        id: "hst_edge_only",
        hostname: "edge.test",
        ipv4Address: "10.20.1.4",
        nodeRoles: ["edge"],
      });
      const notWorker = await h.api<ApiErrorEnvelope>("POST", "/v1/admin/app-stacks", {
        token: h.adminToken,
        idempotencyKey: "host-edge",
        body: {
          ownerOrganizationId: h.orgAId,
          templateVersionId: webVersionId,
          name: "Edge",
          deploy: false,
          hostId: "hst_edge_only",
        },
      });
      expect(notWorker.status).toBe(403);
      expect(notWorker.body.error.details).toContainEqual(
        expect.objectContaining({ reason: "host_not_worker" }),
      );

      // 3. Customer authorization: unallocated or non-existent hostId -> identical 403 placement_not_allowed (no existence leak!).
      await h.insertRemoteHost({
        id: "hst_other_worker",
        hostname: "other-worker.test",
        ipv4Address: "10.20.1.5",
      });
      const disconnectOther = h.connectTunnel("hst_other_worker");
      const custDeniedExisting = await h.api<ApiErrorEnvelope>(
        "POST",
        `/v1/organizations/${h.orgAId}/app-stacks`,
        {
          token: h.orgAToken,
          idempotencyKey: "cust-denied-host-1",
          body: { templateVersionId: webVersionId, name: "Denied 1", deploy: false, hostId: "hst_other_worker" },
        },
      );
      const custDeniedGhost = await h.api<ApiErrorEnvelope>(
        "POST",
        `/v1/organizations/${h.orgAId}/app-stacks`,
        {
          token: h.orgAToken,
          idempotencyKey: "cust-denied-host-2",
          body: { templateVersionId: webVersionId, name: "Denied 2", deploy: false, hostId: "hst_ghost_xyz" },
        },
      );
      expect(custDeniedExisting.status).toBe(403);
      expect(custDeniedGhost.status).toBe(403);
      expect(custDeniedExisting.body.error.code).toBe("HOST_POLICY_DENIED");
      expect(custDeniedGhost.body.error.code).toBe("HOST_POLICY_DENIED");
      expect(custDeniedExisting.body.error.details).toContainEqual(
        expect.objectContaining({ reason: "placement_not_allowed" }),
      );
      expect(custDeniedGhost.body.error.details).toContainEqual(
        expect.objectContaining({ reason: "placement_not_allowed" }),
      );
      expect(custDeniedExisting.raw).not.toContain("hst_other_worker");
      expect(custDeniedGhost.raw).not.toContain("hst_ghost_xyz");
      disconnectOther();

      // Customer supplying their OWN allocated host succeeds.
      const custAllowedHost = await h.api<StackCreateAccepted>(
        "POST",
        `/v1/organizations/${h.orgAId}/app-stacks`,
        {
          token: h.orgAToken,
          idempotencyKey: "cust-own-host",
          body: {
            templateVersionId: webVersionId,
            name: "Customer Own Host",
            hostId: h.localHostId,
            deploy: false,
          },
        },
      );
      expect(custAllowedHost.status, custAllowedHost.raw).toBe(201);

      // 4. Node pool placement, capacity checks & customer pool authorization.
      const fdPool = await createFaultDomain(h.dbClient.db, {
        clusterId: DEFAULT_CLUSTER_ID,
        name: "rack-pool-1",
        slug: "rack-pool-1",
      });
      const sharedPool = await createNodePool(h.dbClient.db, {
        clusterId: DEFAULT_CLUSTER_ID,
        name: "shared-apps-pool",
        slug: "shared-apps-pool",
        isolationPolicy: "shared",
      });
      const dedicatedOtherPool = await createNodePool(h.dbClient.db, {
        clusterId: DEFAULT_CLUSTER_ID,
        name: "other-org-pool",
        slug: "other-org-pool",
        isolationPolicy: "dedicated",
        dedicatedOrganizationId: h.orgUnassignedId,
      });

      // Customer denied on unallocated sharedPool and dedicatedOtherPool.
      const custPoolDenied = await h.api<ApiErrorEnvelope>(
        "POST",
        `/v1/organizations/${h.orgAId}/app-stacks`,
        {
          token: h.orgAToken,
          idempotencyKey: "cust-pool-denied",
          body: {
            templateVersionId: webVersionId,
            name: "No Pool Grant",
            deploy: false,
            nodePoolId: sharedPool.id,
          },
        },
      );
      expect(custPoolDenied.status).toBe(403);
      expect(custPoolDenied.body.error.details).toContainEqual(
        expect.objectContaining({ reason: "placement_not_allowed" }),
      );

      // Admin denied on dedicated pool owned by another organization.
      const adminWrongOrgPool = await h.api<ApiErrorEnvelope>("POST", "/v1/admin/app-stacks", {
        token: h.adminToken,
        idempotencyKey: "admin-dedicated-occupied",
        body: {
          ownerOrganizationId: h.orgAId,
          templateVersionId: webVersionId,
          name: "Wrong Org Pool",
          deploy: false,
          nodePoolId: dedicatedOtherPool.id,
        },
      });
      expect(adminWrongOrgPool.status).toBe(409);
      expect(adminWrongOrgPool.body.error.details).toContainEqual(
        expect.objectContaining({ reason: "dedicated_host_occupied" }),
      );

      // Add two shared workers to sharedPool: w1 offline, w2 tiny (too small for NOTES_DEMO 1500m CPU), w3 fits!
      await h.insertRemoteHost({
        id: "hst_pool_offline",
        hostname: "pool-offline.test",
        ipv4Address: "10.20.2.1",
        hostingMode: "shared",
        nodePoolId: sharedPool.id,
        faultDomainId: fdPool.id,
        sharedReadinessSnapshot: makeSharedReadiness(true),
        totalCpuMilli: 8_000,
        totalMemoryBytes: "17179869184",
      });
      await h.insertRemoteHost({
        id: "hst_pool_tiny",
        hostname: "pool-tiny.test",
        ipv4Address: "10.20.2.2",
        hostingMode: "shared",
        nodePoolId: sharedPool.id,
        faultDomainId: fdPool.id,
        sharedReadinessSnapshot: makeSharedReadiness(true),
        totalCpuMilli: 500, // Too small for NOTES_DEMO (1500m)
        totalMemoryBytes: "536870912",
      });
      const disconnectTiny = h.connectTunnel("hst_pool_tiny");

      // Grant customer A a pool_allocations row on sharedPool.
      const poolAlloc = await createPoolAllocation(h.dbClient.db, {
        nodePoolId: sharedPool.id,
        organizationId: h.orgAId,
        maxWorkloads: 10,
        maxReplicas: 10,
        maxCpuMilli: 16_000,
        maxMemoryBytes: 34_359_738_368,
        maxStorageBytes: 214_748_364_800,
      });

      // With only offline + tiny workers, NOTES_DEMO (1500m CPU, 768 MiB) must fail with pool_no_eligible_hosts.
      const noFit = await h.api<ApiErrorEnvelope>(
        "POST",
        `/v1/organizations/${h.orgAId}/app-stacks`,
        {
          token: h.orgAToken,
          idempotencyKey: "pool-no-fit",
          body: {
            templateVersionId: versionId,
            name: "Too Big For Tiny",
            nodePoolId: sharedPool.id,
            deploy: false,
          },
        },
      );
      expect(noFit.status, noFit.raw).toBe(403);
      expect(noFit.body.error.code).toBe("HOST_POLICY_DENIED");
      expect(noFit.body.error.details).toContainEqual(
        expect.objectContaining({ reason: "pool_no_eligible_hosts" }),
      );

      // Now add a spacious connected worker to sharedPool; customer placement succeeds onto it!
      await h.insertRemoteHost({
        id: "hst_pool_fit",
        hostname: "pool-fit.test",
        ipv4Address: "10.20.2.3",
        hostingMode: "shared",
        nodePoolId: sharedPool.id,
        faultDomainId: fdPool.id,
        sharedReadinessSnapshot: makeSharedReadiness(true),
        totalCpuMilli: 8_000,
        totalMemoryBytes: "17179869184",
      });
      const disconnectFit = h.connectTunnel("hst_pool_fit");

      const placedInPool = await h.api<StackCreateAccepted>(
        "POST",
        `/v1/organizations/${h.orgAId}/app-stacks`,
        {
          token: h.orgAToken,
          idempotencyKey: "pool-fit-ok",
          body: {
            templateVersionId: versionId,
            name: "Placed In Pool",
            nodePoolId: sharedPool.id,
            deploy: false,
          },
        },
      );
      expect(placedInPool.status, placedInPool.raw).toBe(201);
      const poolStackId = placedInPool.body.data.stackId;

      const [stackRow] = await h.dbClient.db
        .select()
        .from(appStacks)
        .where(eq(appStacks.id, poolStackId));
      expect(stackRow?.nodePoolId).toBe(sharedPool.id);
      expect(stackRow?.poolAllocationId).toBe(poolAlloc.id);

      const detailRes = await h.api<{ data: AdminAppStackDto }>(
        "GET",
        `/v1/admin/app-stacks/${poolStackId}`,
        { token: h.adminToken },
      );
      expect(detailRes.status).toBe(200);
      expect(detailRes.body.data).toMatchObject({
        hostId: "hst_pool_fit",
        hostHostname: "pool-fit.test",
        nodePoolId: sharedPool.id,
        faultDomainName: "rack-pool-1",
      });

      disconnectTiny();
      disconnectFit();
    });

    it("closes customer nodePoolId TOCTOU inside the transaction when pool allocation is revoked, host moves pools, or pool becomes inactive", async () => {
      h = await startMultiNodeAppHarness();
      const { versionId } = await h.publishTemplate(HTTP_CACHE_TEMPLATE.source);

      const pool = await createNodePool(h.dbClient.db, {
        clusterId: DEFAULT_CLUSTER_ID,
        name: "toctou-shared-pool",
        slug: "toctou-shared-pool",
        isolationPolicy: "shared",
      });
      await h.insertRemoteHost({
        id: "hst_toctou_pool_1",
        hostname: "toctou-pool-1.test",
        ipv4Address: "10.20.9.1",
        hostingMode: "shared",
        nodePoolId: pool.id,
        sharedReadinessSnapshot: makeSharedReadiness(true),
      });
      const disconnect = h.connectTunnel("hst_toctou_pool_1");
      try {
        const poolAlloc = await createPoolAllocation(h.dbClient.db, {
          nodePoolId: pool.id,
          organizationId: h.orgAId,
          maxWorkloads: 10,
          maxReplicas: 10,
          maxCpuMilli: 16_000,
          maxMemoryBytes: 34_359_738_368,
          maxStorageBytes: 214_748_364_800,
        });

        const harness = h;
        const origTx = harness.dbClient.db.transaction.bind(harness.dbClient.db);
        const interceptBeforeWrite = (mutateBeforeTx: () => Promise<void>) => {
          vi.spyOn(harness.dbClient.db, "transaction").mockImplementationOnce((async (
            cb: Parameters<typeof origTx>[0],
            config?: Parameters<typeof origTx>[1],
          ) => {
            await mutateBeforeTx();
            return origTx(cb, config);
          }) as typeof origTx);
        };

        // 1) Pool allocation released between preflight and tx -> 403 placement_not_allowed, rolled back cleanly!
        interceptBeforeWrite(async () => {
          await harness.dbClient.db
            .update(poolAllocations)
            .set({ status: "released" })
            .where(eq(poolAllocations.id, poolAlloc.id));
        });
        const revokedRes = await harness.api<ApiErrorEnvelope>(
          "POST",
          `/v1/organizations/${harness.orgAId}/app-stacks`,
          {
            token: harness.orgAToken,
            idempotencyKey: "toctou-revoked-alloc",
            body: {
              templateVersionId: versionId,
              name: "Revoked Race",
              nodePoolId: pool.id,
              deploy: false,
            },
          },
        );
        expect(revokedRes.status, revokedRes.raw).toBe(403);
        expect(revokedRes.body.error.code).toBe("HOST_POLICY_DENIED");
        expect(revokedRes.body.error.details).toContainEqual(
          expect.objectContaining({ field: "nodePoolId", reason: "placement_not_allowed" }),
        );
        expect(
          await harness.dbClient.db
            .select()
            .from(hostAllocations)
            .where(
              and(
                eq(hostAllocations.organizationId, harness.orgAId),
                eq(hostAllocations.hostId, "hst_toctou_pool_1"),
              ),
            ),
        ).toHaveLength(0);

        // Restore active pool allocation for Race #2
        await harness.dbClient.db
          .update(poolAllocations)
          .set({ status: "active" })
          .where(eq(poolAllocations.id, poolAlloc.id));

        // 2) Host moved out of the selected pool between preflight and tx -> 403 pool_no_eligible_hosts, rolled back!
        interceptBeforeWrite(async () => {
          await harness.dbClient.db
            .update(hosts)
            .set({ nodePoolId: null })
            .where(eq(hosts.id, "hst_toctou_pool_1"));
        });
        const movedRes = await harness.api<ApiErrorEnvelope>(
          "POST",
          `/v1/organizations/${harness.orgAId}/app-stacks`,
          {
            token: harness.orgAToken,
            idempotencyKey: "toctou-moved-host",
            body: {
              templateVersionId: versionId,
              name: "Moved Host Race",
              nodePoolId: pool.id,
              deploy: false,
            },
          },
        );
        expect(movedRes.status, movedRes.raw).toBe(403);
        expect(movedRes.body.error.code).toBe("HOST_POLICY_DENIED");
        expect(movedRes.body.error.details).toContainEqual(
          expect.objectContaining({ field: "nodePoolId", reason: "pool_no_eligible_hosts" }),
        );

        // Restore host pool membership for Race #3
        await harness.dbClient.db
          .update(hosts)
          .set({ nodePoolId: pool.id })
          .where(eq(hosts.id, "hst_toctou_pool_1"));

        // 3) Pool deactivated between preflight and tx -> 403 pool_not_active, rolled back!
        interceptBeforeWrite(async () => {
          await harness.dbClient.db
            .update(nodePools)
            .set({ status: "draining" })
            .where(eq(nodePools.id, pool.id));
        });
        const inactiveRes = await harness.api<ApiErrorEnvelope>(
          "POST",
          `/v1/organizations/${harness.orgAId}/app-stacks`,
          {
            token: harness.orgAToken,
            idempotencyKey: "toctou-inactive-pool",
            body: {
              templateVersionId: versionId,
              name: "Inactive Pool Race",
              nodePoolId: pool.id,
              deploy: false,
            },
          },
        );
        expect(inactiveRes.status, inactiveRes.raw).toBe(403);
        expect(inactiveRes.body.error.code).toBe("HOST_POLICY_DENIED");
        expect(inactiveRes.body.error.details).toContainEqual(
          expect.objectContaining({ field: "nodePoolId", reason: "pool_not_active" }),
        );

        expect(
          await harness.dbClient.db
            .select()
            .from(appStacks)
            .where(eq(appStacks.organizationId, harness.orgAId)),
        ).toHaveLength(0);
      } finally {
        disconnect();
      }
    });
  });

  describe("2. Remote AppStackRuntime (deploy / stop / delete / #acmeEnabled / archive discard) & recoverAppStackOperation", () => {
    it("executes deploy (including #acmeEnabled), stop, and delete (including archive discard) strictly on remoteSim with zero localSim calls", async () => {
      h = await startMultiNodeAppHarness({ runtimeBackend: "linux-systemd" });
      const { versionId } = await h.publishTemplate(HTTP_CACHE_TEMPLATE.source);
      const remoteSim = await h.insertRemoteHost({
        id: "hst_rt_remote",
        hostname: "rt-worker.test",
        ipv4Address: "10.30.0.10",
      });
      const disconnect = h.connectTunnel("hst_rt_remote");

      const remoteCertSpy = vi.spyOn(remoteSim, "getCertificateStatus");
      const remotePrepareSpy = vi.spyOn(remoteSim, "prepareAppStack");
      const remoteStopSpy = vi.spyOn(remoteSim, "stopAppStack");
      const remoteRemoveSpy = vi.spyOn(remoteSim, "removeAppStack");
      const remoteBackupsSpy = vi.spyOn(remoteSim, "backups");

      // Deploy with a domain so #acmeEnabled runs getCertificateStatus on the stack's host executor.
      const created = await h.api<StackCreateAccepted>("POST", "/v1/admin/app-stacks", {
        token: h.adminToken,
        idempotencyKey: "rt-deploy-1",
        body: {
          ownerOrganizationId: h.orgUnassignedId,
          templateVersionId: versionId,
          name: "Remote Web",
          deploy: true,
          hostId: "hst_rt_remote",
          domains: [{ hostname: "remote-web.example.test", componentKey: "web", port: 8080 }],
        },
      });
      expect(created.status, created.raw).toBe(202);
      const stackId = created.body.data.stackId;

      h.localCalls.length = 0;
      await h.drainOutbox();

      expect(remotePrepareSpy).toHaveBeenCalledTimes(1);
      expect(remoteCertSpy).toHaveBeenCalled();
      expect(h.localCalls).toEqual([]);

      const [afterDeploy] = await h.dbClient.db
        .select()
        .from(appStacks)
        .where(eq(appStacks.id, stackId));
      expect(afterDeploy?.status).toBe("running");

      // Stop stack -> routes strictly to remoteSim, targetHostId stamped.
      const stopped = await h.api<OperationAccepted>(
        "POST",
        `/v1/organizations/${h.orgUnassignedId}/app-stacks/${stackId}/stop`,
        { token: h.orgUnassignedToken, idempotencyKey: "rt-stop-1" },
      );
      expect(stopped.status, stopped.raw).toBe(202);
      const [stopOp] = await h.dbClient.db
        .select()
        .from(operations)
        .where(eq(operations.id, stopped.body.data.operationId));
      expect(stopOp?.targetHostId).toBe("hst_rt_remote");

      h.localCalls.length = 0;
      await h.drainOutbox();
      expect(remoteStopSpy).toHaveBeenCalledTimes(1);
      expect(h.localCalls).toEqual([]);

      // Attach a ready archive row to verify delete calls discardArchive on remoteSim (NOT localSim).
      await h.dbClient.db.insert(backupTargets).values({ id: LOCAL_BACKUP_TARGET_ID, kind: "local", name: "Local Disk" });
      const archiveOpId = `op_arch_${randomUUID().slice(0, 8)}`;
      const backupId = `sbk_${randomUUID().slice(0, 8)}`;
      await h.dbClient.db.insert(appStackBackups).values({
        id: backupId,
        stackId,
        organizationId: h.orgUnassignedId,
        operationId: `op_bk_${randomUUID().slice(0, 8)}`,
        kind: "manual",
        status: "succeeded",
        volumeKeys: ["data"],
        resumeAfter: false,
        startedAt: new Date(),
        finishedAt: new Date(),
        archiveStatus: "ready",
        archiveOperationId: archiveOpId,
        archiveTargetId: LOCAL_BACKUP_TARGET_ID,
        archiveReadyUntil: new Date(Date.now() + 3_600_000),
      });

      const deleted = await h.api<OperationAccepted>(
        "DELETE",
        `/v1/organizations/${h.orgUnassignedId}/app-stacks/${stackId}`,
        {
          token: h.orgUnassignedToken,
          idempotencyKey: "rt-delete-1",
          body: { confirmName: "Remote Web", destroyData: true },
        },
      );
      expect(deleted.status, deleted.raw).toBe(202);
      const [delOp] = await h.dbClient.db
        .select()
        .from(operations)
        .where(eq(operations.id, deleted.body.data.operationId));
      expect(delOp?.targetHostId).toBe("hst_rt_remote");

      h.localCalls.length = 0;
      await h.drainOutbox();
      expect(remoteRemoveSpy).toHaveBeenCalledTimes(1);
      expect(remoteBackupsSpy).toHaveBeenCalledWith(
        expect.objectContaining({ action: "discardArchive", jobId: archiveOpId }),
      );
      expect(h.localCalls).toEqual([]);

      disconnect();
    });

    it("classifies remote offline during apply as NODE_TUNNEL_OFFLINE / DOCKER_ENGINE_UNAVAILABLE (never STACK_UNSUPPORTED_FEATURE) and treats recovery offline as honest wait ('pending')", async () => {
      h = await startMultiNodeAppHarness();
      const { versionId } = await h.publishTemplate(HTTP_CACHE_TEMPLATE.source);
      await h.insertRemoteHost({
        id: "hst_rt_offline",
        hostname: "rt-offline.test",
        ipv4Address: "10.30.0.11",
      });
      const disconnect = h.connectTunnel("hst_rt_offline");

      const created = await h.api<StackCreateAccepted>("POST", "/v1/admin/app-stacks", {
        token: h.adminToken,
        idempotencyKey: "rt-offline-apply",
        body: {
          ownerOrganizationId: h.orgUnassignedId,
          templateVersionId: versionId,
          name: "Offline Apply",
          deploy: true,
          hostId: "hst_rt_offline",
        },
      });
      expect(created.status, created.raw).toBe(202);
      const { stackId, operationId } = created.body.data;

      // Drop tunnel before apply executes.
      disconnect();
      const config = h.app.nestApp.get<ControlPlaneRuntimeConfig>(CONTROL_PLANE_CONFIG_TOKEN);
      const runtime = new AppStackRuntime(
        h.dbClient,
        h.localSim,
        config,
        undefined,
        undefined,
        undefined,
        h.app.nodeRouter,
        h.app.nestApp.get(TenantBackupKeysService),
      );
      const [opRow] = await h.dbClient.db
        .select()
        .from(operations)
        .where(eq(operations.id, operationId!));
      const [outboxRow] = await h.dbClient.db
        .select()
        .from(outboxEvents)
        .where(eq(outboxEvents.aggregateId, stackId));
      expect(outboxRow).toBeDefined();
      await transitionOperation(h.dbClient.db, opRow!.id, "processing");
      const [processingOp] = await h.dbClient.db
        .select()
        .from(operations)
        .where(eq(operations.id, opRow!.id));

      h.localCalls.length = 0;
      await expect(
        runtime.apply(processingOp!, (outboxRow?.payload ?? {}) as Readonly<Record<string, unknown>>),
      ).rejects.toSatisfy(
        (err: unknown) =>
          err instanceof ControlPlaneError &&
          err.code === "NODE_TUNNEL_OFFLINE" &&
          err.retryable === true,
      );
      expect(h.localCalls).toEqual([]);

      const [depRow] = await h.dbClient.db
        .select()
        .from(appStackDeployments)
        .where(eq(appStackDeployments.operationId, opRow!.id));
      expect(depRow?.problem).toBe("DOCKER_ENGINE_UNAVAILABLE");
      expect(depRow?.problem).not.toBe("STACK_UNSUPPORTED_FEATURE");

      // Now test recoverAppStackOperation while remote host is offline: must stay "pending" via RecoveryReadBound!
      const reconnect = h.connectTunnel("hst_rt_offline");
      const created2 = await h.api<StackCreateAccepted>("POST", "/v1/admin/app-stacks", {
        token: h.adminToken,
        idempotencyKey: "rt-recover-2",
        body: {
          ownerOrganizationId: h.orgUnassignedId,
          templateVersionId: versionId,
          name: "Recover App",
          deploy: true,
          hostId: "hst_rt_offline",
        },
      });
      expect(created2.status, created2.raw).toBe(202);
      const recoverOpId = created2.body.data.operationId!;
      await transitionOperation(h.dbClient.db, recoverOpId, "processing");
      await transitionOperation(h.dbClient.db, recoverOpId, "unknown");
      const [unknownOp] = await h.dbClient.db
        .select()
        .from(operations)
        .where(eq(operations.id, recoverOpId));

      reconnect(); // Drop tunnel again
      const reads = new RecoveryReadBound(() => Date.now());
      h.localCalls.length = 0;
      const outcomeWhileOffline = await recoverAppStackOperation(
        {
          db: h.dbClient.db,
          executor: h.localSim,
          config,
          clock: { now: () => Date.now(), sleep: async () => undefined },
          nodeRouter: h.app.nodeRouter,
        },
        unknownOp!,
        reads,
      );
      expect(outcomeWhileOffline).toBe("pending");
      expect(h.localCalls).toEqual([]);

      // Operation MUST remain unknown (NOT immediately failed as OPERATION_INTERRUPTED).
      const [stillUnknown] = await h.dbClient.db
        .select()
        .from(operations)
        .where(eq(operations.id, recoverOpId));
      expect(stillUnknown?.status).toBe("unknown");

      // Reconnect tunnel -> recovery queries remoteSim and settles cleanly!
      const disconnectFinal = h.connectTunnel("hst_rt_offline");
      const outcomeOnline = await recoverAppStackOperation(
        {
          db: h.dbClient.db,
          executor: h.localSim,
          config,
          clock: { now: () => Date.now(), sleep: async () => undefined },
          nodeRouter: h.app.nodeRouter,
        },
        unknownOp!,
        reads,
      );
      expect(outcomeOnline).toBe("settled");
      expect(h.localCalls).toEqual([]);
      expect(stackId).toBeTruthy();
      disconnectFinal();
    });

    it("restores replaced upgrade metadata and preserves stopped status when resolveAppStackExecutor fails early with NODE_ENROLLMENT_INVALID", async () => {
      h = await startMultiNodeAppHarness();
      const { templateId, versionId: v1Id } = await h.publishTemplate(
        HTTP_CACHE_TEMPLATE.source,
        `upgrade-revoke-${randomUUID().slice(0, 8)}`,
      );
      await h.insertRemoteHost({
        id: "hst_rt_revoke_upg",
        hostname: "rt-revoke-upg.test",
        ipv4Address: "10.30.0.21",
      });
      const disconnect = h.connectTunnel("hst_rt_revoke_upg");
      try {
        const created = await h.api<StackCreateAccepted>("POST", "/v1/admin/app-stacks", {
          token: h.adminToken,
          idempotencyKey: "rt-rev-create",
          body: {
            ownerOrganizationId: h.orgUnassignedId,
            templateVersionId: v1Id,
            name: "Upgrade Rollback App",
            deploy: true,
            hostId: "hst_rt_revoke_upg",
          },
        });
        expect(created.status, created.raw).toBe(202);
        const stackId = created.body.data.stackId;
        await h.drainOutbox(10);

        const [afterDeploy] = await h.dbClient.db
          .select()
          .from(appStacks)
          .where(eq(appStacks.id, stackId));
        expect(afterDeploy?.status).toBe("running");
        const v1RevisionId = afterDeploy!.appliedRevisionId!;
        expect(v1RevisionId).toBeTruthy();

        // Stop the stack so its status is "stopped" before upgrade.
        const stopRes = await h.api<OperationAccepted>(
          "POST",
          `/v1/organizations/${h.orgUnassignedId}/app-stacks/${stackId}/stop`,
          { token: h.orgUnassignedToken, idempotencyKey: "rt-rev-stop" },
        );
        expect(stopRes.status, stopRes.raw).toBe(202);
        await h.drainOutbox(10);
        const [afterStop] = await h.dbClient.db
          .select()
          .from(appStacks)
          .where(eq(appStacks.id, stackId));
        expect(afterStop?.status).toBe("stopped");

        // Publish v2 of the template and set it as default.
        const v2Source = HTTP_CACHE_TEMPLATE.source.replace(
          "memory: 128M",
          "memory: 256M",
        );
        const addedV2 = await h.api<{ data: { versionId: string } }>(
          "POST",
          `/v1/admin/app-templates/${templateId}/versions`,
          { token: h.adminToken, body: { source: v2Source, makeDefault: true } },
        );
        expect(addedV2.status, addedV2.raw).toBe(201);
        const v2Id = addedV2.body.data.versionId;

        // Plan & enqueue upgrade while stack is stopped -> transitions stack to updating, records replacedStatus: "stopped".
        const planRes = await h.api<{ data: { planHash: string } }>(
          "POST",
          `/v1/organizations/${h.orgUnassignedId}/app-stacks/${stackId}/plan`,
          { token: h.orgUnassignedToken, body: { templateVersionId: v2Id } },
        );
        expect(planRes.status, planRes.raw).toBe(200);

        const upgRes = await h.api<OperationAccepted>(
          "POST",
          `/v1/organizations/${h.orgUnassignedId}/app-stacks/${stackId}/upgrade`,
          {
            token: h.orgUnassignedToken,
            idempotencyKey: "rt-rev-upgrade",
            body: { templateVersionId: v2Id, planHash: planRes.body.data.planHash },
          },
        );
        expect(upgRes.status, upgRes.raw).toBe(202);
        const upgOpId = upgRes.body.data.operationId;

        const [beforeApply] = await h.dbClient.db
          .select()
          .from(appStacks)
          .where(eq(appStacks.id, stackId));
        expect(beforeApply?.templateVersionId).toBe(v2Id);
        expect(beforeApply?.desiredRevisionId).not.toBe(v1RevisionId);
        expect(beforeApply?.status).toBe("updating");

        // Revoke the host enrollment BEFORE worker runs runtime.apply -> resolveAppStackExecutor throws NODE_ENROLLMENT_INVALID!
        await h.dbClient.db
          .update(hosts)
          .set({ enrollmentStatus: "revoked" })
          .where(eq(hosts.id, "hst_rt_revoke_upg"));

        const [opRow] = await h.dbClient.db
          .select()
          .from(operations)
          .where(eq(operations.id, upgOpId));
        const outboxRows = await h.dbClient.db
          .select()
          .from(outboxEvents)
          .where(eq(outboxEvents.aggregateId, stackId));
        const upgOutbox = outboxRows.find(
          (row) => (row.payload as Record<string, unknown>)["operationId"] === upgOpId,
        );
        expect(upgOutbox).toBeDefined();
        await transitionOperation(h.dbClient.db, opRow!.id, "processing");
        const [processingOp] = await h.dbClient.db
          .select()
          .from(operations)
          .where(eq(operations.id, opRow!.id));

        const config = h.app.nestApp.get<ControlPlaneRuntimeConfig>(CONTROL_PLANE_CONFIG_TOKEN);
        const runtime = new AppStackRuntime(
          h.dbClient,
          h.localSim,
          config,
          undefined,
          undefined,
          undefined,
          h.app.nodeRouter,
          h.app.nestApp.get(TenantBackupKeysService),
        );

        await expect(
          runtime.apply(processingOp!, upgOutbox!.payload as Readonly<Record<string, unknown>>),
        ).rejects.toSatisfy(
          (err: unknown) =>
            err instanceof ControlPlaneError && err.code === "NODE_ENROLLMENT_INVALID",
        );

        // desiredRevisionId & templateVersionId MUST be restored to v1 AND stopped status preserved!
        const [afterFail] = await h.dbClient.db
          .select()
          .from(appStacks)
          .where(eq(appStacks.id, stackId));
        expect(afterFail?.desiredRevisionId).toBe(v1RevisionId);
        expect(afterFail?.templateVersionId).toBe(v1Id);
        expect(afterFail?.status).toBe("stopped");

        const [settledOp] = await h.dbClient.db
          .select()
          .from(operations)
          .where(eq(operations.id, upgOpId));
        expect(settledOp?.status).toBe("failed");
        const [settledDep] = await h.dbClient.db
          .select()
          .from(appStackDeployments)
          .where(eq(appStackDeployments.operationId, upgOpId));
        expect(settledDep?.status).toBe("failed");
        expect(settledDep?.problem).toBe("DOCKER_ENGINE_UNAVAILABLE");
      } finally {
        disconnect();
      }
    });
  });

  describe("3. Remote AppStackLinksApplier & cross-host link refusal", () => {
    it("routes same-host remote links to remoteSim, leaves pending when offline, refuses cross-host links, and filters candidates", async () => {
      h = await startMultiNodeAppHarness();
      const { versionId: webVer } = await h.publishTemplate(HTTP_CACHE_TEMPLATE.source);
      const { versionId: dbVer } = await h.publishTemplate(VALKEY_TEMPLATE.source);

      const remoteSimA = await h.insertRemoteHost({
        id: "hst_links_a",
        hostname: "links-a.test",
        ipv4Address: "10.31.0.10",
      });
      await h.insertRemoteHost({
        id: "hst_links_b",
        hostname: "links-b.test",
        ipv4Address: "10.31.0.11",
      });
      const discA = h.connectTunnel("hst_links_a");
      const discB = h.connectTunnel("hst_links_b");

      // Deploy consumer + dbA on remoteA, and dbB on remoteB for the same org.
      const harness = h;
      const createOnHost = async (
        name: string,
        versionId: string,
        hostId: string,
        key: string,
      ): Promise<string> => {
        const res = await harness.api<StackCreateAccepted>("POST", "/v1/admin/app-stacks", {
          token: harness.adminToken,
          idempotencyKey: key,
          body: {
            ownerOrganizationId: harness.orgUnassignedId,
            templateVersionId: versionId,
            name,
            deploy: true,
            hostId,
          },
        });
        expect(res.status, res.raw).toBe(202);
        return res.body.data.stackId;
      };

      const appOnA = await createOnHost("App A", webVer, "hst_links_a", "lnk-app-a");
      const dbOnA = await createOnHost("DB A", dbVer, "hst_links_a", "lnk-db-a");
      const dbOnB = await createOnHost("DB B", dbVer, "hst_links_b", "lnk-db-b");
      await h.drainOutbox(20);

      // Candidates for App A must include DB A (same host) and EXCLUDE DB B (different physical host).
      const linksView = await h.api<{ data: { candidates: { stackId: string }[] } }>(
        "GET",
        `/v1/organizations/${h.orgUnassignedId}/app-stacks/${appOnA}/links`,
        { token: h.orgUnassignedToken },
      );
      expect(linksView.status, linksView.raw).toBe(200);
      expect(linksView.body.data.candidates.map((c) => c.stackId)).toEqual([dbOnA]);

      // Cross-host link (App A -> DB B) must be rejected with 400 cross_host_link_not_supported.
      const crossHost = await h.api<ApiErrorEnvelope>(
        "POST",
        `/v1/organizations/${h.orgUnassignedId}/app-stacks/${appOnA}/links`,
        {
          token: h.orgUnassignedToken,
          idempotencyKey: "cross-host-link",
          body: { databaseStackId: dbOnB },
        },
      );
      expect(crossHost.status, crossHost.raw).toBe(400);
      expect(crossHost.body.error.code).toBe("VALIDATION_ERROR");
      expect(crossHost.body.error.details).toContainEqual(
        expect.objectContaining({
          field: "databaseStackId",
          reason: "cross_host_link_not_supported",
        }),
      );

      // Same-host link (App A -> DB A) succeeds; when remoteA is offline, applier leaves link pending without touching localSim!
      discA();
      const sameHost = await h.api<{ data: { links: { id: string; state: string }[] } }>(
        "POST",
        `/v1/organizations/${h.orgUnassignedId}/app-stacks/${appOnA}/links`,
        {
          token: h.orgUnassignedToken,
          idempotencyKey: "same-host-link",
          body: { databaseStackId: dbOnA },
        },
      );
      expect(sameHost.status, sameHost.raw).toBe(201);
      const linkId = sameHost.body.data.links[0]!.id;

      const applier = h.app.nestApp.get(AppStackLinksApplier);
      const syncSpy = vi.spyOn(remoteSimA, "syncAppStackLinks");
      h.localCalls.length = 0;
      await applier.apply(dbOnA);
      expect(h.localCalls).toEqual([]);
      expect(syncSpy).not.toHaveBeenCalled();

      const [pendingRow] = await h.dbClient.db
        .select()
        .from(appStackLinks)
        .where(eq(appStackLinks.id, linkId));
      expect(pendingRow?.state).toBe("pending");

      // Reconnect remoteA -> applier routes syncAppStackLinks to remoteSimA (zero local calls) and marks active!
      const discA2 = h.connectTunnel("hst_links_a");
      h.localCalls.length = 0;
      await applier.apply(dbOnA);
      expect(syncSpy).toHaveBeenCalledTimes(1);
      expect(h.localCalls).toEqual([]);

      const [activeRow] = await h.dbClient.db
        .select()
        .from(appStackLinks)
        .where(eq(appStackLinks.id, linkId));
      expect(activeRow?.state).toBe("active");

      discA2();
      discB();
    });

    it("rotates offline provider updated_at on apply so healthy hosts are never starved in retry batches", async () => {
      h = await startMultiNodeAppHarness();
      const { versionId: webVer } = await h.publishTemplate(HTTP_CACHE_TEMPLATE.source);
      const { versionId: dbVer } = await h.publishTemplate(VALKEY_TEMPLATE.source);

      await h.insertRemoteHost({
        id: "hst_rot_offline",
        hostname: "rot-offline.test",
        ipv4Address: "10.31.1.10",
      });
      const remoteSimHealthy = await h.insertRemoteHost({
        id: "hst_rot_healthy",
        hostname: "rot-healthy.test",
        ipv4Address: "10.31.1.11",
      });
      const discOff = h.connectTunnel("hst_rot_offline");
      const discHealthy = h.connectTunnel("hst_rot_healthy");

      const harness = h;
      const createOn = async (name: string, versionId: string, hostId: string, key: string) => {
        const res = await harness.api<StackCreateAccepted>("POST", "/v1/admin/app-stacks", {
          token: harness.adminToken,
          idempotencyKey: key,
          body: {
            ownerOrganizationId: harness.orgUnassignedId,
            templateVersionId: versionId,
            name,
            deploy: true,
            hostId,
          },
        });
        expect(res.status, res.raw).toBe(202);
        return res.body.data.stackId;
      };

      const appOff = await createOn("App Off", webVer, "hst_rot_offline", "rot-app-off");
      const dbOff = await createOn("DB Off", dbVer, "hst_rot_offline", "rot-db-off");
      const appHealthy = await createOn("App Healthy", webVer, "hst_rot_healthy", "rot-app-ok");
      const dbHealthy = await createOn("DB Healthy", dbVer, "hst_rot_healthy", "rot-db-ok");
      await h.drainOutbox(30);

      // Disconnect the offline host before creating both links; simulate transient sync failure on healthy host too.
      discOff();
      const offLinkRes = await h.api<{ data: { links: { id: string }[] } }>(
        "POST",
        `/v1/organizations/${h.orgUnassignedId}/app-stacks/${appOff}/links`,
        {
          token: h.orgUnassignedToken,
          idempotencyKey: "rot-link-off",
          body: { databaseStackId: dbOff },
        },
      );
      expect(offLinkRes.status, offLinkRes.raw).toBe(201);
      const offLinkId = offLinkRes.body.data.links[0]!.id;

      const syncSpy = vi.spyOn(remoteSimHealthy, "syncAppStackLinks");
      syncSpy.mockRejectedValueOnce(new Error("transient"));
      const okLinkRes = await h.api<{ data: { links: { id: string }[] } }>(
        "POST",
        `/v1/organizations/${h.orgUnassignedId}/app-stacks/${appHealthy}/links`,
        {
          token: h.orgUnassignedToken,
          idempotencyKey: "rot-link-ok",
          body: { databaseStackId: dbHealthy },
        },
      );
      expect(okLinkRes.status, okLinkRes.raw).toBe(201);
      const okLinkId = okLinkRes.body.data.links[0]!.id;

      // Place offline provider's link strictly ahead of healthy provider's link in due queue.
      const older = new Date("2025-01-01T00:00:00.000Z");
      const newer = new Date("2025-06-01T00:00:00.000Z");
      await h.dbClient.db
        .update(appStackLinks)
        .set({ state: "pending", updatedAt: older })
        .where(eq(appStackLinks.id, offLinkId));
      await h.dbClient.db
        .update(appStackLinks)
        .set({ state: "pending", updatedAt: newer })
        .where(eq(appStackLinks.id, okLinkId));

      const dueBefore = await listAppStackLinkProvidersDue(h.dbClient.db, { limit: 1 });
      expect(dueBefore.map((d) => d.stackId)).toEqual([dbOff]);

      // Applying the offline provider MUST leave state="pending" AND rotate updatedAt behind healthy provider!
      const applier = h.app.nestApp.get(AppStackLinksApplier);
      await applier.apply(dbOff);

      const [offAfter] = await h.dbClient.db
        .select()
        .from(appStackLinks)
        .where(eq(appStackLinks.id, offLinkId));
      expect(offAfter?.state).toBe("pending");
      expect(offAfter!.updatedAt.getTime()).toBeGreaterThan(newer.getTime());

      const dueAfter = await listAppStackLinkProvidersDue(h.dbClient.db, { limit: 1 });
      expect(dueAfter.map((d) => d.stackId)).toEqual([dbHealthy]);

      // Observer retry reaches the healthy provider and activates its link while offline provider stays pending.
      await applier.retry();
      const [okAfter] = await h.dbClient.db
        .select()
        .from(appStackLinks)
        .where(eq(appStackLinks.id, okLinkId));
      expect(okAfter?.state).toBe("active");

      discHealthy();
    });
  });

  describe("4. Multi-Node AppStackObserverService (NAT publicIpv4 DNS, multi-host ACME, health/writable & deleted archive release)", () => {
    it("uses publicIpv4 for NAT DNS checks, runs per-host ACME/health/writable isolating offline workers, and releases deleted remote archives", async () => {
      const dnsRecords: Record<string, string[]> = {
        "local-obs.example.test": ["10.0.0.1"],
        "remote-nat.example.test": ["203.0.113.55"], // Matches publicIpv4 (NOT private 10.40.0.10)
      };
      h = await startMultiNodeAppHarness({
        runtimeBackend: "linux-systemd",
        dnsLookup: {
          lookup: async (hostname) => ({ a: dnsRecords[hostname] ?? [], aaaa: [] }),
        },
      });
      const { versionId: webVer } = await h.publishTemplate(HTTP_CACHE_TEMPLATE.source);
      const { templateId: wpTplId, versionId: wpVer } = await h.publishTemplate(
        WORDPRESS_TEMPLATE.source,
      );

      const remoteSimA = await h.insertRemoteHost({
        id: "hst_obs_a",
        hostname: "obs-a.test",
        ipv4Address: "10.40.0.10",
        publicIpv4: "203.0.113.55",
        nodeRoles: ["edge", "worker"],
      });
      await h.insertRemoteHost({
        id: "hst_obs_offline",
        hostname: "obs-offline.test",
        ipv4Address: "10.40.0.11",
      });
      const discA = h.connectTunnel("hst_obs_a");
      const discOff = h.connectTunnel("hst_obs_offline");

      // Deploy 3 stacks: local, remoteA (with domain + NAT publicIpv4), remoteOffline.
      const localCreate = await h.api<StackCreateAccepted>(
        "POST",
        `/v1/organizations/${h.orgAId}/app-stacks`,
        {
          token: h.orgAToken,
          idempotencyKey: "obs-local",
          body: {
            templateVersionId: webVer,
            name: "Local Obs",
            deploy: true,
            domains: [{ hostname: "local-obs.example.test", componentKey: "web", port: 8080 }],
          },
        },
      );
      expect(localCreate.status, localCreate.raw).toBe(202);

      const remoteCreate = await h.api<StackCreateAccepted>("POST", "/v1/admin/app-stacks", {
        token: h.adminToken,
        idempotencyKey: "obs-remote-a",
        body: {
          ownerOrganizationId: h.orgUnassignedId,
          templateVersionId: webVer,
          name: "Remote NAT Obs",
          deploy: true,
          hostId: "hst_obs_a",
          domains: [{ hostname: "remote-nat.example.test", componentKey: "web", port: 8080 }],
        },
      });
      expect(remoteCreate.status, remoteCreate.raw).toBe(202);
      const remoteStackId = remoteCreate.body.data.stackId;

      const remoteWritableCreate = await h.api<StackCreateAccepted>("POST", "/v1/admin/app-stacks", {
        token: h.adminToken,
        idempotencyKey: "obs-remote-w",
        body: {
          ownerOrganizationId: h.orgUnassignedId,
          templateVersionId: wpVer,
          name: "Remote Writable",
          deploy: true,
          hostId: "hst_obs_a",
        },
      });
      expect(remoteWritableCreate.status, remoteWritableCreate.raw).toBe(202);

      const offlineCreate = await h.api<StackCreateAccepted>("POST", "/v1/admin/app-stacks", {
        token: h.adminToken,
        idempotencyKey: "obs-remote-off",
        body: {
          ownerOrganizationId: h.orgUnassignedId,
          templateVersionId: webVer,
          name: "Remote Offline Obs",
          deploy: true,
          hostId: "hst_obs_offline",
        },
      });
      expect(offlineCreate.status, offlineCreate.raw).toBe(202);

      await h.drainOutbox(30);

      // Ensure remote standard-profile stack is immediately due for #measureWritable.
      await h.dbClient.db
        .update(appStackComponents)
        .set({ writableObservedAt: null })
        .where(eq(appStackComponents.stackId, remoteWritableCreate.body.data.stackId));

      // Add a deleted stack on remoteA with a stale ready archive to verify #releaseDeletedArchives.
      await h.dbClient.db.insert(backupTargets).values({ id: LOCAL_BACKUP_TARGET_ID, kind: "local", name: "Local Disk" });
      const deletedArchOpId = `op_del_arch_${randomUUID().slice(0, 8)}`;
      const deletedStackId = `stk_del_${randomUUID().slice(0, 8)}`;
      const [allocA] = await h.dbClient.db
        .select()
        .from(hostAllocations)
        .where(
          and(
            eq(hostAllocations.organizationId, h.orgUnassignedId),
            eq(hostAllocations.hostId, "hst_obs_a"),
          ),
        );
      await h.dbClient.db.insert(appStacks).values({
        id: deletedStackId,
        organizationId: h.orgUnassignedId,
        hostAllocationId: allocA!.id,
        templateId: wpTplId,
        templateVersionId: wpVer,
        name: "Deleted Remote Stack",
        status: "deleted",
        deletedAt: new Date(),
      });
      await h.dbClient.db.insert(appStackBackups).values({
        id: `sbk_del_${randomUUID().slice(0, 8)}`,
        stackId: deletedStackId,
        organizationId: h.orgUnassignedId,
        operationId: `op_del_bk_${randomUUID().slice(0, 8)}`,
        kind: "manual",
        status: "succeeded",
        volumeKeys: ["data"],
        resumeAfter: false,
        startedAt: new Date(),
        finishedAt: new Date(),
        archiveStatus: "ready",
        archiveOperationId: deletedArchOpId,
        archiveTargetId: LOCAL_BACKUP_TARGET_ID,
        archiveReadyUntil: new Date(Date.now() + 3_600_000),
      });

      // Disconnect hst_obs_offline so observer must isolate it while still observing local + hst_obs_a!
      discOff();

      const localCertSpy = vi.spyOn(h.localSim, "getCertificateStatus");
      const remoteCertSpy = vi.spyOn(remoteSimA, "getCertificateStatus");
      const remoteStatusSpy = vi.spyOn(remoteSimA, "getAppStackStatus");
      const remoteWritableSpy = vi.spyOn(remoteSimA, "getAppStackWritableSizes");
      const remoteBackupsSpy = vi.spyOn(remoteSimA, "backups");
      const localBackupsSpy = vi.spyOn(h.localSim, "backups");

      const observer = h.app.nestApp.get(AppStackObserverService);
      await observer.reconcileOnce(new Date(Date.now() + 120_000));

      // Both local and remoteA had getCertificateStatus called independently.
      expect(localCertSpy).toHaveBeenCalled();
      expect(remoteCertSpy).toHaveBeenCalled();
      // Remote stacks' health & writable sizes routed to remoteSimA.
      expect(remoteStatusSpy).toHaveBeenCalled();
      expect(remoteWritableSpy).toHaveBeenCalled();
      // Deleted remote stack's archive was discarded on remoteSimA (NOT localSim).
      expect(remoteBackupsSpy).toHaveBeenCalledWith(
        expect.objectContaining({ action: "discardArchive", jobId: deletedArchOpId }),
      );
      expect(localBackupsSpy).not.toHaveBeenCalledWith(
        expect.objectContaining({ action: "discardArchive", jobId: deletedArchOpId }),
      );

      // NAT publicIpv4 DNS verification succeeded for remote-nat.example.test!
      const [remoteDomain] = await h.dbClient.db
        .select()
        .from(appStackDomains)
        .where(
          and(
            eq(appStackDomains.stackId, remoteStackId),
            eq(appStackDomains.hostname, "remote-nat.example.test"),
          ),
        );
      expect(remoteDomain?.dnsStatus).toBe("ok");

      discA();
    });
  });

  describe("5. Multi-Node AppStackTasksService, AppStackTaskRuntime & AppStackTaskSchedulerService", () => {
    it("routes task runs & recovery to remoteSim, rejects offline run with NODE_TUNNEL_OFFLINE, and isolates offline hosts in scheduler", async () => {
      h = await startMultiNodeAppHarness();
      const { versionId } = await h.publishTemplate(WORKER_TASKS_SOURCE, "worker-tasks-mn");

      const remoteSimA = await h.insertRemoteHost({
        id: "hst_task_a",
        hostname: "task-a.test",
        ipv4Address: "10.50.0.10",
      });
      await h.insertRemoteHost({
        id: "hst_task_off",
        hostname: "task-off.test",
        ipv4Address: "10.50.0.11",
      });
      const discA = h.connectTunnel("hst_task_a");
      const discOff = h.connectTunnel("hst_task_off");

      const stackARes = await h.api<StackCreateAccepted>("POST", "/v1/admin/app-stacks", {
        token: h.adminToken,
        idempotencyKey: "task-stack-a",
        body: {
          ownerOrganizationId: h.orgUnassignedId,
          templateVersionId: versionId,
          name: "Tasks A",
          deploy: true,
          hostId: "hst_task_a",
        },
      });
      expect(stackARes.status, stackARes.raw).toBe(202);
      const stackAId = stackARes.body.data.stackId;

      const stackOffRes = await h.api<StackCreateAccepted>("POST", "/v1/admin/app-stacks", {
        token: h.adminToken,
        idempotencyKey: "task-stack-off",
        body: {
          ownerOrganizationId: h.orgUnassignedId,
          templateVersionId: versionId,
          name: "Tasks Off",
          deploy: true,
          hostId: "hst_task_off",
        },
      });
      expect(stackOffRes.status, stackOffRes.raw).toBe(202);
      const stackOffId = stackOffRes.body.data.stackId;

      await h.drainOutbox(20);

      // Run task on online remoteA -> targetHostId stamped, executes on remoteSimA with zero localSim calls!
      const runSpy = vi.spyOn(remoteSimA, "runAppStackTask");
      const runRes = await h.api<TaskRunAccepted>(
        "POST",
        `/v1/organizations/${h.orgUnassignedId}/app-stacks/${stackAId}/tasks/save/runs`,
        { token: h.orgUnassignedToken, idempotencyKey: "run-task-a" },
      );
      expect(runRes.status, runRes.raw).toBe(202);
      const [taskOp] = await h.dbClient.db
        .select()
        .from(operations)
        .where(eq(operations.id, runRes.body.data.operationId));
      expect(taskOp?.targetHostId).toBe("hst_task_a");

      h.localCalls.length = 0;
      await h.drainOutbox(10);
      expect(runSpy).toHaveBeenCalledTimes(1);
      expect(h.localCalls).toEqual([]);

      const [runRow] = await h.dbClient.db
        .select()
        .from(appStackTaskRuns)
        .where(eq(appStackTaskRuns.id, runRes.body.data.runId));
      expect(runRow?.status).toBe("succeeded");

      // Disconnect hst_task_off: manual run throws opaque retryable NODE_TUNNEL_OFFLINE!
      discOff();
      const offlineRun = await h.api<ApiErrorEnvelope>(
        "POST",
        `/v1/organizations/${h.orgUnassignedId}/app-stacks/${stackOffId}/tasks/save/runs`,
        { token: h.orgUnassignedToken, idempotencyKey: "run-task-off" },
      );
      expect(offlineRun.status, offlineRun.raw).toBe(503);
      expect(offlineRun.body.error.code).toBe("NODE_TUNNEL_OFFLINE");
      expect(offlineRun.body.error.retryable).toBe(true);
      expect(offlineRun.raw).not.toContain("hst_task_off");

      // Task scheduler: due schedule on BOTH stackOff (offline) and stackA (online).
      // Use deterministic time within the hourly retry window so this test is immune to wall-clock minutes.
      const changedAt = new Date("2026-12-18T10:00:00.000Z");
      const slotNow = new Date("2026-12-18T12:05:00.000Z");
      await h.dbClient.db.insert(appStackTaskSchedules).values([
        {
          stackId: stackOffId,
          organizationId: h.orgUnassignedId,
          taskKey: "save",
          frequency: "hourly",
          changedAt,
        },
        {
          stackId: stackAId,
          organizationId: h.orgUnassignedId,
          taskKey: "save",
          frequency: "hourly",
          changedAt,
        },
      ]);

      const scheduler = h.app.nestApp.get(AppStackTaskSchedulerService);
      h.localCalls.length = 0;
      const pass = await scheduler.tick(slotNow);
      expect(pass.queued).toBe(1);
      expect(h.localCalls).toEqual([]);

      // Task recovery while remote host is offline returns "pending" (honest wait via RecoveryReadBound).
      await h.drainOutbox(10);
      const tasksService = h.app.nestApp.get(AppStackTasksService);
      expect(tasksService).toBeDefined();

      const runForRecover = await h.api<TaskRunAccepted>(
        "POST",
        `/v1/organizations/${h.orgUnassignedId}/app-stacks/${stackAId}/tasks/save/runs`,
        { token: h.orgUnassignedToken, idempotencyKey: "run-task-recover" },
      );
      expect(runForRecover.status).toBe(202);
      const recoverTaskOpId = runForRecover.body.data.operationId;
      await h.dbClient.db
        .update(appStackTaskRuns)
        .set({ status: "running", startedAt: new Date() })
        .where(eq(appStackTaskRuns.operationId, recoverTaskOpId));
      await transitionOperation(h.dbClient.db, recoverTaskOpId, "processing");
      await transitionOperation(h.dbClient.db, recoverTaskOpId, "unknown");
      const [unknownTaskOp] = await h.dbClient.db
        .select()
        .from(operations)
        .where(eq(operations.id, recoverTaskOpId));

      discA();
      const config = h.app.nestApp.get<ControlPlaneRuntimeConfig>(CONTROL_PLANE_CONFIG_TOKEN);
      const taskRuntime = new AppStackTaskRuntime(
        h.dbClient,
        h.localSim,
        config,
        undefined,
        h.app.nodeRouter,
      );
      const reads = new RecoveryReadBound(() => Date.now());
      h.localCalls.length = 0;
      const taskRecoverOffline = await taskRuntime.recover(unknownTaskOp!, reads);
      expect(taskRecoverOffline).toBe("pending");
      expect(h.localCalls).toEqual([]);

      const discA2 = h.connectTunnel("hst_task_a");
      const taskRecoverOnline = await taskRuntime.recover(unknownTaskOp!, reads);
      expect(taskRecoverOnline).toBe("settled");
      expect(h.localCalls).toEqual([]);
      discA2();
    });
  });

  describe("6. Remote App Stack Backups, Per-Tenant Keys, Rotation, Mixed Restore, Version-Grouped Retention, Nightly & Downloads", () => {
    it("persists tenant key metadata before stackStart, rotates keys, restores mixed primary/fallback, prunes grouped by key version (including deleted org), handles nightly probeOnly & download offline preservation", async () => {
      h = await startMultiNodeAppHarness({ runtimeBackend: "linux-systemd" });
      const { versionId } = await h.publishTemplate(WORKER_STORAGE_TEMPLATE.source);
      const remoteSim = await h.insertRemoteHost({
        id: "hst_bk_remote",
        hostname: "bk-worker.test",
        ipv4Address: "10.60.0.10",
      });
      const disc = h.connectTunnel("hst_bk_remote");

      // Configure two backup targets: local + S3 so copies exist on both and we can test primary/fallback + probeOnly.
      await h.dbClient.db.insert(backupTargets).values({
        id: LOCAL_BACKUP_TARGET_ID,
        kind: "local",
        name: "Local Disk",
      });
      const [localTarget] = await h.dbClient.db
        .select()
        .from(backupTargets)
        .where(eq(backupTargets.id, LOCAL_BACKUP_TARGET_ID))
        .limit(1);
      expect(localTarget).toBeDefined();
      const harness = h;
      const s3Target = await insertS3Target(harness.dbClient.db, MASTER_KEY, {
        name: "S3 Remote",
        endpoint: "https://s3.example.test",
        bucket: "panel-backups",
        region: "eu-west-1",
        accessKeyId: "AKIAEXAMPLE1234",
        secretAccessKey: "SecretKeyExample567890",
        prefix: "stacks",
        customerSelectable: false,
        actorId: harness.adminUserId,
      });
      const defaultPolicy = await getPolicy(harness.dbClient.db, "default_site");
      await setPolicyTargets(harness.dbClient.db, defaultPolicy.id, [localTarget!.id, s3Target.id]);

      const created = await harness.api<StackCreateAccepted>("POST", "/v1/admin/app-stacks", {
        token: harness.adminToken,
        idempotencyKey: "bk-stack-create",
        body: {
          ownerOrganizationId: harness.orgUnassignedId,
          templateVersionId: versionId,
          name: "Backed Up App",
          deploy: true,
          hostId: "hst_bk_remote",
        },
      });
      expect(created.status, created.raw).toBe(202);
      const stackId = created.body.data.stackId;
      await harness.drainOutbox(10);

      // Spy on remoteSim.backups to capture every request & assert DB key metadata was written BEFORE stackStart!
      const seenBackupReqs: BackupsIpcRequest[] = [];
      let copyMetaSeenBeforeStackStart: { orgId: string | null; keyVersion: number | null } | null = null;
      const origBackups = remoteSim.backups.bind(remoteSim);
      vi.spyOn(remoteSim, "backups").mockImplementation(async <R extends BackupsIpcRequest>(req: R) => {
        seenBackupReqs.push(req);
        if (req.action === "stackStart" && copyMetaSeenBeforeStackStart === null) {
          const copies = await harness.dbClient.db
            .select()
            .from(appStackBackupCopies)
            .where(eq(appStackBackupCopies.jobId, req.jobId));
          copyMetaSeenBeforeStackStart = {
            orgId: copies[0]?.backupKeyOrganizationId ?? null,
            keyVersion: copies[0]?.backupKeyVersion ?? null,
          };
        }
        return origBackups(req) as Promise<BackupsResultByAction[R["action"]]>;
      });

      // 1. Run manual backup #1 -> ensures tenant key v1, persists metadata BEFORE stackStart, passes transient override/scope, zero local calls!
      const bk1Res = await h.api<OperationAccepted>(
        "POST",
        `/v1/organizations/${h.orgUnassignedId}/app-stacks/${stackId}/backups`,
        { token: h.orgUnassignedToken, idempotencyKey: "bk-run-1" },
      );
      expect(bk1Res.status, bk1Res.raw).toBe(202);
      const [bk1Row] = await h.dbClient.db
        .select()
        .from(appStackBackups)
        .where(eq(appStackBackups.operationId, bk1Res.body.data.operationId));
      expect(bk1Row).toBeDefined();
      const bk1Id = bk1Row!.id;
      const [bk1Op] = await h.dbClient.db
        .select()
        .from(operations)
        .where(eq(operations.id, bk1Res.body.data.operationId));
      expect(bk1Op?.targetHostId).toBe("hst_bk_remote");

      h.localCalls.length = 0;
      await h.drainOutbox(20);
      expect(h.localCalls).toEqual([]);

      const tenantKeys = h.app.nestApp.get(TenantBackupKeysService);
      const v1Key = await tenantKeys.resolveDecryptedTenantBackupKeyByVersion(h.orgUnassignedId, 1);
      expect(copyMetaSeenBeforeStackStart).toEqual({
        orgId: h.orgUnassignedId,
        keyVersion: 1,
      });

      const startReqsV1 = seenBackupReqs.filter((r) => r.action === "stackStart");
      expect(startReqsV1.length).toBe(2);
      for (const req of startReqsV1) {
        if (req.action === "stackStart") {
          expect(req.backupKeyOverride).toBe(v1Key.backupKey);
          expect(req.repoKeyScope).toEqual({
            organizationId: h.orgUnassignedId,
            keyVersion: 1,
          });
        }
      }

      // Plaintext backup key MUST NEVER appear in audit_events, outbox_events, operations, or backup copies!
      const audits = await h.dbClient.db.select().from(auditEvents);
      const outboxes = await h.dbClient.db.select().from(outboxEvents);
      const ops = await h.dbClient.db.select().from(operations);
      const copies1 = (await listAppStackBackupCopies(h.dbClient.db, [bk1Id])).get(bk1Id) ?? [];
      expect(JSON.stringify({ audits, outboxes, ops, copies1 })).not.toContain(v1Key.backupKey);

      // 2. Rotate tenant key to v2; create backup #2 so its copies are encrypted with v2.
      await rotateTenantBackupKey(h.dbClient.db, {
        organizationId: h.orgUnassignedId,
        masterKey: MASTER_KEY,
      });
      const v2Key = await tenantKeys.resolveDecryptedTenantBackupKeyByVersion(h.orgUnassignedId, 2);
      expect(v2Key.backupKey).not.toBe(v1Key.backupKey);

      seenBackupReqs.length = 0;
      const bk2Res = await h.api<OperationAccepted>(
        "POST",
        `/v1/organizations/${h.orgUnassignedId}/app-stacks/${stackId}/backups`,
        { token: h.orgUnassignedToken, idempotencyKey: "bk-run-2" },
      );
      expect(bk2Res.status, bk2Res.raw).toBe(202);
      const [bk2Row] = await h.dbClient.db
        .select()
        .from(appStackBackups)
        .where(eq(appStackBackups.operationId, bk2Res.body.data.operationId));
      expect(bk2Row).toBeDefined();
      const bk2Id = bk2Row!.id;
      h.localCalls.length = 0;
      await h.drainOutbox(20);
      expect(h.localCalls).toEqual([]);

      // Simulate a mixed-version backup: primary copy (bk2Copies[0]) stays v2, fallback copy (bk2Copies[1]) is legacy (null)!
      const bk2Copies = (await listAppStackBackupCopies(h.dbClient.db, [bk2Id])).get(bk2Id) ?? [];
      expect(bk2Copies.length).toBe(2);
      expect(
        bk2Copies.map((c) => ({
          targetId: c.targetId,
          status: c.status,
          problem: c.problem,
          backupKeyOrganizationId: c.backupKeyOrganizationId,
          backupKeyVersion: c.backupKeyVersion,
        })),
      ).toEqual([
        {
          targetId: localTarget!.id,
          status: "succeeded",
          problem: null,
          backupKeyOrganizationId: h.orgUnassignedId,
          backupKeyVersion: 2,
        },
        {
          targetId: s3Target.id,
          status: "succeeded",
          problem: null,
          backupKeyOrganizationId: h.orgUnassignedId,
          backupKeyVersion: 2,
        },
      ]);
      const fallbackCopy = bk2Copies[1]!;
      await h.dbClient.db
        .update(appStackBackupCopies)
        .set({ backupKeyOrganizationId: null, backupKeyVersion: null })
        .where(eq(appStackBackupCopies.id, fallbackCopy.id));

      // 3. Restore backup #2 -> top-level carries v2 key, fallback omits backupKeyOverride & repoKeyScope!
      seenBackupReqs.length = 0;
      const restoreRes = await h.api<OperationAccepted>(
        "POST",
        `/v1/organizations/${h.orgUnassignedId}/app-stacks/${stackId}/backups/${bk2Id}/restore`,
        {
          token: h.orgUnassignedToken,
          idempotencyKey: "bk-restore-mixed",
          body: { confirmName: "Backed Up App" },
        },
      );
      expect(restoreRes.status, restoreRes.raw).toBe(202);
      h.localCalls.length = 0;
      await h.drainOutbox(20);
      expect(h.localCalls).toEqual([]);

      const restoreReq = seenBackupReqs.find((r) => r.action === "stackRestore");
      expect(restoreReq).toBeDefined();
      if (restoreReq && restoreReq.action === "stackRestore") {
        expect(restoreReq.backupKeyOverride).toBe(v2Key.backupKey);
        expect(restoreReq.repoKeyScope).toEqual({
          organizationId: h.orgUnassignedId,
          keyVersion: 2,
        });
        expect(restoreReq.fallback).toBeDefined();
        expect(restoreReq.fallback?.backupKeyOverride).toBeUndefined();
        expect(restoreReq.fallback?.repoKeyScope).toBeUndefined();
      }

      // 4. Download backup #1 (v1 copy): stackArchive decrypts v1 exact key, readArchive streams from remoteSim!
      seenBackupReqs.length = 0;
      const downloads = h.app.nestApp.get(AppStackDownloadsService);
      const prepRes = await h.api<BackupAccepted>(
        "POST",
        `/v1/admin/app-stacks/${stackId}/backups/${bk1Id}/download`,
        { token: h.adminToken, idempotencyKey: "bk-dl-v1" },
      );
      expect(prepRes.status, prepRes.raw).toBe(202);
      h.localCalls.length = 0;
      await h.drainOutbox(20);
      expect(h.localCalls).toEqual([]);

      const archiveReq = seenBackupReqs.find((r) => r.action === "stackArchive");
      expect(archiveReq).toBeDefined();
      if (archiveReq && archiveReq.action === "stackArchive") {
        expect(archiveReq.backupKeyOverride).toBe(v1Key.backupKey);
        expect(archiveReq.repoKeyScope).toEqual({
          organizationId: h.orgUnassignedId,
          keyVersion: 1,
        });
      }

      h.localCalls.length = 0;
      const chunk = await downloads.readArchive(stackId, bk1Id, { offset: 0, length: 1024 });
      expect(chunk.data.size).toBeGreaterThan(0);
      expect(h.localCalls).toEqual([]);

      // When remote host is offline, readArchive throws retryable NODE_TUNNEL_OFFLINE and NEVER clears archive metadata!
      disc();
      await expect(
        downloads.readArchive(stackId, bk1Id, { offset: 0, length: 1024 }),
      ).rejects.toSatisfy(
        (err: unknown) =>
          err instanceof ControlPlaneError &&
          err.code === "NODE_TUNNEL_OFFLINE" &&
          err.retryable === true,
      );
      const [afterOfflineRead] = await h.dbClient.db
        .select()
        .from(appStackBackups)
        .where(eq(appStackBackups.id, bk1Id));
      expect(afterOfflineRead?.archiveStatus).toBe("ready");
      expect(afterOfflineRead?.archiveOperationId).toBe(prepRes.body.data.operationId);

      // AppStackBackupsService on offline remote host throws opaque retryable NODE_TUNNEL_OFFLINE.
      const backupsService = harness.app.nestApp.get(AppStackBackupsService);
      expect(backupsService).toBeDefined();
      const offlineBkRes = await harness.api<ApiErrorEnvelope>(
        "POST",
        `/v1/organizations/${harness.orgUnassignedId}/app-stacks/${stackId}/backups`,
        { token: harness.orgUnassignedToken, idempotencyKey: "bk-offline-err" },
      );
      expect(offlineBkRes.status, offlineBkRes.raw).toBe(503);
      expect(offlineBkRes.body.error.code).toBe("NODE_TUNNEL_OFFLINE");
      expect(offlineBkRes.body.error.retryable).toBe(true);
      expect(offlineBkRes.raw).not.toContain("hst_bk_remote");

      // 5. Nightly backup scheduler: offline host returns "later" without marking skipped; online remote S3 passes probeOnly: true!
      const nightly = harness.app.nestApp.get(AppStackNightlyBackupsService);
      await harness.dbClient.db
        .update(backupPolicies)
        .set({ lastNightlyRunOn: "2026-12-18", nightlyRunStartedAt: null })
        .where(eq(backupPolicies.id, defaultPolicy.id));
      await harness.dbClient.db.insert(appStackBackupSchedules).values({
        stackId,
        organizationId: harness.orgUnassignedId,
        enabled: true,
        enabledAt: new Date(Date.now() - 3_600_000),
      });

      // Remote host is currently disconnected -> nightly returns false ("later") without marking schedule skipped or calling localSim.
      harness.localCalls.length = 0;
      seenBackupReqs.length = 0;
      expect(await nightly.run()).toBe(false);
      expect(harness.localCalls).toEqual([]);
      const [schedWhileOffline] = await harness.dbClient.db
        .select()
        .from(appStackBackupSchedules)
        .where(eq(appStackBackupSchedules.stackId, stackId));
      expect(schedWhileOffline?.lastRunOn).toBeNull();
      expect(schedWhileOffline?.lastSkip).toBeNull();

      // Reconnect remote host -> nightly probes S3 with probeOnly: true, SKIPS local target on remote worker, and queues the backup!
      const disc2 = harness.connectTunnel("hst_bk_remote");
      seenBackupReqs.length = 0;
      harness.localCalls.length = 0;
      expect(await nightly.run()).toBe(true);
      expect(harness.localCalls).toEqual([]);
      const isLocalTarget = (t: unknown): boolean =>
        typeof t === "object" && t !== null && "kind" in t && (t as { kind?: unknown }).kind === "local";
      const testReqs = seenBackupReqs.filter(
        (r): r is Extract<BackupsIpcRequest, { action: "test" }> => r.action === "test",
      );
      const s3Probe = testReqs.find((r) => !isLocalTarget(r.target));
      const localProbe = testReqs.find((r) => isLocalTarget(r.target));
      expect(testReqs).toHaveLength(1);
      expect(s3Probe).toBeDefined();
      expect(s3Probe?.probeOnly).toBe(true);
      expect(localProbe).toBeUndefined();
      await harness.drainOutbox(20);

      // 6. Version-grouped retention (stack.prune) across v1, v2, and legacy null on the SAME target + deleted org!
      const ancient = new Date(Date.now() - 90 * 86_400_000);
      const bkLegacyId = `sbk_leg_${randomUUID().slice(0, 8)}`;
      await harness.dbClient.db.insert(appStackBackups).values({
        id: bkLegacyId,
        stackId,
        organizationId: harness.orgUnassignedId,
        operationId: `op_leg_${randomUUID().slice(0, 8)}`,
        kind: "scheduled",
        status: "succeeded",
        volumeKeys: ["data"],
        resumeAfter: false,
        startedAt: ancient,
        finishedAt: ancient,
      });
      await harness.dbClient.db.insert(appStackBackupCopies).values({
        id: `sbc_leg_${randomUUID().slice(0, 8)}`,
        backupId: bkLegacyId,
        targetId: localTarget!.id,
        status: "succeeded",
        snapshotId: "snap-legacy-1",
        jobId: `op_leg_job_1`,
        backupKeyOrganizationId: null,
        backupKeyVersion: null,
      });
      // Mark bk1 (v1) and bk2 (v2) as expired scheduled backups too; the fresh nightly backup stays kept!
      await harness.dbClient.db
        .update(appStackBackups)
        .set({ kind: "scheduled", startedAt: ancient, finishedAt: ancient })
        .where(eq(appStackBackups.id, bk1Id));
      await harness.dbClient.db
        .update(appStackBackups)
        .set({ kind: "scheduled", startedAt: ancient, finishedAt: ancient })
        .where(eq(appStackBackups.id, bk2Id));

      // Lower retentionDays to 1 and soft-delete the organization so bkLegacy, bk1 (v1), and bk2 (v2) all expire
      // while proving retention passes allowDeletedOrganization: true!
      await harness.dbClient.db
        .update(backupPolicies)
        .set({ retentionDays: 1 })
        .where(eq(backupPolicies.id, defaultPolicy.id));
      await harness.dbClient.db
        .update(appStacks)
        .set({ deletedAt: new Date(), status: "deleted" })
        .where(eq(appStacks.id, stackId));
      await harness.dbClient.db
        .update(organizations)
        .set({ deletedAt: new Date() })
        .where(eq(organizations.id, harness.orgUnassignedId));

      const pruneQueued = await enqueueAppStackPrune(harness.dbClient.db, stackId, "prune-grouped-1");
      expect(pruneQueued).toBe(true);
      const [pruneOp] = await harness.dbClient.db
        .select()
        .from(operations)
        .where(and(eq(operations.resourceId, stackId), eq(operations.kind, "stack.prune")));
      expect(pruneOp?.targetHostId).toBe("hst_bk_remote");

      seenBackupReqs.length = 0;
      harness.localCalls.length = 0;
      await harness.drainOutbox(20);
      expect(harness.localCalls).toEqual([]);

      const forgetReqs = seenBackupReqs.filter(
        (r): r is Extract<BackupsIpcRequest, { action: "stackForget" }> =>
          r.action === "stackForget",
      );
      const localForgets = forgetReqs.filter((r) => isLocalTarget(r.target));
      // Must split into 3 separate stackForget jobs on local target: legacy (undefined), v1, and v2!
      expect(localForgets.length).toBe(3);
      expect(localForgets.some((r) => r.backupKeyOverride === undefined && r.repoKeyScope === undefined)).toBe(true);
      expect(
        localForgets.some(
          (r) =>
            r.backupKeyOverride === v1Key.backupKey &&
            r.repoKeyScope?.keyVersion === 1 &&
            r.repoKeyScope.organizationId === harness.orgUnassignedId,
        ),
      ).toBe(true);
      expect(
        localForgets.some(
          (r) =>
            r.backupKeyOverride === v2Key.backupKey &&
            r.repoKeyScope?.keyVersion === 2 &&
            r.repoKeyScope.organizationId === harness.orgUnassignedId,
        ),
      ).toBe(true);

      // 7. Remote backup recovery while remote host is offline returns "pending" (honest wait via RecoveryReadBound)!
      const [latestOp] = await harness.dbClient.db
        .select()
        .from(operations)
        .where(eq(operations.id, prepRes.body.data.operationId));
      await harness.dbClient.db
        .update(operations)
        .set({ status: "unknown" })
        .where(eq(operations.id, latestOp!.id));
      const [unknownDownloadOp] = await harness.dbClient.db
        .select()
        .from(operations)
        .where(eq(operations.id, latestOp!.id));
      disc2();
      const config = harness.app.nestApp.get<ControlPlaneRuntimeConfig>(CONTROL_PLANE_CONFIG_TOKEN);
      const bkRuntime = new AppStackRuntime(
        harness.dbClient,
        harness.localSim,
        config,
        undefined,
        undefined,
        undefined,
        harness.app.nodeRouter,
        tenantKeys,
      );
      const bkReads = new RecoveryReadBound(() => Date.now());
      harness.localCalls.length = 0;
      const dlRecoverOffline = await bkRuntime.recover(unknownDownloadOp!, bkReads);
      expect(dlRecoverOffline).toBe("pending");
      expect(harness.localCalls).toEqual([]);
    });
  });

  describe("7. Remote AppStackFilesService, AppStacksService.logs & AdminTerminalService (openInComponent, write/read/close & sweep)", () => {
    it("routes files, component logs, and admin app terminal lifecycle + sweep strictly to remoteSim and handles remote offline cleanly", async () => {
      h = await startMultiNodeAppHarness();
      const { versionId } = await h.publishTemplate(WORKER_STORAGE_TEMPLATE.source);
      const remoteSim = await h.insertRemoteHost({
        id: "hst_ops_remote",
        hostname: "ops-worker.test",
        ipv4Address: "10.70.0.10",
      });
      const disc = h.connectTunnel("hst_ops_remote");

      const created = await h.api<StackCreateAccepted>("POST", "/v1/admin/app-stacks", {
        token: h.adminToken,
        idempotencyKey: "ops-stack-create",
        body: {
          ownerOrganizationId: h.orgUnassignedId,
          templateVersionId: versionId,
          name: "Ops Remote App",
          deploy: true,
          hostId: "hst_ops_remote",
        },
      });
      expect(created.status, created.raw).toBe(202);
      const stackId = created.body.data.stackId;
      await h.drainOutbox(10);

      // 1. Logs route strictly to remoteSim (zero localSim calls); offline returns retryable 503 NODE_TUNNEL_OFFLINE.
      const logsSpy = vi.spyOn(remoteSim, "getAppStackComponentLogs");
      h.localCalls.length = 0;
      const logsOk = await h.api<{ data: { lines: unknown[] } }>(
        "GET",
        `/v1/organizations/${h.orgUnassignedId}/app-stacks/${stackId}/components/storage/logs`,
        { token: h.orgUnassignedToken },
      );
      expect(logsOk.status, logsOk.raw).toBe(200);
      expect(logsSpy).toHaveBeenCalledTimes(1);
      expect(h.localCalls).toEqual([]);

      // 2. Admin app terminal: openInComponent routes to remoteSim, persists hostId, and write/read/close + sweep route remotely!
      const openTermSpy = vi.spyOn(remoteSim, "openAppStackTerminal");
      const writeTermSpy = vi.spyOn(remoteSim, "writeTerminal");
      const readTermSpy = vi.spyOn(remoteSim, "readTerminal");
      const closeTermSpy = vi.spyOn(remoteSim, "closeTerminal");

      // Use next 30s TOTP step because login() already consumed the current window's code.
      const totpCode = totpCodeAt(h.adminTotpSecret, Math.floor(Date.now() / 30_000) + 1);
      h.localCalls.length = 0;
      const opened = await h.api<{ data: { sessionId: string } }>(
        "POST",
        `/v1/admin/app-stacks/${stackId}/components/storage/terminal`,
        { token: h.adminToken, body: { code: totpCode } },
      );
      expect(opened.status, opened.raw).toBe(201);
      const sessionId = opened.body.data.sessionId;
      expect(openTermSpy).toHaveBeenCalledTimes(1);
      expect(h.localCalls).toEqual([]);

      const [sessionRow] = await h.dbClient.db
        .select()
        .from(adminTerminalSessions)
        .where(eq(adminTerminalSessions.id, sessionId));
      expect(sessionRow?.hostId).toBe("hst_ops_remote");
      expect(sessionRow?.stackId).toBe(stackId);

      // Write & read route to remoteSim.
      h.localCalls.length = 0;
      const wrote = await h.api("POST", `/v1/admin/terminal/${sessionId}/write`, {
        token: h.adminToken,
        body: { input: "echo hello\n" },
      });
      expect(wrote.status, wrote.raw).toBe(204);
      expect(writeTermSpy).toHaveBeenCalledTimes(1);
      expect(h.localCalls).toEqual([]);

      // Clear sessionRow.hostId to ALSO prove stackId fallback routing on read, sweep & close!
      await h.dbClient.db
        .update(adminTerminalSessions)
        .set({ hostId: null })
        .where(eq(adminTerminalSessions.id, sessionId));

      h.localCalls.length = 0;
      const readRes = await h.api("POST", `/v1/admin/terminal/${sessionId}/read`, {
        token: h.adminToken,
        body: { cursor: 0 },
      });
      expect(readRes.status, readRes.raw).toBe(200);
      expect(readTermSpy).toHaveBeenCalledTimes(1);
      expect(h.localCalls).toEqual([]);

      // Sweep routes remote session lookup to remoteSim (via stackId fallback); localSim only checks local orphans via listTerminals.
      const terminalService = h.app.nestApp.get(AdminTerminalService);
      const listTermSpy = vi.spyOn(remoteSim, "listTerminals");
      h.localCalls.length = 0;
      await terminalService.sweepOnce();
      expect(listTermSpy).toHaveBeenCalled();
      expect(h.localCalls.filter((c) => c !== "listTerminals")).toEqual([]);

      // Close routes to remoteSim (via stackId fallback).
      h.localCalls.length = 0;
      const closed = await h.api("POST", `/v1/admin/terminal/${sessionId}/close`, {
        token: h.adminToken,
      });
      expect(closed.status, closed.raw).toBe(204);
      expect(closeTermSpy).toHaveBeenCalledTimes(1);
      expect(h.localCalls).toEqual([]);

      // 3. Stop stack, then verify AppStackFilesService routes to remoteSim (zero local calls)!
      const stopRes = await h.api<OperationAccepted>(
        "POST",
        `/v1/organizations/${h.orgUnassignedId}/app-stacks/${stackId}/stop`,
        { token: h.orgUnassignedToken, idempotencyKey: "ops-stop-for-files" },
      );
      expect(stopRes.status).toBe(202);
      await h.drainOutbox(10);

      const filesSpy = vi.spyOn(remoteSim, "appStackFiles");
      const filesService = h.app.nestApp.get(AppStackFilesService);
      h.localCalls.length = 0;
      const listed = await filesService.list(stackId, "data", { path: "" });
      expect(Array.isArray(listed.entries)).toBe(true);
      expect(filesSpy).toHaveBeenCalledTimes(1);
      expect(h.localCalls).toEqual([]);

      // 4. Disconnect remote host -> files, logs, and terminal open ALL return opaque retryable NODE_TUNNEL_OFFLINE!
      disc();

      await expect(filesService.list(stackId, "data", { path: "" })).rejects.toSatisfy(
        (err: unknown) =>
          err instanceof ControlPlaneError &&
          err.code === "NODE_TUNNEL_OFFLINE" &&
          err.retryable === true &&
          !err.message.includes("hst_ops_remote"),
      );

      const offlineLogs = await h.api<ApiErrorEnvelope>(
        "GET",
        `/v1/organizations/${h.orgUnassignedId}/app-stacks/${stackId}/components/storage/logs`,
        { token: h.orgUnassignedToken },
      );
      expect(offlineLogs.status, offlineLogs.raw).toBe(503);
      expect(offlineLogs.body.error.code).toBe("NODE_TUNNEL_OFFLINE");
      expect(offlineLogs.body.error.retryable).toBe(true);
      expect(offlineLogs.raw).not.toContain("hst_ops_remote");

      // Mark running briefly so openInComponent reaches the remote availability check.
      await h.dbClient.db
        .update(appStacks)
        .set({ status: "running" })
        .where(eq(appStacks.id, stackId));
      const offlineTerm = await h.api<ApiErrorEnvelope>(
        "POST",
        `/v1/admin/app-stacks/${stackId}/components/storage/terminal`,
        {
          token: h.adminToken,
          body: { code: totpCodeAt(h.adminTotpSecret, Math.floor(Date.now() / 30_000) + 1) },
        },
      );
      expect(offlineTerm.status, offlineTerm.raw).toBe(503);
      expect(offlineTerm.body.error.code).toBe("NODE_TUNNEL_OFFLINE");
      expect(offlineTerm.body.error.retryable).toBe(true);
      expect(offlineTerm.raw).not.toContain("hst_ops_remote");

      // Sweep while remote host is offline does not throw and never closes/opens remote sessions on localSim.
      h.localCalls.length = 0;
      await expect(terminalService.sweepOnce()).resolves.toBeUndefined();
      expect(h.localCalls.filter((c) => c !== "listTerminals")).toEqual([]);
    });

    it("preserves a running stack when pre-flight allocateHostUpstreamPort fails before createAppStackComponents", async () => {
      h = await startMultiNodeAppHarness();
      const { templateId, versionId: v1Id } = await h.publishTemplate(
        HTTP_CACHE_TEMPLATE.source,
        "preflight-port",
      );
      const remoteSim = await h.insertRemoteHost({
        id: "hst_preflight_wg",
        hostname: "preflight-wg.test",
        ipv4Address: "10.60.0.10",
      });
      const disc = h.connectTunnel("hst_preflight_wg");

      try {
        const created = await h.api<StackCreateAccepted>("POST", "/v1/admin/app-stacks", {
          token: h.adminToken,
          idempotencyKey: "preflight-port-create",
          body: {
            ownerOrganizationId: h.orgUnassignedId,
            templateVersionId: v1Id,
            name: "Preflight Port Stack",
            deploy: true,
            hostId: "hst_preflight_wg",
          },
        });
        expect(created.status, created.raw).toBe(202);
        const stackId = created.body.data.stackId;
        await h.drainOutbox(20);

        const [runningBefore] = await h.dbClient.db
          .select()
          .from(appStacks)
          .where(eq(appStacks.id, stackId));
        expect(runningBefore?.status).toBe("running");

        // Publish v2 after v1 is deployed so v1 is the active default during initial install.
        const v2Source = HTTP_CACHE_TEMPLATE.source.replace(
          "memory: 128M",
          "memory: 256M",
        );
        const addedV2 = await h.api<{ data: { versionId: string } }>(
          "POST",
          `/v1/admin/app-templates/${templateId}/versions`,
          { token: h.adminToken, body: { source: v2Source, makeDefault: true } },
        );
        expect(addedV2.status, addedV2.raw).toBe(201);
        const v2Id = addedV2.body.data.versionId;

        // Enable WireGuard on the host after v1 deploy and make host_upstream_ports insert fail
        // so upgrade hits a pre-flight failure inside allocateHostUpstreamPort before createAppStackComponents.
        await h.dbClient.db
          .update(hosts)
          .set({ wireguardIp: "10.99.0.10" })
          .where(eq(hosts.id, "hst_preflight_wg"));
        await h.dbClient.db.execute(sql`
          CREATE OR REPLACE FUNCTION fail_upstream_port_insert()
          RETURNS trigger AS $$
          BEGIN
            RAISE EXCEPTION 'simulated upstream port pool exhaustion';
          END;
          $$ LANGUAGE plpgsql;
        `);
        await h.dbClient.db.execute(sql`
          CREATE TRIGGER trg_fail_upstream_port_insert
          BEFORE INSERT ON host_upstream_ports
          FOR EACH ROW EXECUTE FUNCTION fail_upstream_port_insert();
        `);

        const createSpy = vi.spyOn(remoteSim, "createAppStackComponents");
        try {
          const planRes = await h.api<{ data: { planHash: string } }>(
            "POST",
            `/v1/organizations/${h.orgUnassignedId}/app-stacks/${stackId}/plan`,
            { token: h.orgUnassignedToken, body: { templateVersionId: v2Id } },
          );
          expect(planRes.status, planRes.raw).toBe(200);

          const upgRes = await h.api<OperationAccepted>(
            "POST",
            `/v1/organizations/${h.orgUnassignedId}/app-stacks/${stackId}/upgrade`,
            {
              token: h.orgUnassignedToken,
              idempotencyKey: "preflight-port-upgrade",
              body: { templateVersionId: v2Id, planHash: planRes.body.data.planHash },
            },
          );
          expect(upgRes.status, upgRes.raw).toBe(202);
          await h.drainOutbox(20);

          expect(createSpy).not.toHaveBeenCalled();
          const [afterFail] = await h.dbClient.db
            .select()
            .from(appStacks)
            .where(eq(appStacks.id, stackId));
          expect(afterFail?.status).toBe("running");
          expect(afterFail?.appliedRevisionId).toBe(runningBefore?.appliedRevisionId);
          expect(afterFail?.templateVersionId).toBe(v1Id);
        } finally {
          await h.dbClient.db.execute(
            sql`DROP TRIGGER IF EXISTS trg_fail_upstream_port_insert ON host_upstream_ports`,
          );
          await h.dbClient.db.execute(sql`DROP FUNCTION IF EXISTS fail_upstream_port_insert()`);
        }
      } finally {
        disc();
      }
    });
  });
});
