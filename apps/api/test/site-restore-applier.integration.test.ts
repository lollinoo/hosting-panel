import { generateKeyPairSync, randomUUID } from "node:crypto";
import {
  BACKUP_FAILURE_CLASSES,
  RESTORE_EARLIER_UNSETTLED_REASON,
  type BackupFailureClass,
  type BackupJobStatus,
  type BackupsIpcRequest,
  type BackupsResultByAction,
} from "@hosting-panel/contracts";
import {
  and,
  archiveBackupTarget,
  auditEvents,
  backupTargets,
  createDatabaseClient,
  enqueueOperationTransactional,
  eq,
  insertLocalTarget,
  insertSiteBackup,
  insertSiteBackupCopies,
  markSiteArchivePreparing,
  markSiteRestoreRunning,
  operationSteps,
  operations,
  outboxEvents,
  repairLegacyBackupCopies,
  settleSiteBackupCopy,
  siteBackupCopies,
  siteBackups,
  sites,
  sql,
  upsertBackupSettings,
  upsertEncryptedSecretTransactional,
  users,
  type DatabaseClient,
  type HostingPanelDatabase,
} from "@hosting-panel/database";
import {
  BACKUP_RESTORE_FETCH_TIMEOUT_MS,
  BACKUP_RESTORE_FILES_TIMEOUT_MS,
  BACKUP_RESTORE_FINISH_TIMEOUT_MS,
  BACKUP_RESTORE_PREPARE_TIMEOUT_MS,
  BACKUP_RESTORE_SWITCH_TIMEOUT_MS,
  ExecutorIpcClientError,
  InMemoryDockerSimulatorAdapter,
  PULL_TIMEOUT_MS,
} from "@hosting-panel/docker-executor";
import type { DockerExecutorPort } from "@hosting-panel/executor-contracts";
import { InMemoryHostSimulatorAdapter } from "@hosting-panel/host-agent";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { AppModule } from "../src/app.module.js";
import { BackupPoliciesService } from "../src/backups/backup-policies.service.js";
import { totpCodeAt } from "../src/auth/totp.js";
import {
  BACKUP_LEASE_MS,
  BACKUP_POLL_GIVE_UP_MS,
  BACKUP_POLL_MS,
  SITE_RESTORE_POLL_DEADLINE_MS,
  SiteBackupsApplier,
} from "../src/backups/site-backups-applier.js";
import {
  SITE_BACKUP_PRUNE_STEPS,
  SITE_BACKUP_STEPS,
} from "../src/backups/site-backups.service.js";
import {
  SITE_ARCHIVE_STEPS,
  SITE_RESTORE_STEPS,
  SiteRestoreApplier,
} from "../src/backups/site-restore-applier.js";
import { createServerAdmin, setupInstallation } from "../src/cli/accounts.js";
import { unlockOperationBreakGlass } from "../src/runtime/operation-unlock-settle.js";
import {
  RECOVERY_READ_GIVE_UP_MS,
  RECOVERY_UNCONFIRMED_AUDIT_ACTION,
  RECOVERY_UNCONFIRMED_TEXT,
  RecoveryReadBound,
} from "../src/runtime/recovery-read-bound.js";
import { SITE_STEP_LEASE_MS } from "../src/runtime/site-provisioner.js";
import { createControlPlaneApp, type ControlPlaneAppHandle } from "../src/index.js";
import { skipPasswordChange } from "./fixtures/password-change.js";
import { UNREADABLE_BODY, startUnreadableExecutor, type UnreadableExecutor } from "./fixtures/unreadable-answer.js";
import { WORDPRESS_API_SITE_TYPE } from "../src/site-types/wordpress.js";
import { CONTROL_PLANE_CONFIG_TOKEN, type ControlPlaneRuntimeConfig } from "../src/tokens.js";

let beforeResolveSiteFilesServiceId: (() => Promise<void>) | null = null;
let onRenewOperationLease:
  | ((...args: Parameters<typeof import("@hosting-panel/database").renewOperationLease>) => Promise<void>)
  | null = null;

vi.mock("@hosting-panel/database", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@hosting-panel/database")>();
  return {
    ...actual,
    renewOperationLease: async (
      ...args: Parameters<typeof actual.renewOperationLease>
    ) => {
      if (onRenewOperationLease) {
        await onRenewOperationLease(...args);
      }
      return actual.renewOperationLease(...args);
    },
  };
});

vi.mock("../src/sites/site-files.service.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/sites/site-files.service.js")>();
  return {
    ...actual,
    resolveSiteFilesServiceId: async (
      ...args: Parameters<typeof actual.resolveSiteFilesServiceId>
    ) => {
      if (beforeResolveSiteFilesServiceId) {
        const hook = beforeResolveSiteFilesServiceId;
        beforeResolveSiteFilesServiceId = null;
        await hook();
      }
      return actual.resolveSiteFilesServiceId(...args);
    },
  };
});

const KEY = Buffer.alloc(32, 9);
const PW = "correct horse battery";
const SETUP = {
  installationName: "Test Restore Applier",
  hostHostname: "panel-restore.test",
  hostIpv4: "10.0.0.1",
};
const CANARY_SECRET = "canary-s3-secret-DO-NOT-LEAK-RESTORE-42";
const TARGET = {
  endpoint: "https://s3.example.com",
  region: "eu-south-1",
  bucket: "hotel-backups",
  prefix: "panel",
  accessKeyId: "AKIARESTORETEST1",
  secretAccessKey: CANARY_SECRET,
};
const SETTINGS = {
  ...TARGET,
  scheduleHourUtc: 2,
  retentionDays: 14,
};
const SITE_A1 = {
  name: "Hotel Roma",
  domain: "hotelroma-restore.it",
  title: "Hotel Roma",
  adminUser: "admin",
  adminEmail: "admin@hotelroma-restore.it",
  adminPassword: "canary-Pass-123456",
};

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

interface ScriptedBackupHandlers {
  onRestore?: (
    req: Extract<BackupsIpcRequest, { action: "restore" }>,
  ) => BackupJobStatus | Promise<BackupJobStatus>;
  onArchive?: (
    req: Extract<BackupsIpcRequest, { action: "archive" }>,
  ) => BackupJobStatus | Promise<BackupJobStatus>;
  onStatus?: (
    req: Extract<BackupsIpcRequest, { action: "status" }>,
  ) => BackupJobStatus | Promise<BackupJobStatus>;
  onSettle?: (
    req: Extract<BackupsIpcRequest, { action: "settle" }>,
  ) => BackupJobStatus | Promise<BackupJobStatus>;
  onDiscardArchive?: (
    req: Extract<BackupsIpcRequest, { action: "discardArchive" }>,
  ) => BackupsResultByAction["discardArchive"] | Promise<BackupsResultByAction["discardArchive"]>;
  onForget?: (
    req: Extract<BackupsIpcRequest, { action: "forget" }>,
  ) => BackupJobStatus | Promise<BackupJobStatus>;
}

type ScriptedStatusStep =
  | BackupJobStatus
  | Error
  | ((
      req: Extract<BackupsIpcRequest, { action: "status" | "settle" }>,
    ) => BackupJobStatus | Promise<BackupJobStatus>);

interface BackupExecutorScript {
  readonly calls: BackupsIpcRequest[];
  reset(): void;
  setStatusSequence(jobId: string, sequence: readonly ScriptedStatusStep[]): void;
  setHandlers(handlers: ScriptedBackupHandlers): void;
}

/** Records all backups() IPC calls and delegates to the real InMemoryDockerSimulatorAdapter unless scripted. */
function scriptBackupExecutor(sim: InMemoryDockerSimulatorAdapter): BackupExecutorScript {
  const realBackups = sim.backups.bind(sim);
  const calls: BackupsIpcRequest[] = [];
  const statusSequences = new Map<string, ScriptedStatusStep[]>();
  let handlers: ScriptedBackupHandlers = {};

  sim.backups = (async <R extends BackupsIpcRequest>(
    req: R,
  ): Promise<BackupsResultByAction[R["action"]]> => {
    calls.push(req);
    switch (req.action) {
      case "restore":
        if (handlers.onRestore) {
          return (await handlers.onRestore(req)) as BackupsResultByAction[R["action"]];
        }
        return realBackups(req);
      case "archive":
        if (handlers.onArchive) {
          return (await handlers.onArchive(req)) as BackupsResultByAction[R["action"]];
        }
        return realBackups(req);
      case "forget":
        if (handlers.onForget) {
          return (await handlers.onForget(req)) as BackupsResultByAction[R["action"]];
        }
        return realBackups(req);
      case "discardArchive":
        if (handlers.onDiscardArchive) {
          return (await handlers.onDiscardArchive(req)) as BackupsResultByAction[R["action"]];
        }
        return realBackups(req);
      case "status":
      case "settle": {
        const queue = statusSequences.get(req.jobId) ?? statusSequences.get("*");
        if (queue && queue.length > 0) {
          const next = queue.length > 1 ? queue.shift()! : queue[0]!;
          if (next instanceof Error) {
            throw next;
          }
          if (typeof next === "function") {
            return (await next(req)) as BackupsResultByAction[R["action"]];
          }
          return next as BackupsResultByAction[R["action"]];
        }
        if (req.action === "settle" && handlers.onSettle) {
          return (await handlers.onSettle(req)) as BackupsResultByAction[R["action"]];
        }
        if (req.action === "status" && handlers.onStatus) {
          return (await handlers.onStatus(req)) as BackupsResultByAction[R["action"]];
        }
        return realBackups(req);
      }
      default:
        return realBackups(req);
    }
  }) as DockerExecutorPort["backups"];

  return {
    calls,
    reset() {
      calls.length = 0;
      statusSequences.clear();
      handlers = {};
    },
    setStatusSequence(jobId: string, sequence: readonly ScriptedStatusStep[]) {
      statusSequences.set(jobId, [...sequence]);
    },
    setHandlers(next: ScriptedBackupHandlers) {
      handlers = { ...next };
    },
  };
}

async function httpJson(
  baseUrl: string,
  method: string,
  path: string,
  options?: { token?: string; body?: unknown; headers?: Record<string, string> },
): Promise<{ status: number; body: Json }> {
  const headers: Record<string, string> = { ...(options?.headers ?? {}) };
  if (options?.token) {
    headers["Authorization"] = `Bearer ${options.token}`;
  }
  if (options?.body !== undefined) {
    headers["Content-Type"] = "application/json";
  }
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers,
    body: options?.body !== undefined ? JSON.stringify(options.body) : undefined,
  });
  const text = await res.text();
  return { status: res.status, body: text ? (JSON.parse(text) as Json) : {} };
}

/** The S3 secret of an executor target; a local target carries none. */
function s3SecretOf(target: object): string | undefined {
  return "secretAccessKey" in target ? String(target.secretAccessKey) : undefined;
}

function newOpHex(): string {
  return `op_${randomUUID().replaceAll("-", "")}`;
}

describe("site restore and download applier (M3b)", () => {
  let dbClient: DatabaseClient;
  let sim: InMemoryDockerSimulatorAdapter;
  let hostSim: InMemoryHostSimulatorAdapter;
  let executorScript: BackupExecutorScript;
  let app: ControlPlaneAppHandle;
  let applier: SiteBackupsApplier;
  let adminUserId: string;
  let orgAId: string;
  let ownerAUserId: string;
  let siteA1Id: string;
  let siteA1ServiceId: string;
  let baselineAuditIds: Set<string>;

  async function snapshotAudits(): Promise<void> {
    const rows = await dbClient.db.select({ id: auditEvents.id }).from(auditEvents);
    baselineAuditIds = new Set(rows.map((r) => r.id));
  }

  async function newAudits() {
    const rows = await dbClient.db.select().from(auditEvents);
    return rows.filter((r) => !baselineAuditIds.has(r.id));
  }

  /** Seeds a succeeded backup row (and registers a real snapshot in the simulator). */
  async function seedSucceededBackup(opts?: {
    siteUrl?: string | null;
    startedAt?: Date;
    kind?: "nightly" | "manual";
  }): Promise<{ backupId: string; snapshotId: string }> {
    const seedJobId = newOpHex();
    await sim.backupState.handle({
      action: "start",
      jobId: seedJobId,
      siteId: siteA1Id,
      serviceInstanceId: siteA1ServiceId,
      target: TARGET,
    });
    const status = await sim.backupState.handle({ action: "status", jobId: seedJobId });
    const snapshotId = status.snapshot!.snapshotId;
    const startedAt = opts?.startedAt ?? new Date(Date.now() - 60_000);
    const seedOpId = newOpHex();
    const { id: backupId } = await insertSiteBackup(dbClient.db, {
      siteId: siteA1Id,
      kind: opts?.kind ?? "manual",
      status: "running",
      operationId: seedOpId,
      siteUrl: opts?.siteUrl !== undefined ? opts.siteUrl : "http://hotelroma-restore.it",
      startedAt,
    });
    await dbClient.db
      .update(siteBackups)
      .set({
        status: "succeeded",
        snapshotId,
        sizeBytes: 4096,
        finishedAt: startedAt,
      })
      .where(eq(siteBackups.id, backupId));
    return { backupId, snapshotId };
  }

  /** Enqueues a site.backups.restore operation and marks the backup row running. */
  async function enqueueRestore(backupId: string): Promise<{ operationId: string }> {
    const { operation } = await dbClient.db.transaction(async (tx) => {
      const enqueued = await enqueueOperationTransactional(tx as unknown as HostingPanelDatabase, {
        organizationId: orgAId,
        kind: "site.backups.restore",
        resourceType: "site",
        resourceId: siteA1Id,
        requestedByUserId: ownerAUserId,
        lockKey: `site:${siteA1Id}`,
        leaseDurationMs: BACKUP_LEASE_MS,
        steps: SITE_RESTORE_STEPS,
        outboxPayload: { siteId: siteA1Id, backupId },
      });
      await markSiteRestoreRunning(tx, backupId, enqueued.operation.id);
      return enqueued;
    });
    return { operationId: operation.id };
  }

  /** Enqueues a site.backups.download operation and marks the backup row preparing. */
  async function enqueueDownload(backupId: string): Promise<{ operationId: string }> {
    const { operation } = await dbClient.db.transaction(async (tx) => {
      const enqueued = await enqueueOperationTransactional(tx as unknown as HostingPanelDatabase, {
        organizationId: orgAId,
        kind: "site.backups.download",
        resourceType: "site",
        resourceId: siteA1Id,
        requestedByUserId: ownerAUserId,
        lockKey: `site:${siteA1Id}`,
        leaseDurationMs: BACKUP_LEASE_MS,
        steps: SITE_ARCHIVE_STEPS,
        outboxPayload: { siteId: siteA1Id, backupId },
      });
      await markSiteArchivePreparing(tx, siteA1Id, backupId, enqueued.operation.id);
      return enqueued;
    });
    return { operationId: operation.id };
  }

  beforeAll(async () => {
    dbClient = createDatabaseClient({ mode: "pglite" });
    await dbClient.migrate();
    await setupInstallation(dbClient.db, SETUP);
    const admin = await createServerAdmin(dbClient.db, KEY, {
      email: "admin-restore@x.it",
      name: "Admin",
      password: PW,
    });
    adminUserId = admin.userId;

    sim = new InMemoryDockerSimulatorAdapter();
    hostSim = new InMemoryHostSimulatorAdapter();
    executorScript = scriptBackupExecutor(sim);

    const jwtSigningKeyPem = generateKeyPairSync("rsa", { modulusLength: 2048 })
      .privateKey.export({ type: "pkcs8", format: "pem" })
      .toString();

    // Provides BackupPoliciesService until app.module.ts does (not part of this task); idempotent after.
    const register = AppModule.register.bind(AppModule);
    vi.spyOn(AppModule, "register").mockImplementation((options) => {
      const mod = register(options);
      const providers = mod.providers ?? [];
      return {
        ...mod,
        providers: providers.includes(BackupPoliciesService) ? providers : [...providers, BackupPoliciesService],
      };
    });

    app = await createControlPlaneApp({
      listen: true,
      host: "127.0.0.1",
      port: 0,
      databaseClient: dbClient,
      secretsMasterKey: KEY,
      jwtSigningKeyPem,
      runtimeBackend: "linux-systemd",
      dockerExecutor: sim,
      hostAgent: hostSim,
      autoProcessOutbox: false,
      outboxPollIntervalMs: null,
      driftReconcileIntervalMs: null,
      domainReconcileIntervalMs: null,
      mailRelayRetryIntervalMs: null,
      sftpRetryIntervalMs: null,
      backupScheduleIntervalMs: null,
      recoverUnknownOnStart: false,
    });
    applier = app.nestApp.get(SiteBackupsApplier);

    const loginAdmin = await httpJson(app.baseUrl!, "POST", "/v1/auth/login", {
      body: {
        email: "admin-restore@x.it",
        password: PW,
        totpCode: totpCodeAt(admin.totpSecretBase32, Math.floor(Date.now() / 30_000)),
      },
    });
    expect(loginAdmin.status).toBe(200);
    const adminToken = loginAdmin.body.data.accessToken as string;

    const createdOrg = await httpJson(app.baseUrl!, "POST", "/v1/admin/customer-account", {
      token: adminToken,
      body: {
        organizationName: "Hotel Roma Restore Org",
        ownerEmail: "mario-restore@hotel.it",
        ownerName: "Mario",
      },
    });
    expect(createdOrg.status).toBe(201);
    await skipPasswordChange(dbClient.db, "mario-restore@hotel.it");
    orgAId = createdOrg.body.data.organizationId as string;

    const loginOwner = await httpJson(app.baseUrl!, "POST", "/v1/auth/login", {
      body: {
        email: "mario-restore@hotel.it",
        password: createdOrg.body.data.temporaryPassword as string,
      },
    });
    expect(loginOwner.status).toBe(200);
    const ownerToken = loginOwner.body.data.accessToken as string;

    const [ownerRow] = await dbClient.db
      .select({ id: users.id })
      .from(users)
      .where(eq(users.email, "mario-restore@hotel.it"));
    ownerAUserId = ownerRow!.id;

    const createSite = await httpJson(
      app.baseUrl!,
      "POST",
      `/v1/organizations/${orgAId}/managed-sites`,
      {
        token: ownerToken,
        body: SITE_A1,
        headers: { "Idempotency-Key": randomUUID() },
      },
    );
    expect(createSite.status).toBe(202);
    siteA1Id = createSite.body.data.siteId as string;

    await app.outboxWorker.processPendingOnce();
    expect(sim.deployedSpecs.length).toBeGreaterThan(0);
    siteA1ServiceId = sim.deployedSpecs[0]!.serviceInstanceId;
  });

  afterAll(async () => {
    await app.close();
    await dbClient.close();
  });

  beforeEach(async () => {
    beforeResolveSiteFilesServiceId = null;
    onRenewOperationLease = null;
    vi.restoreAllMocks();
    executorScript.reset();
    sim.backupState.holdJobs(false);
    sim.backupState.expireArchives();
    sim.jobs.length = 0;
    sim.onJob = undefined;
    applier.leaseMs = BACKUP_LEASE_MS;
    applier.pollMs = BACKUP_POLL_MS;
    applier.pollGiveUpMs = BACKUP_POLL_GIVE_UP_MS;

    await dbClient.db.delete(siteBackups);
    await dbClient.db.delete(outboxEvents);
    await dbClient.db.delete(operationSteps);
    await dbClient.db.delete(operations);
    await dbClient.db
      .update(sites)
      .set({
        status: "ready",
        siteUrl: "http://hotelroma-restore.it",
        phpVersion: "8.4",
      })
      .where(eq(sites.id, siteA1Id));
    await upsertBackupSettings(dbClient.db, KEY, {
      ...SETTINGS,
      updatedByUserId: adminUserId,
    });
    // The legacy S3 target of the settings, as the boot repair gives it.
    await repairLegacyBackupCopies(dbClient.db);
    await snapshotAudits();
  });

  afterEach(() => {
    beforeResolveSiteFilesServiceId = null;
    onRenewOperationLease = null;
    sim.backupState.finishHeld();
    sim.backupState.expireArchives();
    sim.onJob = undefined;
    applier.leaseMs = BACKUP_LEASE_MS;
    applier.pollMs = BACKUP_POLL_MS;
    applier.pollGiveUpMs = BACKUP_POLL_GIVE_UP_MS;
    vi.restoreAllMocks();
  });

  it("applies a restore that succeeds, runs wordpress.set-url with previous and current URLs, settles row/steps/op, and writes one system audit", async () => {
    const { backupId, snapshotId } = await seedSucceededBackup({
      siteUrl: "http://old.hotelroma-restore.it",
    });
    await dbClient.db
      .update(sites)
      .set({ siteUrl: "https://hotelroma-restore.it" })
      .where(eq(sites.id, siteA1Id));

    const { operationId } = await enqueueRestore(backupId);
    const outboxRes = await app.outboxWorker.processPendingOnce();
    expect(outboxRes).toEqual({ claimed: 1, succeeded: 1, failed: 0 });

    // R78: jobId is op.id directly (no -restore suffix).
    const restoreCalls = executorScript.calls.filter((c) => c.action === "restore");
    expect(restoreCalls).toHaveLength(1);
    expect(restoreCalls[0]).toMatchObject({
      action: "restore",
      jobId: operationId,
      siteId: siteA1Id,
      serviceInstanceId: siteA1ServiceId,
      snapshotId,
    });

    const urlJobs = sim.jobs.filter((j) => j.kind === "wordpress.set-url");
    expect(urlJobs).toHaveLength(1);
    expect(urlJobs[0]).toMatchObject({
      jobId: `job_${operationId.replace(/^op_/, "")}_rurl`,
      kind: "wordpress.set-url",
      siteId: siteA1Id,
      organizationId: orgAId,
      serviceInstanceId: siteA1ServiceId,
      params: {
        phpVersion: "8.4",
        siteUrl: "https://hotelroma-restore.it",
        previousUrl: "http://old.hotelroma-restore.it",
      },
    });

    const [bakRow] = await dbClient.db
      .select()
      .from(siteBackups)
      .where(eq(siteBackups.id, backupId));
    expect(bakRow?.restoreStatus).toBe("succeeded");
    expect(bakRow?.restoreProblem).toBeNull();
    expect(bakRow?.restoredAt).not.toBeNull();

    const [opRow] = await dbClient.db
      .select()
      .from(operations)
      .where(eq(operations.id, operationId));
    expect(opRow?.status).toBe("succeeded");
    expect(opRow?.errorCode).toBeNull();

    const steps = await dbClient.db
      .select()
      .from(operationSteps)
      .where(eq(operationSteps.operationId, operationId));
    expect(steps.find((s) => s.key === "restore")?.status).toBe("succeeded");
    expect(steps.find((s) => s.key === "update_address")?.status).toBe("succeeded");

    const finishedAudits = (await newAudits()).filter(
      (a) => a.action === "site.backups.restore.finished",
    );
    expect(finishedAudits).toHaveLength(1);
    expect(finishedAudits[0]).toMatchObject({
      actorId: null,
      actorType: "system",
      organizationId: orgAId,
      targetType: "site",
      targetId: siteA1Id,
      details: {
        operationId,
        backupId,
        outcome: "succeeded",
        problem: null,
      },
    });

    // Equal addresses (previous === current) must still invoke wordpress.set-url.
    const { backupId: equalBackupId } = await seedSucceededBackup({
      siteUrl: "https://hotelroma-restore.it",
    });
    const { operationId: equalOpId } = await enqueueRestore(equalBackupId);
    sim.jobs.length = 0;
    const equalRes = await app.outboxWorker.processPendingOnce();
    expect(equalRes).toEqual({ claimed: 1, succeeded: 1, failed: 0 });
    const equalUrlJobs = sim.jobs.filter((j) => j.kind === "wordpress.set-url");
    expect(equalUrlJobs).toHaveLength(1);
    expect(equalUrlJobs[0]?.params).toEqual({
      phpVersion: "8.4",
      siteUrl: "https://hotelroma-restore.it",
      previousUrl: "https://hotelroma-restore.it",
    });
    expect(equalUrlJobs[0]?.jobId).toBe(`job_${equalOpId.replace(/^op_/, "")}_rurl`);
  });

  it("keeps restore succeeded with address_not_updated when wordpress.set-url fails or throws", async () => {
    const { backupId } = await seedSucceededBackup({
      siteUrl: "http://old.hotelroma-restore.it",
    });
    await dbClient.db
      .update(sites)
      .set({ siteUrl: "https://hotelroma-restore.it" })
      .where(eq(sites.id, siteA1Id));

    sim.failNextJob("wordpress.set-url", 1, "wp cli failed");
    const { operationId } = await enqueueRestore(backupId);
    const outboxRes = await app.outboxWorker.processPendingOnce();
    expect(outboxRes).toEqual({ claimed: 1, succeeded: 1, failed: 0 });

    const [bakRow] = await dbClient.db
      .select()
      .from(siteBackups)
      .where(eq(siteBackups.id, backupId));
    expect(bakRow?.restoreStatus).toBe("succeeded");
    expect(bakRow?.restoreProblem).toBe("address_not_updated");

    const [opRow] = await dbClient.db
      .select()
      .from(operations)
      .where(eq(operations.id, operationId));
    expect(opRow?.status).toBe("succeeded");

    const steps = await dbClient.db
      .select()
      .from(operationSteps)
      .where(eq(operationSteps.operationId, operationId));
    expect(steps.find((s) => s.key === "restore")?.status).toBe("succeeded");
    expect(steps.find((s) => s.key === "update_address")?.status).toBe("failed");

    const auditsAfterExit = (await newAudits()).filter(
      (a) =>
        a.action === "site.backups.restore.finished" &&
        (a.details as Record<string, unknown>)["operationId"] === operationId,
    );
    expect(auditsAfterExit).toHaveLength(1);
    expect(auditsAfterExit[0]?.details).toEqual({
      operationId,
      backupId,
      outcome: "succeeded",
      problem: "address_not_updated",
    });

    // A thrown error from runSiteJob also yields address_not_updated and keeps the restore succeeded.
    // Only the address job throws; the database password job runs inside the restore step (C1).
    sim.onJob = async (req) => {
      if (req.kind === "wordpress.set-url") throw new Error("executor timeout");
    };
    const { backupId: thrownBackupId } = await seedSucceededBackup();
    const { operationId: thrownOpId } = await enqueueRestore(thrownBackupId);
    const thrownRes = await app.outboxWorker.processPendingOnce();
    expect(thrownRes).toEqual({ claimed: 1, succeeded: 1, failed: 0 });

    const [thrownBak] = await dbClient.db
      .select()
      .from(siteBackups)
      .where(eq(siteBackups.id, thrownBackupId));
    expect(thrownBak?.restoreStatus).toBe("succeeded");
    expect(thrownBak?.restoreProblem).toBe("address_not_updated");

    const [thrownOp] = await dbClient.db
      .select()
      .from(operations)
      .where(eq(operations.id, thrownOpId));
    expect(thrownOp?.status).toBe("succeeded");

    const thrownSteps = await dbClient.db
      .select()
      .from(operationSteps)
      .where(eq(operationSteps.operationId, thrownOpId));
    expect(thrownSteps.find((s) => s.key === "update_address")?.status).toBe("failed");
  });

  it("skips update_address and does not call runSiteJob when site wordpressUrl is null", async () => {
    const { backupId } = await seedSucceededBackup({
      siteUrl: "http://hotelroma-restore.it",
    });
    await dbClient.db
      .update(sites)
      .set({ siteUrl: null })
      .where(eq(sites.id, siteA1Id));

    const { operationId } = await enqueueRestore(backupId);
    const outboxRes = await app.outboxWorker.processPendingOnce();
    expect(outboxRes).toEqual({ claimed: 1, succeeded: 1, failed: 0 });

    expect(sim.jobs.filter((j) => j.kind === "wordpress.set-url")).toEqual([]);

    const [bakRow] = await dbClient.db
      .select()
      .from(siteBackups)
      .where(eq(siteBackups.id, backupId));
    expect(bakRow?.restoreStatus).toBe("succeeded");
    expect(bakRow?.restoreProblem).toBeNull();

    const steps = await dbClient.db
      .select()
      .from(operationSteps)
      .where(eq(operationSteps.operationId, operationId));
    expect(steps.find((s) => s.key === "restore")?.status).toBe("succeeded");
    expect(steps.find((s) => s.key === "update_address")?.status).toBe("skipped");
  });

  it("fails restore for each executor failure class without ever changing sites.status (R80)", async () => {
    const failureClasses: readonly BackupFailureClass[] = [
      "restore_prepare_failed",
      "switch_undone",
      "definer_missing",
      "undo_incomplete",
      "no_space",
    ];

    for (const failureClass of failureClasses) {
      const { backupId } = await seedSucceededBackup();
      sim.backupState.failNext(failureClass);
      const { operationId } = await enqueueRestore(backupId);
      const outboxRes = await app.outboxWorker.processPendingOnce();
      expect(outboxRes).toEqual({ claimed: 1, succeeded: 0, failed: 1 });

      const [bakRow] = await dbClient.db
        .select()
        .from(siteBackups)
        .where(eq(siteBackups.id, backupId));
      expect(bakRow?.restoreStatus).toBe("failed");
      expect(bakRow?.restoreProblem).toBe(failureClass);
      expect(bakRow?.restoredAt).not.toBeNull();

      const [opRow] = await dbClient.db
        .select()
        .from(operations)
        .where(eq(operations.id, operationId));
      expect(opRow?.status).toBe("failed");
      expect(opRow?.errorCode).toBe("INTERNAL_ERROR");

      const steps = await dbClient.db
        .select()
        .from(operationSteps)
        .where(eq(operationSteps.operationId, operationId));
      expect(steps.find((s) => s.key === "restore")?.status).toBe("failed");
      expect(steps.find((s) => s.key === "update_address")?.status).toBe("skipped");

      const [siteRow] = await dbClient.db
        .select({ status: sites.status })
        .from(sites)
        .where(eq(sites.id, siteA1Id));
      expect(siteRow?.status).toBe("ready");

      const audits = (await newAudits()).filter(
        (a) =>
          a.action === "site.backups.restore.finished" &&
          (a.details as Record<string, unknown>)["operationId"] === operationId,
      );
      expect(audits).toHaveLength(1);
      expect(audits[0]?.details).toEqual({
        operationId,
        backupId,
        outcome: "failed",
        problem: failureClass,
      });
    }

    // Stopped sites also remain stopped after restore failure (including undo_incomplete).
    await dbClient.db
      .update(sites)
      .set({ status: "stopped" })
      .where(eq(sites.id, siteA1Id));
    const { backupId: stoppedBakId } = await seedSucceededBackup();
    sim.backupState.failNext("undo_incomplete");
    await enqueueRestore(stoppedBakId);
    await app.outboxWorker.processPendingOnce();
    const [stoppedSite] = await dbClient.db
      .select({ status: sites.status })
      .from(sites)
      .where(eq(sites.id, siteA1Id));
    expect(stoppedSite?.status).toBe("stopped");
  });

  it("aborts with interrupted and never calls executor when the backup row is no longer running for this operation", async () => {
    // 1. Row check before reading site/target.
    const { backupId: b1 } = await seedSucceededBackup();
    const { operationId: op1 } = await enqueueRestore(b1);
    await dbClient.db
      .update(siteBackups)
      .set({ restoreStatus: "failed", restoreProblem: "other" })
      .where(eq(siteBackups.id, b1));

    const res1 = await app.outboxWorker.processPendingOnce();
    expect(res1).toEqual({ claimed: 1, succeeded: 0, failed: 1 });
    expect(executorScript.calls).toEqual([]);
    expect(sim.jobs).toEqual([]);

    const [opRow1] = await dbClient.db.select().from(operations).where(eq(operations.id, op1));
    expect(opRow1?.status).toBe("failed");
    expect(opRow1?.errorCode).toBe("OPERATION_INTERRUPTED");

    const steps1 = await dbClient.db
      .select()
      .from(operationSteps)
      .where(eq(operationSteps.operationId, op1));
    expect(steps1.find((s) => s.key === "restore")?.status).toBe("failed");
    expect(steps1.find((s) => s.key === "update_address")?.status).toBe("skipped");

    // 2. Second row check right before executor start.
    const { backupId: b2 } = await seedSucceededBackup();
    const { operationId: op2 } = await enqueueRestore(b2);
    beforeResolveSiteFilesServiceId = async () => {
      await dbClient.db
        .update(siteBackups)
        .set({ restoreOperationId: newOpHex() })
        .where(eq(siteBackups.id, b2));
    };

    const res2 = await app.outboxWorker.processPendingOnce();
    expect(res2).toEqual({ claimed: 1, succeeded: 0, failed: 1 });
    expect(executorScript.calls).toEqual([]);

    const [opRow2] = await dbClient.db.select().from(operations).where(eq(operations.id, op2));
    expect(opRow2?.status).toBe("failed");
    expect(opRow2?.errorCode).toBe("OPERATION_INTERRUPTED");
  });

  it("records site_busy without leaking raw executor message when restore start throws RESOURCE_LOCKED", async () => {
    const { backupId } = await seedSucceededBackup();
    const { operationId } = await enqueueRestore(backupId);

    executorScript.setHandlers({
      onRestore: () => {
        throw Object.assign(new Error("another backup running for site on /var/lib/secret"), {
          code: "RESOURCE_LOCKED",
        });
      },
    });

    const outboxRes = await app.outboxWorker.processPendingOnce();
    expect(outboxRes).toEqual({ claimed: 1, succeeded: 0, failed: 1 });

    const [bakRow] = await dbClient.db
      .select()
      .from(siteBackups)
      .where(eq(siteBackups.id, backupId));
    expect(bakRow?.restoreStatus).toBe("failed");
    expect(bakRow?.restoreProblem).toBe("site_busy");

    const [opRow] = await dbClient.db
      .select()
      .from(operations)
      .where(eq(operations.id, operationId));
    expect(opRow?.status).toBe("failed");
    expect(opRow?.errorCode).toBe("RESOURCE_LOCKED");
    expect(opRow?.errorMessage).not.toContain("/var/lib/secret");

    const finishedAudits = (await newAudits()).filter(
      (a) =>
        a.action === "site.backups.restore.finished" &&
        (a.details as Record<string, unknown>)["operationId"] === operationId,
    );
    expect(finishedAudits).toHaveLength(1);
    expect(finishedAudits[0]?.details).toEqual({
      operationId,
      backupId,
      outcome: "failed",
      problem: "site_busy",
    });
  });

  describe("a restore the executor refuses for an earlier restore left at its switch (issue #199)", () => {
    // The executor's reason travels as details[0].reason over IPC and as `reason` in process; neither is a public code.
    const refusals: ReadonlyArray<readonly [string, () => Error]> = [
      ["over IPC (details[0].reason)", () =>
        new ExecutorIpcClientError("An earlier restore of /var/lib/secret was not finished", "RESOURCE_LOCKED", 409, false, [
          { message: "An earlier restore of /var/lib/secret was not finished", reason: RESTORE_EARLIER_UNSETTLED_REASON },
        ])],
      ["in process (reason)", () =>
        Object.assign(new Error("An earlier restore of /var/lib/secret was not finished"), {
          code: "RESOURCE_LOCKED",
          reason: RESTORE_EARLIER_UNSETTLED_REASON,
        })],
    ];

    it.each(refusals)("ends the row failed with earlier_restore_unsettled, nothing left unknown, %s", async (_name, refusal) => {
      const { backupId } = await seedSucceededBackup();
      const { operationId } = await enqueueRestore(backupId);
      executorScript.setHandlers({
        onRestore: () => {
          throw refusal();
        },
      });

      expect(await app.outboxWorker.processPendingOnce()).toEqual({ claimed: 1, succeeded: 0, failed: 1 });

      const [bakRow] = await dbClient.db.select().from(siteBackups).where(eq(siteBackups.id, backupId));
      expect(bakRow?.restoreStatus).toBe("failed");
      expect(bakRow?.restoreProblem).toBe("earlier_restore_unsettled");
      const [opRow] = await dbClient.db.select().from(operations).where(eq(operations.id, operationId));
      expect(opRow?.status).toBe("failed");
      expect(opRow?.errorCode).toBe("RESOURCE_LOCKED");
      expect(opRow?.errorMessage).not.toContain("/var/lib/secret");
      expect(await app.outboxWorker.recoverUnknownOperations()).toMatchObject({ markedUnknown: 0 });
      const finished = (await newAudits()).filter(
        (a) =>
          a.action === "site.backups.restore.finished" &&
          (a.details as Record<string, unknown>)["operationId"] === operationId,
      );
      expect(finished).toHaveLength(1);
      expect(finished[0]?.details).toEqual({ operationId, backupId, outcome: "failed", problem: "earlier_restore_unsettled" });
    });

    it("keeps site_busy for a RESOURCE_LOCKED without that reason", async () => {
      const { backupId } = await seedSucceededBackup();
      await enqueueRestore(backupId);
      executorScript.setHandlers({
        onRestore: () => {
          throw new ExecutorIpcClientError("busy", "RESOURCE_LOCKED", 409, false, [{ message: "busy", reason: "STACK_BUSY" }]);
        },
      });

      expect(await app.outboxWorker.processPendingOnce()).toEqual({ claimed: 1, succeeded: 0, failed: 1 });
      const [bakRow] = await dbClient.db.select().from(siteBackups).where(eq(siteBackups.id, backupId));
      expect(bakRow?.restoreProblem).toBe("site_busy");
    });
  });

  it("renews operation lease across many running polls during a long restore and succeeds once", async () => {
    applier.leaseMs = 150;
    applier.pollMs = 25;

    const { backupId } = await seedSucceededBackup();
    const { operationId } = await enqueueRestore(backupId);

    let running = true;
    let pollCount = 0;
    executorScript.setHandlers({
      onStatus: (req) => {
        pollCount += 1;
        return {
          jobId: req.jobId,
          state: running ? "running" : "succeeded",
          failure: null,
          snapshot: null,
        };
      },
    });

    const runPromise = app.outboxWorker.processPendingOnce();
    await new Promise((resolve) => setTimeout(resolve, 240));

    const midRecovery = await app.outboxWorker.recoverUnknownOperations();
    expect(midRecovery.markedUnknown).toBe(0);

    const [midOp] = await dbClient.db
      .select()
      .from(operations)
      .where(eq(operations.id, operationId));
    expect(midOp?.status).toBe("processing");
    expect(pollCount).toBeGreaterThanOrEqual(4);

    running = false;
    const res = await runPromise;
    expect(res).toEqual({ claimed: 1, succeeded: 1, failed: 0 });

    const [finalOp] = await dbClient.db
      .select()
      .from(operations)
      .where(eq(operations.id, operationId));
    const [finalBak] = await dbClient.db
      .select()
      .from(siteBackups)
      .where(eq(siteBackups.id, backupId));
    expect(finalOp?.status).toBe("succeeded");
    expect(finalBak?.restoreStatus).toBe("succeeded");
    expect(executorScript.calls.filter((c) => c.action === "restore")).toHaveLength(1);
    expect(sim.jobs.find((j) => j.kind === "wordpress.set-url")?.params).toMatchObject({
      siteUrl: "http://hotelroma-restore.it",
      previousUrl: "http://hotelroma-restore.it",
    });

    const audits = (await newAudits()).filter(
      (a) =>
        a.action === "site.backups.restore.finished" &&
        (a.details as Record<string, unknown>)["operationId"] === operationId,
    );
    expect(audits).toHaveLength(1);
  });

  it("recovers unknown restore ops via settle without calling restore again (running -> pending -> succeeded, unknown -> interrupted)", async () => {
    // 1. Apply times out polling -> moves op to unknown; recovery calls settle (running -> pending, throw -> pending, succeeded -> settled).
    applier.pollMs = 15;
    applier.pollGiveUpMs = 45;

    const { backupId: b1 } = await seedSucceededBackup({
      siteUrl: "http://before.hotelroma-restore.it",
    });
    const { operationId: op1 } = await enqueueRestore(b1);

    executorScript.setStatusSequence(op1, [new Error("status timeout")]);
    const applyRes = await app.outboxWorker.processPendingOnce();
    expect(applyRes).toEqual({ claimed: 1, succeeded: 0, failed: 1 });

    const [unknownOp1] = await dbClient.db
      .select()
      .from(operations)
      .where(eq(operations.id, op1));
    expect(unknownOp1?.status).toBe("unknown");
    expect(unknownOp1?.errorCode).toBe("OPERATION_AMBIGUOUS");

    const [runningBak1] = await dbClient.db
      .select()
      .from(siteBackups)
      .where(eq(siteBackups.id, b1));
    expect(runningBak1?.restoreStatus).toBe("running");
    expect(
      (await newAudits()).filter((a) => a.action === "site.backups.restore.finished"),
    ).toEqual([]);

    // Settle returns running -> pending.
    executorScript.setStatusSequence(op1, [
      { jobId: op1, state: "running", failure: null, snapshot: null },
    ]);
    const recRunning = await app.outboxWorker.recoverUnknownOperations();
    expect(recRunning).toEqual({ markedUnknown: 0, convergedSucceeded: 0, convergedFailed: 0 });
    expect((await dbClient.db.select().from(operations).where(eq(operations.id, op1)))[0]?.status).toBe("unknown");

    // Settle throws -> pending.
    executorScript.setStatusSequence(op1, [new Error("executor unavailable")]);
    const recErr = await app.outboxWorker.recoverUnknownOperations();
    expect(recErr).toEqual({ markedUnknown: 0, convergedSucceeded: 0, convergedFailed: 0 });
    expect((await dbClient.db.select().from(operations).where(eq(operations.id, op1)))[0]?.status).toBe("unknown");

    // Settle returns succeeded -> settled with address update and one audit.
    executorScript.setStatusSequence(op1, [
      { jobId: op1, state: "succeeded", failure: null, snapshot: null },
    ]);
    const recOk = await app.outboxWorker.recoverUnknownOperations();
    expect(recOk).toEqual({ markedUnknown: 0, convergedSucceeded: 1, convergedFailed: 0 });

    expect(executorScript.calls.filter((c) => c.action === "restore")).toHaveLength(1);
    expect(executorScript.calls.filter((c) => c.action === "settle")).toHaveLength(3);
    expect(sim.jobs.filter((j) => j.kind === "wordpress.set-url")).toHaveLength(1);

    const [settledOp1] = await dbClient.db
      .select()
      .from(operations)
      .where(eq(operations.id, op1));
    const [settledBak1] = await dbClient.db
      .select()
      .from(siteBackups)
      .where(eq(siteBackups.id, b1));
    expect(settledOp1?.status).toBe("succeeded");
    expect(settledBak1?.restoreStatus).toBe("succeeded");
    expect(settledBak1?.restoreProblem).toBeNull();

    const audits1 = (await newAudits()).filter(
      (a) =>
        a.action === "site.backups.restore.finished" &&
        (a.details as Record<string, unknown>)["operationId"] === op1,
    );
    expect(audits1).toHaveLength(1);

    // 2. settle answering unknown -> failed with interrupted and OPERATION_INTERRUPTED.
    sim.backupState.finishHeld();
    const { backupId: b2 } = await seedSucceededBackup();
    const { operationId: op2 } = await enqueueRestore(b2);
    await dbClient.db
      .update(operations)
      .set({ status: "unknown", leaseExpiresAt: null })
      .where(eq(operations.id, op2));
    executorScript.setStatusSequence(op2, [
      { jobId: op2, state: "unknown", failure: null, snapshot: null },
    ]);

    const recUnknown = await app.outboxWorker.recoverUnknownOperations();
    expect(recUnknown.convergedFailed).toBe(1);

    const [settledOp2] = await dbClient.db
      .select()
      .from(operations)
      .where(eq(operations.id, op2));
    const [settledBak2] = await dbClient.db
      .select()
      .from(siteBackups)
      .where(eq(siteBackups.id, b2));
    expect(settledOp2?.status).toBe("failed");
    expect(settledOp2?.errorCode).toBe("OPERATION_INTERRUPTED");
    expect(settledBak2?.restoreStatus).toBe("failed");
    expect(settledBak2?.restoreProblem).toBe("interrupted");
    expect(executorScript.calls.filter((c) => c.action === "restore")).toHaveLength(1);

    const audits2 = (await newAudits()).filter(
      (a) =>
        a.action === "site.backups.restore.finished" &&
        (a.details as Record<string, unknown>)["operationId"] === op2,
    );
    expect(audits2).toHaveLength(1);
    expect(audits2[0]?.details).toEqual({
      operationId: op2,
      backupId: b2,
      outcome: "failed",
      problem: "interrupted",
    });
  });

  // C1: an owner change gave the site a new database password; a backup from before holds the old one in its files.
  const MOVED_PW = "c1".repeat(32);
  const giveNewDatabasePassword = () =>
    upsertEncryptedSecretTransactional(dbClient.db, {
      organizationId: orgAId,
      siteId: siteA1Id,
      secretKey: "SITE_DB_PASSWORD",
      value: MOVED_PW,
      masterKey: KEY,
      actorId: null,
    });
  const kinds = () => sim.jobs.map((j) => j.kind);

  it("a restore after an owner change writes the stored database password into the site's files before the address job (C1)", async () => {
    await giveNewDatabasePassword();
    const { backupId } = await seedSucceededBackup();
    const { operationId } = await enqueueRestore(backupId);
    expect(await app.outboxWorker.processPendingOnce()).toEqual({ claimed: 1, succeeded: 1, failed: 0 });
    expect(kinds()).toEqual(["wordpress.settle", "wordpress.set-url"]);
    expect(sim.jobs[0]).toMatchObject({
      jobId: `job_${operationId.replace(/^op_/, "")}_rdbpw`,
      siteId: siteA1Id,
      organizationId: orgAId,
      serviceInstanceId: siteA1ServiceId,
      params: { phpVersion: "8.4" },
      resolvedSecrets: { HP_DB_PASSWORD: MOVED_PW },
    });
    const dump = JSON.stringify([
      await dbClient.db.select().from(operations),
      await dbClient.db.select().from(operationSteps),
      await dbClient.db.select().from(auditEvents),
      await dbClient.db.select().from(outboxEvents),
    ]);
    expect(dump).not.toContain(MOVED_PW);

    // A configuration the job cannot rewrite is left as it is, and the restore ends as before.
    sim.jobs.length = 0;
    sim.failNextJob("wordpress.settle", 20, "");
    const { backupId: b2 } = await seedSucceededBackup();
    const { operationId: op2 } = await enqueueRestore(b2);
    expect(await app.outboxWorker.processPendingOnce()).toEqual({ claimed: 1, succeeded: 1, failed: 0 });
    expect(kinds()).toEqual(["wordpress.settle", "wordpress.set-url"]);
    expect((await dbClient.db.select().from(operations).where(eq(operations.id, op2)))[0]?.status).toBe("succeeded");

    // Any other failure of the job fails the restore step; the address job never runs.
    sim.jobs.length = 0;
    sim.failNextJob("wordpress.settle", 1, "");
    const { backupId: b3 } = await seedSucceededBackup();
    const { operationId: op3 } = await enqueueRestore(b3);
    expect(await app.outboxWorker.processPendingOnce()).toEqual({ claimed: 1, succeeded: 0, failed: 1 });
    expect(kinds()).toEqual(["wordpress.settle"]);
    expect((await dbClient.db.select().from(operations).where(eq(operations.id, op3)))[0]?.status).toBe("failed");
    const steps3 = await dbClient.db.select().from(operationSteps).where(eq(operationSteps.operationId, op3));
    expect(steps3.find((s) => s.key === "restore")?.status).toBe("failed");
    const [row3] = await dbClient.db.select().from(siteBackups).where(eq(siteBackups.id, b3));
    expect(row3?.restoreStatus).toBe("failed");
    // The files and databases were already switched: the site is not as it was.
    expect(row3?.restoreProblem).toBe("undo_incomplete");
  });

  it("recovery that finishes a restore also writes the stored database password before the address job (C1)", async () => {
    await giveNewDatabasePassword();
    applier.pollMs = 15;
    applier.pollGiveUpMs = 45;
    const { backupId } = await seedSucceededBackup();
    const { operationId } = await enqueueRestore(backupId);
    executorScript.setStatusSequence(operationId, [new Error("status timeout")]);
    expect(await app.outboxWorker.processPendingOnce()).toEqual({ claimed: 1, succeeded: 0, failed: 1 });
    expect(kinds()).toEqual([]);

    executorScript.setStatusSequence(operationId, [{ jobId: operationId, state: "succeeded", failure: null, snapshot: null }]);
    expect(await app.outboxWorker.recoverUnknownOperations()).toEqual({ markedUnknown: 0, convergedSucceeded: 1, convergedFailed: 0 });
    expect(kinds()).toEqual(["wordpress.settle", "wordpress.set-url"]);
    expect(sim.jobs[0]?.resolvedSecrets).toEqual({ HP_DB_PASSWORD: MOVED_PW });
  });

  // Issue #238: the executor refuses a second job of the same site and kind while one runs. For the password job that
  // is the answer to an earlier send of the same job, not a failure of this one.
  const alreadyRunning = () => Object.assign(new Error("Site job already running"), { code: "RESOURCE_LOCKED" });

  it("a database password job refused as already running is left to recovery, which settles the restore from the job's result (#238)", async () => {
    await giveNewDatabasePassword();
    const { backupId } = await seedSucceededBackup();
    const { operationId } = await enqueueRestore(backupId);
    let sends = 0;
    sim.onJob = async (req) => {
      if (req.kind !== "wordpress.settle") return;
      sends += 1;
      if (sends === 1) throw alreadyRunning();
    };

    expect(await app.outboxWorker.processPendingOnce()).toEqual({ claimed: 1, succeeded: 0, failed: 1 });
    expect((await dbClient.db.select().from(operations).where(eq(operations.id, operationId)))[0]).toMatchObject({
      status: "unknown",
      errorCode: "OPERATION_AMBIGUOUS",
    });
    const [pending] = await dbClient.db.select().from(siteBackups).where(eq(siteBackups.id, backupId));
    expect(pending?.restoreStatus).toBe("running");
    expect(pending?.restoreProblem).toBeNull();
    expect(kinds()).toEqual(["wordpress.settle"]);

    // The next pass sends it again once the first one has ended: it answers, the restore succeeds and the address job runs.
    expect(await app.outboxWorker.recoverUnknownOperations()).toEqual({ markedUnknown: 0, convergedSucceeded: 1, convergedFailed: 0 });
    expect(kinds()).toEqual(["wordpress.settle", "wordpress.settle", "wordpress.set-url"]);
    const [settled] = await dbClient.db.select().from(siteBackups).where(eq(siteBackups.id, backupId));
    expect(settled?.restoreStatus).toBe("succeeded");
    expect(settled?.restoreProblem).toBeNull();
    expect((await dbClient.db.select().from(operations).where(eq(operations.id, operationId)))[0]?.status).toBe("succeeded");
  });

  it("holds SITE_STEP_LEASE_MS during the database password job so recovery does not send it again or free the site lock (#238)", async () => {
    await giveNewDatabasePassword();
    applier.leaseMs = 80;
    applier.pollMs = 10;
    const { backupId } = await seedSucceededBackup();
    const { operationId } = await enqueueRestore(backupId);

    let sends = 0;
    let releaseFirstSend!: () => void;
    const firstSendEntered = new Promise<void>((resolve) => {
      const gate = new Promise<void>((release) => {
        releaseFirstSend = release;
      });
      sim.onJob = async (req) => {
        if (req.kind !== "wordpress.settle") return;
        sends += 1;
        if (sends === 1) {
          resolve();
          await gate;
        } else {
          throw alreadyRunning();
        }
      };
    });

    const runPromise = app.outboxWorker.processPendingOnce();
    try {
      await firstSendEntered;
      // Longer than the short lease of the restore, while the job still runs.
      await new Promise((resolve) => setTimeout(resolve, 140));
      const midRecovery = await app.outboxWorker.recoverUnknownOperations();
      expect(midRecovery.markedUnknown).toBe(0);
      expect(kinds().filter((k) => k === "wordpress.settle")).toHaveLength(1);
    } finally {
      releaseFirstSend();
      await runPromise.catch(() => undefined);
    }

    expect(await runPromise).toEqual({ claimed: 1, succeeded: 1, failed: 0 });
    expect(kinds()).toEqual(["wordpress.settle", "wordpress.set-url"]);
    const [row] = await dbClient.db.select().from(siteBackups).where(eq(siteBackups.id, backupId));
    expect(row?.restoreStatus).toBe("succeeded");
    expect((await dbClient.db.select().from(operations).where(eq(operations.id, operationId)))[0]?.status).toBe("succeeded");
  });

  it("a site type without the database password job runs nothing for it at a restore (C1)", async () => {
    const config = app.nestApp.get<ControlPlaneRuntimeConfig>(CONTROL_PLANE_CONFIG_TOKEN);
    const restorer = new SiteRestoreApplier(applier, dbClient, sim, config, () => ({
      ...WORDPRESS_API_SITE_TYPE,
      databasePasswordJob: null,
    }));
    vi.spyOn(applier, "apply").mockImplementation((op) => restorer.apply(op));
    const { backupId } = await seedSucceededBackup();
    await enqueueRestore(backupId);
    expect(await app.outboxWorker.processPendingOnce()).toEqual({ claimed: 1, succeeded: 1, failed: 0 });
    expect(kinds()).toEqual(["wordpress.set-url"]);
  });

  it("runs only the address step when recovering a restore whose restore step already succeeded", async () => {
    const { backupId } = await seedSucceededBackup({
      siteUrl: "http://pre-crash.hotelroma-restore.it",
    });
    await dbClient.db
      .update(sites)
      .set({ siteUrl: "https://post-crash.hotelroma-restore.it" })
      .where(eq(sites.id, siteA1Id));

    const { operationId } = await enqueueRestore(backupId);
    await dbClient.db
      .update(operations)
      .set({ status: "unknown", leaseExpiresAt: null })
      .where(eq(operations.id, operationId));
    await dbClient.db
      .update(operationSteps)
      .set({ status: "succeeded", message: "Backup restored" })
      .where(and(eq(operationSteps.operationId, operationId), eq(operationSteps.key, "restore")));
    await dbClient.db
      .update(operationSteps)
      .set({ status: "unknown" })
      .where(
        and(
          eq(operationSteps.operationId, operationId),
          eq(operationSteps.key, "update_address"),
        ),
      );

    executorScript.reset();
    const rec = await app.outboxWorker.recoverUnknownOperations();
    expect(rec).toEqual({ markedUnknown: 0, convergedSucceeded: 1, convergedFailed: 0 });

    // Neither restore nor settle is called when restore step already succeeded.
    expect(executorScript.calls).toEqual([]);
    expect(sim.jobs).toHaveLength(1);
    expect(sim.jobs[0]).toMatchObject({
      jobId: `job_${operationId.replace(/^op_/, "")}_rurl`,
      kind: "wordpress.set-url",
      params: {
        phpVersion: "8.4",
        siteUrl: "https://post-crash.hotelroma-restore.it",
        previousUrl: "http://pre-crash.hotelroma-restore.it",
      },
    });

    const [opRow] = await dbClient.db
      .select()
      .from(operations)
      .where(eq(operations.id, operationId));
    const [bakRow] = await dbClient.db
      .select()
      .from(siteBackups)
      .where(eq(siteBackups.id, backupId));
    expect(opRow?.status).toBe("succeeded");
    expect(bakRow?.restoreStatus).toBe("succeeded");
    expect(bakRow?.restoreProblem).toBeNull();

    const audits = (await newAudits()).filter(
      (a) =>
        a.action === "site.backups.restore.finished" &&
        (a.details as Record<string, unknown>)["operationId"] === operationId,
    );
    expect(audits).toHaveLength(1);

    // Crash after row settle / before succeedOperation -> recovery finishes op without double audit or second set-url.
    await dbClient.db
      .update(operations)
      .set({ status: "unknown", leaseExpiresAt: null })
      .where(eq(operations.id, operationId));
    const rec2 = await app.outboxWorker.recoverUnknownOperations();
    expect(rec2).toEqual({ markedUnknown: 0, convergedSucceeded: 1, convergedFailed: 0 });
    expect(sim.jobs).toHaveLength(1);
    const auditsAfter = (await newAudits()).filter(
      (a) =>
        a.action === "site.backups.restore.finished" &&
        (a.details as Record<string, unknown>)["operationId"] === operationId,
    );
    expect(auditsAfter).toHaveLength(1);
  });

  // Issue #272: the address job after a succeeded restore step is a change like the password job: an answer that was
  // lost leaves its outcome unknown. The record says "not updated" only when the job said so, or when the bound ran out.
  describe("an address job whose answer is lost (issue #272)", () => {
    const MINUTE = 60_000;
    const HOUR = 60 * MINUTE;
    const clock = { t: Date.now() };
    // What the client throws for a change whose answer arrived and could not be read, and for one that got no answer.
    const unreadableAnswer = () =>
      new ExecutorIpcClientError("Unreadable docker-executor IPC answer after mutating command dispatch: not JSON", "OPERATION_AMBIGUOUS", 502, true);
    const noAnswer = () =>
      new ExecutorIpcClientError("Timed out waiting for docker-executor IPC response after mutating command dispatch", "OPERATION_AMBIGUOUS", 502, true);
    const addressJobs = () => sim.jobs.filter((j) => j.kind === "wordpress.set-url");
    const opRow = async (id: string) => (await dbClient.db.select().from(operations).where(eq(operations.id, id)))[0]!;
    const restoreOf = async (backupId: string) =>
      (
        await dbClient.db
          .select({ status: siteBackups.restoreStatus, problem: siteBackups.restoreProblem })
          .from(siteBackups)
          .where(eq(siteBackups.id, backupId))
      )[0]!;
    const addressStep = async (opId: string) =>
      (
        await dbClient.db
          .select({ status: operationSteps.status, message: operationSteps.message })
          .from(operationSteps)
          .where(and(eq(operationSteps.operationId, opId), eq(operationSteps.key, "update_address")))
      )[0]!;
    const finishedAudits = async (opId: string) =>
      (await newAudits()).filter(
        (a) => a.action === "site.backups.restore.finished" && (a.details as Record<string, unknown>)["operationId"] === opId,
      );
    const unconfirmed = (id: string) =>
      dbClient.db
        .select()
        .from(auditEvents)
        .where(and(eq(auditEvents.targetId, id), eq(auditEvents.action, RECOVERY_UNCONFIRMED_AUDIT_ACTION)));
    const worker = () => {
      app.outboxWorker.recoveryReads = new RecoveryReadBound(() => clock.t);
      return app.outboxWorker;
    };
    /** A restore whose files are back and whose first address job got no usable answer: in doubt, as the worker leaves it. */
    async function lostAnswer(fail: () => Error): Promise<{ opId: string; backupId: string }> {
      sim.onJob = async (req) => {
        if (req.kind === "wordpress.set-url") throw fail();
      };
      const { backupId } = await seedSucceededBackup({ siteUrl: "http://old.hotelroma-restore.it" });
      const { operationId } = await enqueueRestore(backupId);
      expect(await app.outboxWorker.processPendingOnce()).toEqual({ claimed: 1, succeeded: 0, failed: 1 });
      return { opId: operationId, backupId };
    }

    it("leaves the restore unknown with the address step not settled and nothing finished; recovery sends the same job and settles it with no problem", async () => {
      const { opId, backupId } = await lostAnswer(noAnswer);

      // The worker leaves a step that was running as `unknown`; it is neither failed nor skipped, and the next pass runs it.
      expect(await opRow(opId)).toMatchObject({ status: "unknown", errorCode: "OPERATION_AMBIGUOUS" });
      expect(await addressStep(opId)).toMatchObject({ status: "unknown" });
      expect(await restoreOf(backupId)).toEqual({ status: "running", problem: null });
      expect(await finishedAudits(opId)).toEqual([]);
      expect(addressJobs()).toHaveLength(1);

      // The next pass sends the same job again; this time it answers 0.
      sim.onJob = undefined;
      expect(await app.outboxWorker.recoverUnknownOperations()).toEqual({ markedUnknown: 0, convergedSucceeded: 1, convergedFailed: 0 });

      expect(addressJobs().map((j) => j.jobId)).toEqual([`job_${opId.replace(/^op_/, "")}_rurl`, `job_${opId.replace(/^op_/, "")}_rurl`]);
      expect((await opRow(opId)).status).toBe("succeeded");
      expect(await addressStep(opId)).toMatchObject({ status: "succeeded" });
      expect(await restoreOf(backupId)).toEqual({ status: "succeeded", problem: null });
      const finished = await finishedAudits(opId);
      expect(finished).toHaveLength(1);
      expect(finished[0]?.details).toEqual({ operationId: opId, backupId, outcome: "succeeded", problem: null });
    });

    it("an answer that stays unreadable ends within the bound: succeeded with address_not_updated, and the job is not sent again", async () => {
      const { opId, backupId } = await lostAnswer(unreadableAnswer);
      const w = worker();
      await w.recoverUnknownOperations();
      clock.t += RECOVERY_READ_GIVE_UP_MS - 1;
      await w.recoverUnknownOperations();
      expect((await opRow(opId)).status).toBe("unknown");
      expect(await addressStep(opId)).toMatchObject({ status: "running" });
      expect(await restoreOf(backupId)).toEqual({ status: "running", problem: null });
      expect(await finishedAudits(opId)).toEqual([]);
      expect(addressJobs()).toHaveLength(3);

      clock.t += 1;
      expect(await w.recoverUnknownOperations()).toEqual({ markedUnknown: 0, convergedSucceeded: 1, convergedFailed: 0 });

      expect((await opRow(opId)).status).toBe("succeeded");
      expect(await addressStep(opId)).toEqual({ status: "failed", message: "Could not update the site address" });
      expect(await restoreOf(backupId)).toEqual({ status: "succeeded", problem: "address_not_updated" });
      const finished = await finishedAudits(opId);
      expect(finished).toHaveLength(1);
      expect(finished[0]?.details).toEqual({ operationId: opId, backupId, outcome: "succeeded", problem: "address_not_updated" });
      // The job was sent once per pass, the last one included; nothing after it, and it is not the "not confirmed" closing.
      expect(addressJobs()).toHaveLength(4);
      await w.recoverUnknownOperations();
      expect(addressJobs()).toHaveLength(4);
      expect(await unconfirmed(opId)).toEqual([]);
      expect(w.recoveryReads.size).toBe(0);
    });

    it("no answer at all is a wait: it settles with address_not_updated only after the eight hours of the restore", async () => {
      const { opId, backupId } = await lostAnswer(noAnswer);
      const w = worker();
      for (let pass = 0; pass < 4; pass += 1) {
        await w.recoverUnknownOperations();
        clock.t += RECOVERY_READ_GIVE_UP_MS;
      }
      expect((await opRow(opId)).status).toBe("unknown");
      expect(await addressStep(opId)).toMatchObject({ status: "running" });
      expect(await restoreOf(backupId)).toEqual({ status: "running", problem: null });
      expect(await finishedAudits(opId)).toEqual([]);

      await dbClient.db
        .update(operations)
        .set({ startedAt: new Date(Date.now() - SITE_RESTORE_POLL_DEADLINE_MS - MINUTE) })
        .where(eq(operations.id, opId));
      await w.recoverUnknownOperations();

      expect((await opRow(opId)).status).toBe("succeeded");
      expect(await restoreOf(backupId)).toEqual({ status: "succeeded", problem: "address_not_updated" });
      expect(await addressStep(opId)).toMatchObject({ status: "failed" });
      expect(await finishedAudits(opId)).toHaveLength(1);
      expect(HOUR * 8).toBe(SITE_RESTORE_POLL_DEADLINE_MS);
    });

    it("a resend refused because the first job still runs is a wait and does not count towards the bound", async () => {
      const { opId, backupId } = await lostAnswer(unreadableAnswer);
      const w = worker();
      // The executor still holds the first job: every resend is refused (RESOURCE_LOCKED), for longer than the bound.
      sim.onJob = async (req) => {
        if (req.kind === "wordpress.set-url") throw Object.assign(new Error("Site job already running"), { code: "RESOURCE_LOCKED" });
      };
      for (let pass = 0; pass < 3; pass += 1) {
        await w.recoverUnknownOperations();
        clock.t += RECOVERY_READ_GIVE_UP_MS;
      }
      expect((await opRow(opId)).status).toBe("unknown");
      expect(await restoreOf(backupId)).toEqual({ status: "running", problem: null });
      expect(await finishedAudits(opId)).toEqual([]);
      expect(addressJobs().length).toBeGreaterThan(1);

      // The first job ended; the next resend answers 0.
      sim.onJob = undefined;
      await w.recoverUnknownOperations();
      expect((await opRow(opId)).status).toBe("succeeded");
      expect(await restoreOf(backupId)).toEqual({ status: "succeeded", problem: null });
      expect(await finishedAudits(opId)).toHaveLength(1);
    });

    it("a resend that answers with an exit code other than 0 settles with address_not_updated at once", async () => {
      const { opId, backupId } = await lostAnswer(noAnswer);
      sim.onJob = undefined;
      sim.failNextJob("wordpress.set-url", 1, "wp cli failed");

      expect(await app.outboxWorker.recoverUnknownOperations()).toEqual({ markedUnknown: 0, convergedSucceeded: 1, convergedFailed: 0 });

      expect(addressJobs()).toHaveLength(2);
      expect((await opRow(opId)).status).toBe("succeeded");
      expect(await addressStep(opId)).toMatchObject({ status: "failed" });
      expect(await restoreOf(backupId)).toEqual({ status: "succeeded", problem: "address_not_updated" });
      expect(await finishedAudits(opId)).toHaveLength(1);
    });

    /** A restore whose poll got no answer: the restore step still runs, and recovery asks the executor to settle it. */
    async function lostPoll(): Promise<{ opId: string; backupId: string }> {
      applier.pollMs = 15;
      applier.pollGiveUpMs = 45;
      const { backupId } = await seedSucceededBackup({ siteUrl: "http://old.hotelroma-restore.it" });
      const { operationId } = await enqueueRestore(backupId);
      executorScript.setStatusSequence(operationId, [new Error("status timeout")]);
      expect(await app.outboxWorker.processPendingOnce()).toEqual({ claimed: 1, succeeded: 0, failed: 1 });
      return { opId: operationId, backupId };
    }
    const settledOk = (opId: string): BackupJobStatus => ({ jobId: opId, state: "succeeded", failure: null, snapshot: null });

    it("a pass that reads the settle answer and runs the password job, then gets no answer for the address job, leaves the restore unknown with no recovery error", async () => {
      const { opId, backupId } = await lostPoll();
      const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      executorScript.setStatusSequence(opId, [settledOk(opId)]);
      sim.onJob = async (req) => {
        if (req.kind === "wordpress.set-url") throw noAnswer();
      };

      expect(await worker().recoverUnknownOperations()).toEqual({ markedUnknown: 0, convergedSucceeded: 0, convergedFailed: 0 });

      // The address job is in doubt, as when recovery finds the restore step already done: the next pass sends it again.
      expect(warn.mock.calls.filter(([line]) => String(line).includes("operation_recovery_failed"))).toEqual([]);
      expect((await opRow(opId)).status).toBe("unknown");
      expect(await addressStep(opId)).toMatchObject({ status: "running" });
      expect(await restoreOf(backupId)).toEqual({ status: "running", problem: null });
      expect(await finishedAudits(opId)).toEqual([]);
      expect(addressJobs()).toHaveLength(1);

      sim.onJob = undefined;
      expect(await app.outboxWorker.recoverUnknownOperations()).toEqual({ markedUnknown: 0, convergedSucceeded: 1, convergedFailed: 0 });
      expect(addressJobs().map((j) => j.jobId)).toEqual([`job_${opId.replace(/^op_/, "")}_rurl`, `job_${opId.replace(/^op_/, "")}_rurl`]);
      expect((await opRow(opId)).status).toBe("succeeded");
      expect(await restoreOf(backupId)).toEqual({ status: "succeeded", problem: null });
      expect(await finishedAudits(opId)).toHaveLength(1);
    });

    it("unreadable settle answers before the address job do not shorten its limit", async () => {
      const { opId, backupId } = await lostPoll();
      const w = worker();
      // The settle answer cannot be read: the count of this operation starts.
      executorScript.setStatusSequence(opId, [unreadableAnswer()]);
      await w.recoverUnknownOperations();
      expect(w.recoveryReads.size).toBe(1);
      clock.t += RECOVERY_READ_GIVE_UP_MS - 1;

      // It is read at last, the password job passes, and the address job's answer cannot be read: its own count starts here.
      executorScript.setStatusSequence(opId, [settledOk(opId)]);
      sim.onJob = async (req) => {
        if (req.kind === "wordpress.set-url") throw unreadableAnswer();
      };
      await w.recoverUnknownOperations();
      clock.t += 1;
      await w.recoverUnknownOperations();

      // The bound has passed since the first unreadable answer of the settle, not since the address job's.
      expect((await opRow(opId)).status).toBe("unknown");
      expect(await addressStep(opId)).toMatchObject({ status: "running" });
      expect(await restoreOf(backupId)).toEqual({ status: "running", problem: null });
      expect(await finishedAudits(opId)).toEqual([]);
      expect(addressJobs()).toHaveLength(2);

      // The address job gets the whole bound.
      clock.t += RECOVERY_READ_GIVE_UP_MS - 2;
      await w.recoverUnknownOperations();
      expect((await opRow(opId)).status).toBe("unknown");
      clock.t += 1;
      expect(await w.recoverUnknownOperations()).toEqual({ markedUnknown: 0, convergedSucceeded: 1, convergedFailed: 0 });
      expect((await opRow(opId)).status).toBe("succeeded");
      expect(await restoreOf(backupId)).toEqual({ status: "succeeded", problem: "address_not_updated" });
      expect(await unconfirmed(opId)).toEqual([]);
    });
  });

  // Issue #254: the address job is refused the same way when recovery sends it again while the first send still runs.
  // The refusal answers that earlier send: recording "address not updated" for it would be a false record.
  it("an address job refused as already running is left to recovery, which sends it again and settles the restore with no problem (#254)", async () => {
    const { backupId } = await seedSucceededBackup();
    const { operationId } = await enqueueRestore(backupId);
    let sends = 0;
    sim.onJob = async (req) => {
      if (req.kind !== "wordpress.set-url") return;
      sends += 1;
      if (sends === 1) throw alreadyRunning();
    };
    const addressJobs = () => sim.jobs.filter((j) => j.kind === "wordpress.set-url");
    const finished = async () =>
      (await newAudits()).filter(
        (a) => a.action === "site.backups.restore.finished" && (a.details as Record<string, unknown>)["operationId"] === operationId,
      );
    const addressStep = async () =>
      (await dbClient.db.select().from(operationSteps).where(and(eq(operationSteps.operationId, operationId), eq(operationSteps.key, "update_address"))))[0];

    expect(await app.outboxWorker.processPendingOnce()).toEqual({ claimed: 1, succeeded: 0, failed: 1 });
    expect((await dbClient.db.select().from(operations).where(eq(operations.id, operationId)))[0]).toMatchObject({
      status: "unknown",
      errorCode: "OPERATION_AMBIGUOUS",
    });
    expect((await addressStep())?.status).not.toBe("failed");
    const [pending] = await dbClient.db.select().from(siteBackups).where(eq(siteBackups.id, backupId));
    expect(pending?.restoreStatus).toBe("running");
    expect(pending?.restoreProblem).toBeNull();
    expect(await finished()).toHaveLength(0);
    expect(addressJobs()).toHaveLength(1);

    // The next pass sends the same job again, once the first has ended: it answers, and the restore succeeds.
    expect(await app.outboxWorker.recoverUnknownOperations()).toEqual({ markedUnknown: 0, convergedSucceeded: 1, convergedFailed: 0 });
    expect(addressJobs()).toHaveLength(2);
    expect(addressJobs()[1]?.jobId).toBe(addressJobs()[0]?.jobId);
    expect((await addressStep())?.status).toBe("succeeded");
    const [settled] = await dbClient.db.select().from(siteBackups).where(eq(siteBackups.id, backupId));
    expect(settled?.restoreStatus).toBe("succeeded");
    expect(settled?.restoreProblem).toBeNull();
    expect((await dbClient.db.select().from(operations).where(eq(operations.id, operationId)))[0]?.status).toBe("succeeded");
    expect(await finished()).toHaveLength(1);
  });

  it("handles download prepare apply (ready with readyUntil, failed with class) and recovery (status unknown -> interrupted)", async () => {
    // 1. Succeeded download preparation via simulator.
    const { backupId: okBakId } = await seedSucceededBackup();
    const { operationId: okOpId } = await enqueueDownload(okBakId);
    const okRes = await app.outboxWorker.processPendingOnce();
    expect(okRes).toEqual({ claimed: 1, succeeded: 1, failed: 0 });

    const archiveCalls = executorScript.calls.filter((c) => c.action === "archive");
    expect(archiveCalls).toHaveLength(1);
    expect(archiveCalls[0]?.jobId).toBe(okOpId);

    const [okBak] = await dbClient.db
      .select()
      .from(siteBackups)
      .where(eq(siteBackups.id, okBakId));
    expect(okBak?.archiveStatus).toBe("ready");
    expect(okBak?.archiveProblem).toBeNull();
    expect(okBak?.archiveReadyUntil).not.toBeNull();

    const [okOp] = await dbClient.db.select().from(operations).where(eq(operations.id, okOpId));
    expect(okOp?.status).toBe("succeeded");

    // 2. Failed download preparation with executor failure class.
    const { backupId: failBakId } = await seedSucceededBackup();
    sim.backupState.failNext("no_space");
    const { operationId: failOpId } = await enqueueDownload(failBakId);
    const failRes = await app.outboxWorker.processPendingOnce();
    expect(failRes).toEqual({ claimed: 1, succeeded: 0, failed: 1 });

    const [failBak] = await dbClient.db
      .select()
      .from(siteBackups)
      .where(eq(siteBackups.id, failBakId));
    expect(failBak?.archiveStatus).toBe("failed");
    expect(failBak?.archiveReadyUntil).toBeNull();
    expect(failBak?.archiveProblem).toBe("no_space");

    const [failOp] = await dbClient.db
      .select()
      .from(operations)
      .where(eq(operations.id, failOpId));
    expect(failOp?.status).toBe("failed");
    expect(failOp?.errorCode).toBe("INTERNAL_ERROR");

    // 3. Recovery of unknown download op when executor restarted -> status answers unknown -> interrupted.
    const { backupId: recBakId } = await seedSucceededBackup();
    const { operationId: recOpId } = await enqueueDownload(recBakId);
    sim.backupState.holdJobs(true);
    await sim.backupState.handle({
      action: "archive",
      jobId: recOpId,
      siteId: siteA1Id,
      target: TARGET,
      snapshotId: (
        await dbClient.db
          .select({ snapshotId: siteBackups.snapshotId })
          .from(siteBackups)
          .where(eq(siteBackups.id, recBakId))
      )[0]!.snapshotId!,
    });
    sim.backupState.holdJobs(false);
    sim.backupState.simulateRestart();

    await dbClient.db
      .update(operations)
      .set({ status: "unknown", leaseExpiresAt: null })
      .where(eq(operations.id, recOpId));
    await dbClient.db
      .update(operationSteps)
      .set({ status: "unknown" })
      .where(and(eq(operationSteps.operationId, recOpId), eq(operationSteps.key, "prepare")));

    executorScript.reset();
    const recRes = await app.outboxWorker.recoverUnknownOperations();
    expect(recRes.convergedFailed).toBe(1);
    expect(executorScript.calls.filter((c) => c.action === "status" && c.jobId === recOpId)).toHaveLength(1);
    expect(executorScript.calls.filter((c) => c.action === "archive")).toEqual([]);

    const [recBak] = await dbClient.db
      .select()
      .from(siteBackups)
      .where(eq(siteBackups.id, recBakId));
    expect(recBak?.archiveStatus).toBe("failed");
    expect(recBak?.archiveReadyUntil).toBeNull();
    expect(recBak?.archiveProblem).toBe("interrupted");

    const [recOp] = await dbClient.db.select().from(operations).where(eq(operations.id, recOpId));
    expect(recOp?.status).toBe("failed");
    expect(recOp?.errorCode).toBe("OPERATION_INTERRUPTED");

    const [siteRow] = await dbClient.db
      .select({ status: sites.status })
      .from(sites)
      .where(eq(sites.id, siteA1Id));
    expect(siteRow?.status).toBe("ready");

    // 4. Recovery of unknown download op when status answers running -> pending, then succeeded -> ready.
    const expiresIso = new Date(Date.now() + 3_600_000).toISOString();
    const { backupId: recOkBakId } = await seedSucceededBackup();
    const { operationId: recOkOpId } = await enqueueDownload(recOkBakId);
    await dbClient.db
      .update(operations)
      .set({ status: "unknown", leaseExpiresAt: null })
      .where(eq(operations.id, recOkOpId));
    executorScript.reset();
    executorScript.setStatusSequence(recOkOpId, [
      { jobId: recOkOpId, state: "running", failure: null, snapshot: null, archive: null },
      {
        jobId: recOkOpId,
        state: "succeeded",
        failure: null,
        snapshot: null,
        archive: {
          sizeBytes: 4096,
          readyAt: new Date().toISOString(),
          expiresAt: expiresIso,
        },
      },
    ]);
    const recPending = await app.outboxWorker.recoverUnknownOperations();
    expect(recPending).toEqual({ markedUnknown: 0, convergedSucceeded: 0, convergedFailed: 0 });
    const recReady = await app.outboxWorker.recoverUnknownOperations();
    expect(recReady).toEqual({ markedUnknown: 0, convergedSucceeded: 1, convergedFailed: 0 });
    expect(executorScript.calls.filter((c) => c.action === "archive")).toEqual([]);
    const [recOkBak] = await dbClient.db
      .select()
      .from(siteBackups)
      .where(eq(siteBackups.id, recOkBakId));
    expect(recOkBak?.archiveStatus).toBe("ready");
    expect(recOkBak?.archiveReadyUntil?.toISOString()).toBe(expiresIso);
  });

  describe("a read of the download job that keeps failing (issue #183)", () => {
    const MINUTE = 60_000;
    const clock = { t: Date.now() };
    const coded = (code: string) => Object.assign(new Error(`executor said ${code}`), { code });
    const callsOf = (opId: string) => executorScript.calls.filter((c) => "jobId" in c && c.jobId === opId).map((c) => c.action);
    const opRow = async (id: string) => (await dbClient.db.select().from(operations).where(eq(operations.id, id)))[0]!;
    const archiveOf = async (backupId: string) =>
      (
        await dbClient.db
          .select({ status: siteBackups.archiveStatus, problem: siteBackups.archiveProblem, readyUntil: siteBackups.archiveReadyUntil })
          .from(siteBackups)
          .where(eq(siteBackups.id, backupId))
      )[0]!;
    const prepareStep = async (opId: string) =>
      (
        await dbClient.db
          .select({ status: operationSteps.status, message: operationSteps.message })
          .from(operationSteps)
          .where(and(eq(operationSteps.operationId, opId), eq(operationSteps.key, "prepare")))
      )[0]!;
    const unconfirmed = (id: string) =>
      dbClient.db
        .select()
        .from(auditEvents)
        .where(and(eq(auditEvents.targetId, id), eq(auditEvents.action, RECOVERY_UNCONFIRMED_AUDIT_ACTION)));
    const worker = () => {
      app.outboxWorker.recoveryReads = new RecoveryReadBound(() => clock.t);
      return app.outboxWorker;
    };
    /** A download whose archive job ran while the operation's lease ran out: in doubt, as the worker leaves it. */
    async function inDoubt(): Promise<{ opId: string; backupId: string }> {
      const { backupId } = await seedSucceededBackup();
      const { operationId } = await enqueueDownload(backupId);
      await dbClient.db.update(operations).set({ status: "unknown", leaseExpiresAt: null }).where(eq(operations.id, operationId));
      return { opId: operationId, backupId };
    }

    it("a download whose job cannot be read for the whole bound is closed as not confirmed: archive interrupted, only reads sent", async () => {
      const { opId, backupId } = await inDoubt();
      const w = worker();
      executorScript.setStatusSequence(opId, [coded("INTERNAL_ERROR")]);
      await w.recoverUnknownOperations();
      clock.t += RECOVERY_READ_GIVE_UP_MS - 1;
      await w.recoverUnknownOperations();
      expect((await opRow(opId)).status).toBe("unknown");
      expect((await archiveOf(backupId)).status).toBe("preparing");

      clock.t += 1;
      await w.recoverUnknownOperations();

      expect(await opRow(opId)).toMatchObject({ status: "failed", errorCode: "OPERATION_AMBIGUOUS", errorMessage: RECOVERY_UNCONFIRMED_TEXT });
      // What a download whose job the executor no longer knows gets: nobody is offered a file that may not exist.
      expect(await archiveOf(backupId)).toEqual({ status: "failed", problem: "interrupted", readyUntil: null });
      expect(await prepareStep(opId)).toEqual({ status: "failed", message: RECOVERY_UNCONFIRMED_TEXT });
      const rows = await unconfirmed(opId);
      expect(rows).toHaveLength(1);
      expect(rows[0]!.details).toEqual({
        operationId: opId,
        kind: "site.backups.download",
        resourceType: "site",
        resourceId: siteA1Id,
        minutesWaited: 30,
        failure: "error_code",
      });
      expect(callsOf(opId)).toEqual(["status", "status", "status"]);

      // A second pass finds nothing in doubt: no read, no row.
      const closed = await opRow(opId);
      await w.recoverUnknownOperations();
      expect(callsOf(opId)).toHaveLength(3);
      expect(await opRow(opId)).toEqual(closed);
      expect(await unconfirmed(opId)).toHaveLength(1);
      expect(w.recoveryReads.size).toBe(0);
    });

    it("an executor that cannot be reached never closes it; an answer it can read starts the count again", async () => {
      const { opId } = await inDoubt();
      const w = worker();
      const honest = [coded("DOCKER_ENGINE_UNAVAILABLE"), Object.assign(coded("OPERATION_AMBIGUOUS"), { ambiguousOutcome: true }), coded("RESOURCE_LOCKED")];
      for (let pass = 0; pass < 48; pass += 1) {
        executorScript.setStatusSequence(opId, [honest[pass % honest.length]!]);
        await w.recoverUnknownOperations();
        clock.t += 30 * MINUTE;
      }
      expect((await opRow(opId)).status).toBe("unknown");
      expect(w.recoveryReads.size).toBe(0);

      // Counted, then an answer it can read (the job runs), then counted again: the bound is counted from the last one.
      executorScript.setStatusSequence(opId, [
        coded("INTERNAL_ERROR"),
        { jobId: opId, state: "running", failure: null, snapshot: null, archive: null },
        coded("INTERNAL_ERROR"),
      ]);
      await w.recoverUnknownOperations();
      clock.t += 20 * MINUTE;
      await w.recoverUnknownOperations();
      clock.t += 20 * MINUTE;
      await w.recoverUnknownOperations();
      clock.t += RECOVERY_READ_GIVE_UP_MS - MINUTE;
      await w.recoverUnknownOperations();
      expect((await opRow(opId)).status).toBe("unknown");

      clock.t += MINUTE;
      await w.recoverUnknownOperations();
      expect(await opRow(opId)).toMatchObject({ status: "failed", errorCode: "OPERATION_AMBIGUOUS" });
      expect((await unconfirmed(opId))[0]!.details).toMatchObject({ minutesWaited: 30 });
      expect(callsOf(opId).filter((a) => a !== "status")).toEqual([]);
    });

    it("a download unlocked by hand while the last read fails is closed once: the unlock settled its archive, the closing writes none", async () => {
      const { opId, backupId } = await inDoubt();
      const w = worker();
      let unlockNow = false;
      executorScript.setStatusSequence(opId, [
        async () => {
          if (unlockNow) await unlockOperationBreakGlass(dbClient.db, { operationId: opId, reason: "checked by hand" });
          throw coded("INTERNAL_ERROR");
        },
      ]);
      await w.recoverUnknownOperations();
      clock.t += RECOVERY_READ_GIVE_UP_MS;
      unlockNow = true;
      await w.recoverUnknownOperations();

      expect(await opRow(opId)).toMatchObject({ status: "failed", errorCode: "OPERATION_AMBIGUOUS" });
      expect(await unconfirmed(opId)).toEqual([]);
      // The unlock settled the archive as the closing does (issue #201): nobody is offered a file that may not exist.
      expect(await archiveOf(backupId)).toEqual({ status: "failed", problem: "interrupted", readyUntil: null });
    });
  });

  describe("a restore whose settling keeps failing (issue #199)", () => {
    const MINUTE = 60_000;
    const HOUR = 60 * MINUTE;
    const clock = { t: Date.now() };
    const coded = (code: string) => Object.assign(new Error(`executor said ${code}`), { code });
    const running = (opId: string): BackupJobStatus => ({ jobId: opId, state: "running", failure: null, snapshot: null });
    const succeeded = (opId: string): BackupJobStatus => ({ jobId: opId, state: "succeeded", failure: null, snapshot: null });
    // What the client throws for a change whose answer arrived and could not be read, and for one that got no answer.
    const unreadableAnswer = () =>
      new ExecutorIpcClientError("Unreadable docker-executor IPC answer after mutating command dispatch: not JSON", "OPERATION_AMBIGUOUS", 502, true);
    const noAnswer = () =>
      new ExecutorIpcClientError("Timed out waiting for docker-executor IPC response after mutating command dispatch", "OPERATION_AMBIGUOUS", 502, true);
    const callsOf = (opId: string) => executorScript.calls.filter((c) => "jobId" in c && c.jobId === opId).map((c) => c.action);
    const opRow = async (id: string) => (await dbClient.db.select().from(operations).where(eq(operations.id, id)))[0]!;
    const restoreOf = async (backupId: string) =>
      (
        await dbClient.db
          .select({ status: siteBackups.restoreStatus, problem: siteBackups.restoreProblem })
          .from(siteBackups)
          .where(eq(siteBackups.id, backupId))
      )[0]!;
    const stepsOf = async (opId: string) =>
      Object.fromEntries(
        (await dbClient.db.select().from(operationSteps).where(eq(operationSteps.operationId, opId))).map((s) => [
          s.key,
          { status: s.status, message: s.message },
        ]),
      );
    const unconfirmed = (id: string) =>
      dbClient.db
        .select()
        .from(auditEvents)
        .where(and(eq(auditEvents.targetId, id), eq(auditEvents.action, RECOVERY_UNCONFIRMED_AUDIT_ACTION)));
    const finishedAudits = async () => (await newAudits()).filter((a) => a.action === "site.backups.restore.finished");
    const worker = () => {
      app.outboxWorker.recoveryReads = new RecoveryReadBound(() => clock.t);
      return app.outboxWorker;
    };
    /** A restore the executor was running when its lease ran out: in doubt, as the worker leaves it. */
    async function inDoubt(startedAgoMs = 0): Promise<{ opId: string; backupId: string }> {
      const { backupId } = await seedSucceededBackup();
      const { operationId } = await enqueueRestore(backupId);
      await dbClient.db
        .update(operationSteps)
        .set({ status: "running", message: "Restoring site files and database" })
        .where(and(eq(operationSteps.operationId, operationId), eq(operationSteps.key, "restore")));
      await dbClient.db
        .update(operations)
        .set({ status: "unknown", leaseExpiresAt: null, startedAt: new Date(Date.now() - startedAgoMs) })
        .where(eq(operations.id, operationId));
      return { opId: operationId, backupId };
    }
    const startedAgo = (opId: string, ms: number) =>
      dbClient.db.update(operations).set({ startedAt: new Date(Date.now() - ms) }).where(eq(operations.id, opId));
    /** Closed as not confirmed: the row failed, the operation failed, nothing succeeded, the site lock is free. */
    async function expectClosed(opId: string, backupId: string) {
      expect(await opRow(opId)).toMatchObject({ status: "failed", errorCode: "OPERATION_AMBIGUOUS", errorMessage: RECOVERY_UNCONFIRMED_TEXT });
      expect(await restoreOf(backupId)).toEqual({ status: "failed", problem: "outcome_unconfirmed" });
      expect(await stepsOf(opId)).toMatchObject({
        restore: { status: "failed", message: RECOVERY_UNCONFIRMED_TEXT },
        update_address: { status: "skipped" },
      });
      expect(await unconfirmed(opId)).toHaveLength(1);
      expect(await finishedAudits()).toEqual([]);
      // The lock is free: another action on the site is accepted.
      await expect(enqueueDownload(backupId)).resolves.toMatchObject({ operationId: expect.any(String) });
    }

    it("a restore whose settle is refused with an error code for the whole bound is closed as not confirmed, and nothing is sent again", async () => {
      const { opId, backupId } = await inDoubt();
      const w = worker();
      executorScript.setStatusSequence(opId, [coded("INTERNAL_ERROR")]);
      await w.recoverUnknownOperations();
      clock.t += RECOVERY_READ_GIVE_UP_MS - 1;
      await w.recoverUnknownOperations();
      expect((await opRow(opId)).status).toBe("unknown");
      expect((await restoreOf(backupId)).status).toBe("running");

      clock.t += 1;
      expect(await w.recoverUnknownOperations()).toEqual({ markedUnknown: 0, convergedSucceeded: 0, convergedFailed: 1 });

      await expectClosed(opId, backupId);
      expect((await unconfirmed(opId))[0]!.details).toEqual({
        operationId: opId,
        kind: "site.backups.restore",
        resourceType: "site",
        resourceId: siteA1Id,
        minutesWaited: 30,
        failure: "error_code",
      });
      // Only the reads it sent before: never the restore, never a job of the site.
      expect(callsOf(opId)).toEqual(["settle", "settle", "settle"]);
      expect(sim.jobs).toEqual([]);

      // A second pass finds nothing in doubt.
      const closed = await opRow(opId);
      await w.recoverUnknownOperations();
      expect(callsOf(opId)).toHaveLength(3);
      expect(await opRow(opId)).toEqual(closed);
      expect(await unconfirmed(opId)).toHaveLength(1);
      expect(w.recoveryReads.size).toBe(0);
    });

    it("an executor that cannot be reached for hours never closes it; an answer it can read starts the count again", async () => {
      const { opId, backupId } = await inDoubt();
      const w = worker();
      const honest = [coded("DOCKER_ENGINE_UNAVAILABLE"), noAnswer(), coded("RESOURCE_LOCKED")];
      for (let pass = 0; pass < 48; pass += 1) {
        executorScript.setStatusSequence(opId, [honest[pass % honest.length]!]);
        await w.recoverUnknownOperations();
        clock.t += 30 * MINUTE;
      }
      expect((await opRow(opId)).status).toBe("unknown");
      expect((await restoreOf(backupId)).status).toBe("running");
      expect(w.recoveryReads.size).toBe(0);

      // Counted, then an answer it can read (still running), then counted again: the bound is counted from the last one.
      executorScript.setStatusSequence(opId, [coded("INTERNAL_ERROR"), running(opId), coded("INTERNAL_ERROR")]);
      await w.recoverUnknownOperations();
      clock.t += 20 * MINUTE;
      await w.recoverUnknownOperations();
      clock.t += 20 * MINUTE;
      await w.recoverUnknownOperations();
      clock.t += RECOVERY_READ_GIVE_UP_MS - MINUTE;
      await w.recoverUnknownOperations();
      expect((await opRow(opId)).status).toBe("unknown");

      clock.t += MINUTE;
      await w.recoverUnknownOperations();
      await expectClosed(opId, backupId);
      expect(callsOf(opId).filter((a) => a !== "settle")).toEqual([]);
    });

    it("the restore's deadline is longer than every step of a restore at its executor limit, in whole hours (issue #236)", () => {
      // Three image pulls (the site's, the database's and the address step's), the two prepare-limit steps, the two
      // fetches, the gate and the switch, the files and the finish: the executor never waits longer in all.
      const limits =
        3 * PULL_TIMEOUT_MS +
        2 * BACKUP_RESTORE_PREPARE_TIMEOUT_MS +
        2 * BACKUP_RESTORE_FETCH_TIMEOUT_MS +
        2 * BACKUP_RESTORE_SWITCH_TIMEOUT_MS +
        BACKUP_RESTORE_FILES_TIMEOUT_MS +
        BACKUP_RESTORE_FINISH_TIMEOUT_MS;
      expect(SITE_RESTORE_POLL_DEADLINE_MS).toBeGreaterThan(limits);
      expect(SITE_RESTORE_POLL_DEADLINE_MS % HOUR).toBe(0);
      expect(SITE_RESTORE_POLL_DEADLINE_MS).toBe(8 * HOUR);
    });

    it("a restore the executor still gives as running is left alone past six hours, and closed as not confirmed after eight (issue #236)", async () => {
      // 7 h 50 min: past the 6 h of a backup, inside the restore's own deadline (a long restore is not cut short).
      const { opId, backupId } = await inDoubt(7 * HOUR + 50 * MINUTE);
      const w = worker();
      executorScript.setStatusSequence(opId, [running(opId)]);
      for (let pass = 0; pass < 3; pass += 1) {
        await w.recoverUnknownOperations();
        clock.t += 31 * MINUTE;
      }
      expect((await opRow(opId)).status).toBe("unknown");
      expect((await restoreOf(backupId)).status).toBe("running");
      expect(await unconfirmed(opId)).toEqual([]);

      await startedAgo(opId, SITE_RESTORE_POLL_DEADLINE_MS + MINUTE);
      await w.recoverUnknownOperations();

      // Not the download's "timeout": nobody knows that it failed.
      await expectClosed(opId, backupId);
      expect((await unconfirmed(opId))[0]!.details).toMatchObject({ kind: "site.backups.restore", minutesWaited: 480, failure: "past_deadline" });
      expect(callsOf(opId).filter((a) => a !== "settle")).toEqual([]);
      expect(sim.jobs).toEqual([]);
    });

    describe("when the executor says it succeeded but the database password job does not answer", () => {
      beforeEach(async () => {
        await giveNewDatabasePassword();
      });

      it("an answer that stays unreadable for the whole bound closes it as not confirmed, never as succeeded", async () => {
        const { opId, backupId } = await inDoubt();
        const w = worker();
        executorScript.setStatusSequence(opId, [succeeded(opId)]);
        sim.onJob = async () => {
          throw unreadableAnswer();
        };
        await w.recoverUnknownOperations();
        clock.t += RECOVERY_READ_GIVE_UP_MS - 1;
        await w.recoverUnknownOperations();
        expect((await opRow(opId)).status).toBe("unknown");
        expect((await restoreOf(backupId)).status).toBe("running");
        expect(kinds()).toEqual(["wordpress.settle", "wordpress.settle"]);

        clock.t += 1;
        await w.recoverUnknownOperations();

        await expectClosed(opId, backupId);
        expect((await unconfirmed(opId))[0]!.details).toMatchObject({ minutesWaited: 30, failure: "unreadable_answer" });
        // The job was sent once per pass, as before; nothing after it (no address job) and nothing once closed.
        expect(kinds()).toEqual(["wordpress.settle", "wordpress.settle", "wordpress.settle"]);
        await w.recoverUnknownOperations();
        expect(kinds()).toHaveLength(3);
        expect(callsOf(opId)).toEqual(["settle", "settle", "settle"]);
      });

      it("no answer at all is a wait: it is closed only by the eight hours of the restore", async () => {
        const { opId, backupId } = await inDoubt(7 * HOUR);
        const w = worker();
        executorScript.setStatusSequence(opId, [succeeded(opId)]);
        sim.onJob = async () => {
          throw noAnswer();
        };
        for (let pass = 0; pass < 4; pass += 1) {
          await w.recoverUnknownOperations();
          clock.t += RECOVERY_READ_GIVE_UP_MS;
        }
        expect((await opRow(opId)).status).toBe("unknown");
        expect((await restoreOf(backupId)).status).toBe("running");
        expect(await unconfirmed(opId)).toEqual([]);

        await startedAgo(opId, SITE_RESTORE_POLL_DEADLINE_MS + MINUTE);
        await w.recoverUnknownOperations();

        await expectClosed(opId, backupId);
        expect((await unconfirmed(opId))[0]!.details).toMatchObject({ minutesWaited: 480, failure: "past_deadline" });
      });
    });
  });

  // Issue #202: the executor starts the restore or the archive and its answer cannot be read. The calls go through the
  // real client to a server that runs the simulator and answers garbage, so the error the API sees is the client's own.
  describe("a restore or an archive whose start answer cannot be read (issue #202)", () => {
    const coded = (code: string) => Object.assign(new Error(`executor said ${code}`), { code });
    const clock = { t: Date.now() };
    const callsOf = (opId: string) => executorScript.calls.filter((c) => "jobId" in c && c.jobId === opId).map((c) => c.action);
    const opRow = async (id: string) => (await dbClient.db.select().from(operations).where(eq(operations.id, id)))[0]!;
    const restoreOf = async (backupId: string) =>
      (
        await dbClient.db
          .select({ status: siteBackups.restoreStatus, problem: siteBackups.restoreProblem })
          .from(siteBackups)
          .where(eq(siteBackups.id, backupId))
      )[0]!;
    const archiveOf = async (backupId: string) =>
      (
        await dbClient.db
          .select({ status: siteBackups.archiveStatus, problem: siteBackups.archiveProblem, readyUntil: siteBackups.archiveReadyUntil })
          .from(siteBackups)
          .where(eq(siteBackups.id, backupId))
      )[0]!;
    const unconfirmed = (id: string) =>
      dbClient.db
        .select()
        .from(auditEvents)
        .where(and(eq(auditEvents.targetId, id), eq(auditEvents.action, RECOVERY_UNCONFIRMED_AUDIT_ACTION)));
    const worker = () => {
      app.outboxWorker.recoveryReads = new RecoveryReadBound(() => clock.t);
      return app.outboxWorker;
    };
    let executor: UnreadableExecutor;
    let direct: typeof sim.backups;
    beforeEach(async () => {
      direct = sim.backups;
      executor = await startUnreadableExecutor(
        sim,
        (path, body) => path === "/v1/backups" && (body["action"] === "restore" || body["action"] === "archive"),
      );
      const { client } = executor;
      sim.backups = ((req: BackupsIpcRequest) => client.backups(req)) as typeof sim.backups;
    });
    afterEach(async () => {
      sim.backups = direct;
      await executor.stop();
    });

    /** The restore ran at the executor, its answer was lost: the operation is parked as unknown, the row still running. */
    async function restoreParked(): Promise<{ opId: string; backupId: string }> {
      const { backupId } = await seedSucceededBackup();
      const { operationId: opId } = await enqueueRestore(backupId);
      expect(await app.outboxWorker.processPendingOnce()).toEqual({ claimed: 1, succeeded: 0, failed: 1 });
      expect(await opRow(opId)).toMatchObject({ status: "unknown", errorCode: "OPERATION_AMBIGUOUS" });
      expect(await restoreOf(backupId)).toEqual({ status: "running", problem: null });
      expect(callsOf(opId)).toEqual(["restore"]);
      expect(executor.garbled()).toBe(1);
      return { opId, backupId };
    }

    it("a restore: the operation is parked, the settle that follows reads it succeeded, and the restore is sent once", async () => {
      const { opId, backupId } = await restoreParked();
      expect(await newAudits().then((a) => a.filter((r) => r.action === "site.backups.restore.finished"))).toEqual([]);

      expect(await app.outboxWorker.recoverUnknownOperations()).toEqual({ markedUnknown: 0, convergedSucceeded: 1, convergedFailed: 0 });

      expect(await opRow(opId)).toMatchObject({ status: "succeeded", errorCode: null });
      expect(await restoreOf(backupId)).toEqual({ status: "succeeded", problem: null });
      expect((await newAudits()).filter((a) => a.action === "site.backups.restore.finished")).toHaveLength(1);
      expect(callsOf(opId)).toEqual(["restore", "settle"]);
      expect(JSON.stringify(await dbClient.db.select().from(operations))).not.toContain(UNREADABLE_BODY);
    });

    it("a restore: a job the executor does not know ends interrupted, and nothing is sent again", async () => {
      const { opId, backupId } = await restoreParked();
      executorScript.setStatusSequence(opId, [{ jobId: opId, state: "unknown", failure: null, snapshot: null }]);

      expect(await app.outboxWorker.recoverUnknownOperations()).toEqual({ markedUnknown: 0, convergedSucceeded: 0, convergedFailed: 1 });

      expect(await opRow(opId)).toMatchObject({ status: "failed", errorCode: "OPERATION_INTERRUPTED" });
      expect(await restoreOf(backupId)).toEqual({ status: "failed", problem: "interrupted" });
      expect(callsOf(opId)).toEqual(["restore", "settle"]);
    });

    it("a restore: a settle that keeps failing is closed by the bound, the lock is released, and the restore is not sent again", async () => {
      const { opId, backupId } = await restoreParked();
      const w = worker();
      executorScript.setStatusSequence(opId, [coded("INTERNAL_ERROR")]);
      await w.recoverUnknownOperations();
      clock.t += RECOVERY_READ_GIVE_UP_MS - 1;
      await w.recoverUnknownOperations();
      expect((await opRow(opId)).status).toBe("unknown");
      await expect(enqueueDownload(backupId)).rejects.toThrow();

      clock.t += 1;
      await w.recoverUnknownOperations();

      expect(await opRow(opId)).toMatchObject({ status: "failed", errorCode: "OPERATION_AMBIGUOUS", errorMessage: RECOVERY_UNCONFIRMED_TEXT });
      expect(await restoreOf(backupId)).toEqual({ status: "failed", problem: "outcome_unconfirmed" });
      expect(await unconfirmed(opId)).toHaveLength(1);
      expect((await newAudits()).filter((a) => a.action === "site.backups.restore.finished")).toEqual([]);
      expect(callsOf(opId)).toEqual(["restore", "settle", "settle", "settle"]);
      await expect(enqueueDownload(backupId)).resolves.toMatchObject({ operationId: expect.any(String) });
    });

    /** The archive was prepared at the executor, its answer was lost: parked as unknown, the row still preparing. */
    async function archiveParked(): Promise<{ opId: string; backupId: string }> {
      const { backupId } = await seedSucceededBackup();
      const { operationId: opId } = await enqueueDownload(backupId);
      expect(await app.outboxWorker.processPendingOnce()).toEqual({ claimed: 1, succeeded: 0, failed: 1 });
      expect(await opRow(opId)).toMatchObject({ status: "unknown", errorCode: "OPERATION_AMBIGUOUS" });
      expect((await archiveOf(backupId)).status).toBe("preparing");
      expect(callsOf(opId)).toEqual(["archive"]);
      expect(executor.garbled()).toBe(1);
      return { opId, backupId };
    }

    it("an archive: the operation is parked, the status that follows reads it ready, and the archive is sent once", async () => {
      const { opId, backupId } = await archiveParked();

      expect(await app.outboxWorker.recoverUnknownOperations()).toEqual({ markedUnknown: 0, convergedSucceeded: 1, convergedFailed: 0 });

      expect(await opRow(opId)).toMatchObject({ status: "succeeded", errorCode: null });
      expect(await archiveOf(backupId)).toMatchObject({ status: "ready", problem: null, readyUntil: expect.any(Date) });
      expect(callsOf(opId)).toEqual(["archive", "status"]);
    });

    it("an archive: a job the executor does not know ends interrupted, and nothing is sent again", async () => {
      const { opId, backupId } = await archiveParked();
      sim.backupState.expireArchives();
      sim.backupState.simulateRestart();

      await app.outboxWorker.recoverUnknownOperations();

      expect(await opRow(opId)).toMatchObject({ status: "failed", errorCode: "OPERATION_INTERRUPTED" });
      expect(await archiveOf(backupId)).toEqual({ status: "failed", problem: "interrupted", readyUntil: null });
      expect(callsOf(opId)).toEqual(["archive", "status"]);
    });

    it("an archive: a status that keeps failing is closed by the bound, the lock is released, and the archive is not sent again", async () => {
      const { opId, backupId } = await archiveParked();
      const w = worker();
      executorScript.setStatusSequence(opId, [coded("INTERNAL_ERROR")]);
      await w.recoverUnknownOperations();
      clock.t += RECOVERY_READ_GIVE_UP_MS - 1;
      await w.recoverUnknownOperations();
      expect((await opRow(opId)).status).toBe("unknown");

      clock.t += 1;
      await w.recoverUnknownOperations();

      expect(await opRow(opId)).toMatchObject({ status: "failed", errorCode: "OPERATION_AMBIGUOUS", errorMessage: RECOVERY_UNCONFIRMED_TEXT });
      expect(await archiveOf(backupId)).toEqual({ status: "failed", problem: "interrupted", readyUntil: null });
      expect(await unconfirmed(opId)).toHaveLength(1);
      expect(callsOf(opId)).toEqual(["archive", "status", "status", "status"]);
      await expect(enqueueDownload(backupId)).resolves.toMatchObject({ operationId: expect.any(String) });
    });
  });

  // Issue #202: the database password job of a restore. The job id is the same on every recovery pass and the executor
  // gives a job no dedupe: every send runs it again (it writes the same stored password, so it is safe to repeat). The
  // answer goes through the real client, to a server that runs the simulator and answers garbage.
  describe("the database password job of a restore whose answer cannot be read (issue #202)", () => {
    const PASS_MS = 5_000; // the outbox's pass while it listens: the shortest gap between two recovery passes
    const clock = { t: Date.now() };
    const callsOf = (opId: string) => executorScript.calls.filter((c) => "jobId" in c && c.jobId === opId).map((c) => c.action);
    const opRow = async (id: string) => (await dbClient.db.select().from(operations).where(eq(operations.id, id)))[0]!;
    const restoreOf = async (backupId: string) =>
      (
        await dbClient.db
          .select({ status: siteBackups.restoreStatus, problem: siteBackups.restoreProblem })
          .from(siteBackups)
          .where(eq(siteBackups.id, backupId))
      )[0]!;
    const unconfirmed = (id: string) =>
      dbClient.db
        .select()
        .from(auditEvents)
        .where(and(eq(auditEvents.targetId, id), eq(auditEvents.action, RECOVERY_UNCONFIRMED_AUDIT_ACTION)));
    let executor: UnreadableExecutor;
    let direct: typeof sim.runSiteJob;
    beforeEach(async () => {
      clock.t = Date.now();
      await giveNewDatabasePassword();
      direct = sim.runSiteJob;
      executor = await startUnreadableExecutor(sim, (path, body) => path === "/v1/jobs/run" && String(body["jobId"]).endsWith("_rdbpw"));
      const { client } = executor;
      sim.runSiteJob = ((req: Parameters<typeof sim.runSiteJob>[0]) => client.runSiteJob(req)) as typeof sim.runSiteJob;
    });
    afterEach(async () => {
      sim.runSiteJob = direct;
      await executor.stop();
    });

    it(
      "is sent at most 362 times: once at the apply, then once per pass of 5 s until the 30 minutes close the restore as not confirmed",
      async () => {
        const { backupId } = await seedSucceededBackup();
        const { operationId: opId } = await enqueueRestore(backupId);
        const jobId = `job_${opId.replace(/^op_/, "")}_rdbpw`;
        const sent = () => sim.jobs.filter((j) => j.jobId === jobId).length;

        // The restore ran at the executor; the password job answered and the answer is garbage: parked, not failed.
        expect(await app.outboxWorker.processPendingOnce()).toEqual({ claimed: 1, succeeded: 0, failed: 1 });
        expect(await opRow(opId)).toMatchObject({ status: "unknown", errorCode: "OPERATION_AMBIGUOUS" });
        expect(await restoreOf(backupId)).toEqual({ status: "running", problem: null });
        expect(sent()).toBe(1);
        expect(executor.garbled()).toBe(1);

        app.outboxWorker.recoveryReads = new RecoveryReadBound(() => clock.t);
        let passes = 0;
        while ((await opRow(opId)).status === "unknown") {
          expect(passes).toBeLessThan(400);
          await app.outboxWorker.recoverUnknownOperations();
          passes += 1;
          clock.t += PASS_MS;
        }

        // The first pass counts the first failure; the pass that finds 30 minutes behind it closes the restore.
        expect(passes).toBe(361);
        expect(sent()).toBe(362);
        expect(await opRow(opId)).toMatchObject({ status: "failed", errorCode: "OPERATION_AMBIGUOUS", errorMessage: RECOVERY_UNCONFIRMED_TEXT });
        expect(await restoreOf(backupId)).toEqual({ status: "failed", problem: "outcome_unconfirmed" });
        const closed = await unconfirmed(opId);
        expect(closed).toHaveLength(1);
        expect(closed[0]!.details).toMatchObject({ minutesWaited: 30, failure: "unreadable_answer" });
        expect((await newAudits()).filter((a) => a.action === "site.backups.restore.finished")).toEqual([]);
        // Nothing but the password job was sent to the site: no address job, and nothing after the close.
        expect([...new Set(sim.jobs.map((j) => j.jobId))]).toEqual([jobId]);
        await app.outboxWorker.recoverUnknownOperations();
        expect(sent()).toBe(362);
        expect(callsOf(opId).filter((a) => a === "restore")).toEqual(["restore"]);
      },
      120_000,
    );
  });

  it("retention discards archives of deleted/forgotten rows once and ignores discardArchive errors", async () => {
    const oldDate = new Date(Date.now() - 20 * 86_400_000);
    const newerDate = new Date(Date.now() - 1 * 86_400_000);

    // The newest retentionDays good copies stay whatever their age (R207 restore.3), so fill them with newer copies.
    for (let i = 0; i < SETTINGS.retentionDays; i++)
      await seedSucceededBackup({ startedAt: new Date(newerDate.getTime() - i * 60_000), kind: "nightly" });

    // Expired succeeded backup with a ready archive -> must call discardArchive once before delete.
    const { backupId: oldForgottenId } = await seedSucceededBackup({
      startedAt: oldDate,
      kind: "nightly",
    });
    const oldArchiveOpId = newOpHex();
    await dbClient.db
      .update(siteBackups)
      .set({
        archiveOperationId: oldArchiveOpId,
        archiveStatus: "ready",
        archiveReadyUntil: new Date(Date.now() + 3_600_000),
      })
      .where(eq(siteBackups.id, oldForgottenId));

    // Expired failed backup with an archive status -> must call discardArchive once before drop.
    const oldFailedArchiveOpId = newOpHex();
    const { id: oldFailedId } = await insertSiteBackup(dbClient.db, {
      siteId: siteA1Id,
      kind: "nightly",
      status: "failed",
      operationId: null,
      problem: "timeout",
      startedAt: oldDate,
    });
    await dbClient.db
      .update(siteBackups)
      .set({
        archiveOperationId: oldFailedArchiveOpId,
        archiveStatus: "failed",
        archiveProblem: "other",
      })
      .where(eq(siteBackups.id, oldFailedId));

    // Expired succeeded backup whose archive was replaced (archiveStatus null, archiveOperationId still set) -> must NOT call discardArchive.
    const { backupId: replacedBakId } = await seedSucceededBackup({
      startedAt: new Date(oldDate.getTime() - 10_000),
      kind: "nightly",
    });
    await dbClient.db
      .update(siteBackups)
      .set({
        archiveOperationId: newOpHex(),
        archiveStatus: null,
      })
      .where(eq(siteBackups.id, replacedBakId));

    // Trigger retention via site.backups.create.
    const { operation: createOp } = await dbClient.db.transaction(async (tx) => {
      const res = await enqueueOperationTransactional(tx as unknown as HostingPanelDatabase, {
        organizationId: orgAId,
        kind: "site.backups.create",
        resourceType: "site",
        resourceId: siteA1Id,
        requestedByUserId: ownerAUserId,
        lockKey: `site:${siteA1Id}`,
        leaseDurationMs: BACKUP_LEASE_MS,
        steps: SITE_BACKUP_STEPS,
        outboxPayload: { siteId: siteA1Id },
      });
      await insertSiteBackup(tx, {
        siteId: siteA1Id,
        kind: "manual",
        status: "running",
        operationId: res.operation.id,
      });
      return res;
    });

    // Retention works on copies: the rows seeded above belong to the legacy S3 target.
    await repairLegacyBackupCopies(dbClient.db);
    executorScript.reset();
    const firstRun = await app.outboxWorker.processPendingOnce();
    expect(firstRun).toEqual({ claimed: 1, succeeded: 1, failed: 0 });
    expect((await dbClient.db.select().from(operations).where(eq(operations.id, createOp.id)))[0]?.status).toBe("succeeded");

    const discardCalls = executorScript.calls.filter((c) => c.action === "discardArchive");
    expect(discardCalls.map((c) => c.jobId).sort()).toEqual(
      [oldArchiveOpId, oldFailedArchiveOpId].sort(),
    );

    const remainingIds = (
      await dbClient.db.select({ id: siteBackups.id }).from(siteBackups)
    ).map((r) => r.id);
    expect(remainingIds).not.toContain(oldForgottenId);
    expect(remainingIds).not.toContain(oldFailedId);
    expect(remainingIds).not.toContain(replacedBakId);

    // Throwing discardArchive must not stop retention from deleting rows or failing the op.
    const { backupId: throwBakId } = await seedSucceededBackup({
      startedAt: oldDate,
      kind: "nightly",
    });
    const throwArchiveOpId = newOpHex();
    await dbClient.db
      .update(siteBackups)
      .set({
        archiveOperationId: throwArchiveOpId,
        archiveStatus: "ready",
        archiveReadyUntil: new Date(Date.now() + 3_600_000),
      })
      .where(eq(siteBackups.id, throwBakId));

    executorScript.reset();
    executorScript.setHandlers({
      onDiscardArchive: () => {
        throw new Error("executor temporarily down");
      },
    });

    const { operation: secondCreateOp } = await dbClient.db.transaction(async (tx) => {
      const res = await enqueueOperationTransactional(tx as unknown as HostingPanelDatabase, {
        organizationId: orgAId,
        kind: "site.backups.create",
        resourceType: "site",
        resourceId: siteA1Id,
        requestedByUserId: ownerAUserId,
        lockKey: `site:${siteA1Id}`,
        leaseDurationMs: BACKUP_LEASE_MS,
        steps: SITE_BACKUP_STEPS,
        outboxPayload: { siteId: siteA1Id },
      });
      await insertSiteBackup(tx, {
        siteId: siteA1Id,
        kind: "manual",
        status: "running",
        operationId: res.operation.id,
      });
      return res;
    });

    await repairLegacyBackupCopies(dbClient.db);
    const secondRun = await app.outboxWorker.processPendingOnce();
    expect(secondRun).toEqual({ claimed: 1, succeeded: 1, failed: 0 });
    expect((await dbClient.db.select().from(operations).where(eq(operations.id, secondCreateOp.id)))[0]?.status).toBe("succeeded");
    expect(
      await dbClient.db.select().from(siteBackups).where(eq(siteBackups.id, throwBakId)),
    ).toEqual([]);
  });

  /** The local target (one per installation), and a succeeded copy of the backup on it with its own snapshot. */
  async function addLocalCopy(backupId: string, status: "succeeded" | "failed"): Promise<{ targetId: string; snapshotId: string | null }> {
    const [existing] = await dbClient.db.select({ id: backupTargets.id }).from(backupTargets).where(eq(backupTargets.kind, "local"));
    const targetId =
      existing?.id ??
      (await insertLocalTarget(dbClient.db, { name: "On this server", customerSelectable: true, actorId: adminUserId })).id;
    await insertSiteBackupCopies(dbClient.db, backupId, newOpHex(), [{ targetId, priority: 2, required: false }]);
    const [copy] = await dbClient.db.select().from(siteBackupCopies).where(eq(siteBackupCopies.backupId, backupId));
    let snapshotId: string | null = null;
    if (status === "succeeded") {
      const jobId = newOpHex();
      await sim.backupState.handle({
        action: "start",
        jobId,
        siteId: siteA1Id,
        serviceInstanceId: siteA1ServiceId,
        target: { kind: "local", targetId },
      } as BackupsIpcRequest & { action: "start" });
      snapshotId = (await sim.backupState.handle({ action: "status", jobId })).snapshot!.snapshotId;
      await settleSiteBackupCopy(dbClient.db, copy!.id, { status: "succeeded", snapshotId, sizeBytes: 1 });
    } else {
      await settleSiteBackupCopy(dbClient.db, copy!.id, { status: "failed", problem: "other" });
    }
    return { targetId, snapshotId };
  }

  it("restores from the copy named by restore_target_id: that target and that copy's snapshot, even when the target is archived", async () => {
    const { backupId, snapshotId: rowSnapshot } = await seedSucceededBackup();
    const local = await addLocalCopy(backupId, "succeeded");
    const { operationId } = await enqueueRestore(backupId);
    await dbClient.db.update(siteBackups).set({ restoreTargetId: local.targetId }).where(eq(siteBackups.id, backupId));
    await archiveBackupTarget(dbClient.db, local.targetId);

    expect(await app.outboxWorker.processPendingOnce()).toEqual({ claimed: 1, succeeded: 1, failed: 0 });
    const call = executorScript.calls.find((c) => c.action === "restore" && c.jobId === operationId);
    expect(call).toMatchObject({ target: { kind: "local", targetId: local.targetId }, snapshotId: local.snapshotId });
    expect(local.snapshotId).not.toBe(rowSnapshot);
    expect((await dbClient.db.select().from(siteBackups).where(eq(siteBackups.id, backupId)))[0]?.restoreStatus).toBe("succeeded");
  });

  it("prepares the archive from the copy named by archive_target_id", async () => {
    const { backupId } = await seedSucceededBackup();
    const local = await addLocalCopy(backupId, "succeeded");
    const { operationId } = await enqueueDownload(backupId);
    await dbClient.db.update(siteBackups).set({ archiveTargetId: local.targetId }).where(eq(siteBackups.id, backupId));

    expect(await app.outboxWorker.processPendingOnce()).toEqual({ claimed: 1, succeeded: 1, failed: 0 });
    const call = executorScript.calls.find((c) => c.action === "archive" && c.jobId === operationId);
    expect(call).toMatchObject({ target: { kind: "local", targetId: local.targetId }, snapshotId: local.snapshotId });
    expect((await dbClient.db.select().from(siteBackups).where(eq(siteBackups.id, backupId)))[0]?.archiveStatus).toBe("ready");
  });

  it("fails a restore whose selected copy has no snapshot, without touching the site or the executor", async () => {
    const { backupId } = await seedSucceededBackup();
    const local = await addLocalCopy(backupId, "failed");
    const { operationId } = await enqueueRestore(backupId);
    await dbClient.db.update(siteBackups).set({ restoreTargetId: local.targetId }).where(eq(siteBackups.id, backupId));

    expect(await app.outboxWorker.processPendingOnce()).toEqual({ claimed: 1, succeeded: 0, failed: 1 });
    expect(executorScript.calls.filter((c) => c.action === "restore")).toHaveLength(0);
    const [row] = await dbClient.db.select().from(siteBackups).where(eq(siteBackups.id, backupId));
    expect(row).toMatchObject({ restoreStatus: "failed", restoreProblem: "other" });
    const [op] = await dbClient.db.select().from(operations).where(eq(operations.id, operationId));
    expect(op?.status).toBe("failed");
  });

  it("never stores or logs the sentinel S3 secret across outbox, steps, audits, operation errors, or logs", async () => {
    const logs: unknown[][] = [];
    for (const level of ["log", "info", "warn", "error", "debug"] as const) {
      vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
        logs.push(args);
      });
    }

    const { backupId } = await seedSucceededBackup();
    const { operationId: restoreOpId } = await enqueueRestore(backupId);
    await app.outboxWorker.processPendingOnce();

    const { operationId: downloadOpId } = await enqueueDownload(backupId);
    await app.outboxWorker.processPendingOnce();

    const restoreCall = executorScript.calls.find(
      (c) => c.action === "restore" && c.jobId === restoreOpId,
    );
    const archiveCall = executorScript.calls.find(
      (c) => c.action === "archive" && c.jobId === downloadOpId,
    );
    expect(restoreCall?.action === "restore" && s3SecretOf(restoreCall.target)).toBe(CANARY_SECRET);
    expect(archiveCall?.action === "archive" && s3SecretOf(archiveCall.target)).toBe(CANARY_SECRET);

    const tableList = await dbClient.db.execute(sql`
      SELECT table_name
      FROM information_schema.tables
      WHERE table_schema = 'public' AND table_type = 'BASE TABLE'
    `);
    for (const entry of tableList.rows) {
      const tableName = String(entry["table_name"]);
      if (!/^[a-z0-9_]+$/i.test(tableName)) {
        continue;
      }
      const rowsResult = await dbClient.db.execute(sql.raw(`SELECT * FROM "${tableName}"`));
      expect(
        JSON.stringify(rowsResult.rows),
        `table ${tableName} leaked sentinel secret`,
      ).not.toContain(CANARY_SECRET);
    }

    const renderedLogs = logs.map((args) => args.map(String).join(" ")).join("\n");
    expect(renderedLogs).not.toContain(CANARY_SECRET);
    expect(BACKUP_FAILURE_CLASSES).toContain("undo_incomplete");
  });

  it("R93: holds SITE_STEP_LEASE_MS during wordpress.set-url so recovery does not re-run it or free the site lock", async () => {
    applier.leaseMs = 80;
    applier.pollMs = 10;

    const { backupId } = await seedSucceededBackup({
      siteUrl: "http://old.hotelroma-restore.it",
    });
    await dbClient.db
      .update(sites)
      .set({ siteUrl: "https://hotelroma-restore.it" })
      .where(eq(sites.id, siteA1Id));

    const { operationId } = await enqueueRestore(backupId);

    let setUrlCalls = 0;
    let releaseFirstSetUrl!: () => void;
    const firstSetUrlEntered = new Promise<void>((resolve) => {
      const firstSetUrlGate = new Promise<void>((release) => {
        releaseFirstSetUrl = release;
      });
      sim.onJob = async (req) => {
        if (req.kind !== "wordpress.set-url") {
          return;
        }
        setUrlCalls += 1;
        if (setUrlCalls === 1) {
          resolve();
          await firstSetUrlGate;
        } else {
          // Mimic executor rejecting duplicate active jobId while first job still runs.
          throw Object.assign(new Error("Site job already running"), { code: "RESOURCE_LOCKED" });
        }
      };
    });

    const runPromise = app.outboxWorker.processPendingOnce();
    try {
      await firstSetUrlEntered;

      // Wait longer than the short applier lease while wordpress.set-url is still running.
      await new Promise((resolve) => setTimeout(resolve, 140));

      const midRecovery = await app.outboxWorker.recoverUnknownOperations();
      expect(midRecovery.markedUnknown).toBe(0);
      expect(sim.jobs.filter((j) => j.kind === "wordpress.set-url")).toHaveLength(1);

      // Site lock must stay held while wordpress.set-url runs.
      await expect(
        dbClient.db.transaction((tx) =>
          enqueueOperationTransactional(tx as unknown as HostingPanelDatabase, {
            organizationId: orgAId,
            kind: "site.domains",
            resourceType: "site",
            resourceId: siteA1Id,
            lockKey: `site:${siteA1Id}`,
          }),
        ),
      ).rejects.toMatchObject({ code: "RESOURCE_LOCKED" });
    } finally {
      releaseFirstSetUrl();
      await runPromise.catch(() => undefined);
    }

    const outboxRes = await runPromise;
    expect(outboxRes).toEqual({ claimed: 1, succeeded: 1, failed: 0 });
    expect(sim.jobs.filter((j) => j.kind === "wordpress.set-url")).toHaveLength(1);

    const [bakRow] = await dbClient.db
      .select()
      .from(siteBackups)
      .where(eq(siteBackups.id, backupId));
    expect(bakRow?.restoreStatus).toBe("succeeded");
    expect(bakRow?.restoreProblem).toBeNull();

    const [opRow] = await dbClient.db
      .select()
      .from(operations)
      .where(eq(operations.id, operationId));
    expect(opRow?.status).toBe("succeeded");
  });

  it("R95: marks a restore operation unknown on a lease-renewal DB error during polling and settles it via recovery", async () => {
    applier.pollMs = 15;

    const { backupId } = await seedSucceededBackup();
    const { operationId } = await enqueueRestore(backupId);

    sim.backupState.holdJobs(true);
    let renewCount = 0;
    onRenewOperationLease = async () => {
      renewCount += 1;
      // Call 1 is applyRestore's initial renewal; call 2 is inside pollJobStatus; call 3 is after pollMs.
      if (renewCount === 3) {
        onRenewOperationLease = null;
        throw new Error("simulated transient database failure");
      }
    };

    const applyRes = await app.outboxWorker.processPendingOnce();
    expect(applyRes).toEqual({ claimed: 1, succeeded: 0, failed: 1 });

    const [unknownOp] = await dbClient.db
      .select()
      .from(operations)
      .where(eq(operations.id, operationId));
    expect(unknownOp?.status).toBe("unknown");
    expect(unknownOp?.errorCode).toBe("OPERATION_AMBIGUOUS");

    const [runningBak] = await dbClient.db
      .select()
      .from(siteBackups)
      .where(eq(siteBackups.id, backupId));
    expect(runningBak?.restoreStatus).toBe("running");

    sim.backupState.finishHeld();
    const recRes = await app.outboxWorker.recoverUnknownOperations();
    expect(recRes).toEqual({ markedUnknown: 0, convergedSucceeded: 1, convergedFailed: 0 });

    const [settledOp] = await dbClient.db
      .select()
      .from(operations)
      .where(eq(operations.id, operationId));
    const [settledBak] = await dbClient.db
      .select()
      .from(siteBackups)
      .where(eq(siteBackups.id, backupId));
    expect(settledOp?.status).toBe("succeeded");
    expect(settledBak?.restoreStatus).toBe("succeeded");
    expect(settledBak?.restoreProblem).toBeNull();
    expect(executorScript.calls.filter((c) => c.action === "restore")).toHaveLength(1);
  });

  it("R104: marks a restore unknown on a DB error in the address step after the executor restored, and finishes it via recovery", async () => {
    const { backupId } = await seedSucceededBackup({
      siteUrl: "http://old.hotelroma-restore.it",
    });
    await dbClient.db
      .update(sites)
      .set({ siteUrl: "https://hotelroma-restore.it" })
      .where(eq(sites.id, siteA1Id));
    const { operationId } = await enqueueRestore(backupId);

    // Only the address step renews with SITE_STEP_LEASE_MS; fail it once.
    onRenewOperationLease = async (_db, _id, leaseMs) => {
      if (leaseMs === SITE_STEP_LEASE_MS) {
        onRenewOperationLease = null;
        throw new Error("simulated transient database failure");
      }
    };

    const applyRes = await app.outboxWorker.processPendingOnce();
    expect(applyRes).toEqual({ claimed: 1, succeeded: 0, failed: 1 });

    const [unknownOp] = await dbClient.db
      .select()
      .from(operations)
      .where(eq(operations.id, operationId));
    expect(unknownOp?.status).toBe("unknown");
    expect(unknownOp?.errorCode).toBe("OPERATION_AMBIGUOUS");
    const [runningBak] = await dbClient.db
      .select()
      .from(siteBackups)
      .where(eq(siteBackups.id, backupId));
    expect(runningBak?.restoreStatus).toBe("running");
    expect(sim.jobs.filter((j) => j.kind === "wordpress.set-url")).toHaveLength(0);

    // The same error during recovery leaves the operation unknown for the next tick.
    onRenewOperationLease = async (_db, _id, leaseMs) => {
      if (leaseMs === SITE_STEP_LEASE_MS) {
        onRenewOperationLease = null;
        throw new Error("simulated transient database failure");
      }
    };
    await expect(app.outboxWorker.recoverUnknownOperations()).resolves.toEqual({
      markedUnknown: 0,
      convergedSucceeded: 0,
      convergedFailed: 0,
      recoveryErrors: [{ kind: "site.backups.restore", operationId, errorCode: "INTERNAL_ERROR" }],
    });
    const [stillUnknownOp] = await dbClient.db
      .select()
      .from(operations)
      .where(eq(operations.id, operationId));
    const [stillRunningBak] = await dbClient.db
      .select()
      .from(siteBackups)
      .where(eq(siteBackups.id, backupId));
    expect(stillUnknownOp?.status).toBe("unknown");
    expect(stillRunningBak?.restoreStatus).toBe("running");

    const recRes = await app.outboxWorker.recoverUnknownOperations();
    expect(recRes).toEqual({ markedUnknown: 0, convergedSucceeded: 1, convergedFailed: 0 });

    const [settledOp] = await dbClient.db
      .select()
      .from(operations)
      .where(eq(operations.id, operationId));
    const [settledBak] = await dbClient.db
      .select()
      .from(siteBackups)
      .where(eq(siteBackups.id, backupId));
    expect(settledOp?.status).toBe("succeeded");
    expect(settledBak?.restoreStatus).toBe("succeeded");
    expect(settledBak?.restoreProblem).toBeNull();
    expect(executorScript.calls.filter((c) => c.action === "restore")).toHaveLength(1);
    expect(sim.jobs.filter((j) => j.kind === "wordpress.set-url")).toHaveLength(1);
  });

  it("R105: marks a prune unknown on a lease-renewal DB error while the forget job is polled, and settles it via recovery without forgetting again", async () => {
    applier.pollMs = 15;
    for (let i = 0; i < SETTINGS.retentionDays; i++)
      await seedSucceededBackup({ startedAt: new Date(Date.now() - 86_400_000 - i * 60_000), kind: "nightly" });
    await seedSucceededBackup({
      startedAt: new Date(Date.now() - 20 * 86_400_000),
      kind: "nightly",
    });

    const { operation } = await dbClient.db.transaction((tx) =>
      enqueueOperationTransactional(tx as unknown as HostingPanelDatabase, {
        organizationId: orgAId,
        kind: "site.backups.prune",
        resourceType: "site",
        resourceId: siteA1Id,
        lockKey: `site:${siteA1Id}`,
        leaseDurationMs: BACKUP_LEASE_MS,
        steps: SITE_BACKUP_PRUNE_STEPS,
        outboxPayload: { siteId: siteA1Id },
      }),
    );

    await repairLegacyBackupCopies(dbClient.db);
    executorScript.reset();
    executorScript.setHandlers({
      onForget: (req) => ({ jobId: req.jobId, state: "running", failure: null, snapshot: null }),
    });
    onRenewOperationLease = async () => {
      if (executorScript.calls.some((c) => c.action === "forget")) {
        onRenewOperationLease = null;
        throw new Error("simulated transient database failure");
      }
    };

    const applyRes = await app.outboxWorker.processPendingOnce();
    expect(applyRes).toEqual({ claimed: 1, succeeded: 0, failed: 1 });
    const [unknownOp] = await dbClient.db
      .select()
      .from(operations)
      .where(eq(operations.id, operation.id));
    expect(unknownOp?.status).toBe("unknown");
    expect(unknownOp?.errorCode).toBe("OPERATION_AMBIGUOUS");

    const recRes = await app.outboxWorker.recoverUnknownOperations();
    expect(recRes).toEqual({ markedUnknown: 0, convergedSucceeded: 1, convergedFailed: 0 });
    const [settledOp] = await dbClient.db
      .select()
      .from(operations)
      .where(eq(operations.id, operation.id));
    expect(settledOp?.status).toBe("succeeded");
    expect(executorScript.calls.filter((c) => c.action === "forget")).toHaveLength(1);
  });
});
