import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateKeyPairSync, randomUUID } from "node:crypto";
import { PLATFORM_OPS_ORG_ID, type BackupsIpcRequest } from "@hosting-panel/contracts";
import {
  LEGACY_BACKUP_TARGET_ID,
  auditEvents,
  ensureTenantBackupKey,
  rotateTenantBackupKey,
  backupPolicies,
  backupSettings,
  backupTargets,
  createDatabaseClient,
  createSiteTransactional,
  deleteBackupSettings,
  enqueueOperationTransactional,
  eq,
  hostAllocations,
  hosts,
  getPolicy,
  insertLocalTarget,
  insertPanelBackupCopies,
  insertSiteBackup,
  listAdminBackupStatus,
  listPanelBackupCopies,
  operationSteps,
  operations,
  organizations,
  outboxEvents,
  platformInstallations,
  repairLegacyBackupCopies,
  setPolicyTargets,
  settleSiteBackup,
  siteBackups,
  sites,
  sql,
  updatePolicySettings,
  upsertBackupSettings,
  type DatabaseClient,
} from "@hosting-panel/database";
import { InMemoryDockerSimulatorAdapter } from "@hosting-panel/docker-executor";
import { InMemoryHostSimulatorAdapter } from "@hosting-panel/host-agent";
import { Logger } from "@nestjs/common";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { AppModule } from "../src/app.module.js";
import { BackupPoliciesService } from "../src/backups/backup-policies.service.js";
import { BackupSchedulerService, panelKeyCoverage, ensurePlatformOpsOrg } from "../src/backups/backup-scheduler.service.js";
import { BackupSettingsService } from "../src/backups/backup-settings.service.js";
import { PANEL_BACKUP_STEPS } from "../src/backups/panel-backup-applier.js";
import { PanelDumpError, type PanelDumpCommand } from "../src/backups/panel-dump.js";
import { SITE_BACKUP_PRUNE_STEPS } from "../src/backups/site-backups.service.js";
import {
  BACKUP_BUSY_RETRY_MS,
  BACKUP_BUSY_WAIT_MS,
  BACKUP_POLL_DEADLINE_MS,
  SiteBackupsApplier,
} from "../src/backups/site-backups-applier.js";
import { AdminHealthService } from "../src/health/admin-health.service.js";
import { setupInstallation } from "../src/cli/accounts.js";
import { createControlPlaneApp, type ControlPlaneAppHandle } from "../src/index.js";
import { unlockOperationBreakGlass } from "../src/runtime/operation-unlock-settle.js";
import {
  RECOVERY_READ_GIVE_UP_MS,
  RECOVERY_UNCONFIRMED_AUDIT_ACTION,
  RECOVERY_UNCONFIRMED_TEXT,
  RecoveryReadBound,
} from "../src/runtime/recovery-read-bound.js";
import { UNREADABLE_BODY, startUnreadableExecutor, type UnreadableExecutor } from "./fixtures/unreadable-answer.js";

const KEY = Buffer.alloc(32, 9);
const KEY_HEX = KEY.toString("hex");
const DB_PW = "canary-PanelDb-Pw-DO-NOT-LEAK-41";
const S3_SECRET = "canary-panel-s3-secret-DO-NOT-LEAK-88";
const NIGHT = new Date("2026-11-15T03:00:00.000Z");
const SETTINGS = {
  endpoint: "https://s3.example.com",
  region: "eu-south-1",
  bucket: "panel-backups",
  prefix: "panel",
  accessKeyId: "AKIAPANEL1",
  secretAccessKey: S3_SECRET,
  scheduleHourUtc: 2,
  retentionDays: 21,
  updatedByUserId: null,
};

describe("nightly panel copy (panel.backups.create)", () => {
  let dbClient: DatabaseClient;
  let sim: InMemoryDockerSimulatorAdapter;
  let app: ControlPlaneAppHandle;
  let applier: SiteBackupsApplier;
  let scheduler: BackupSchedulerService;
  let dumpDir: string;
  let jwtSigningKeyPem: string;
  let calls: BackupsIpcRequest[];
  let fileSeenAtStart: boolean[];
  let dumps: PanelDumpCommand[];
  let logs: string[];
  let seenAudits = new Set<string>();
  const extraApps: ControlPlaneAppHandle[] = [];

  const panelConfig = () => ({
    dir: dumpDir,
    databaseUrl: `postgresql://hosting_panel:${DB_PW}@127.0.0.1:5432/hosting_panel`,
  });

  // Until app.module.ts registers BackupPoliciesService (not part of this task) the site-backups controller cannot be built.
  const registerPolicies = () => {
    if (vi.isMockFunction(AppModule.register)) return;
    const register = AppModule.register.bind(AppModule);
    vi.spyOn(AppModule, "register").mockImplementation((options) => {
      const mod = register(options);
      const providers = mod.providers ?? [];
      return { ...mod, providers: providers.includes(BackupPoliciesService) ? providers : [...providers, BackupPoliciesService] };
    });
  };

  const makeApp = (panelDump: { dir: string; databaseUrl: string } | null = panelConfig()) => {
    registerPolicies();
    return createControlPlaneApp({
      listen: false,
      databaseClient: dbClient,
      secretsMasterKey: KEY,
      jwtSigningKeyPem,
      runtimeBackend: "linux-systemd",
      dockerExecutor: sim,
      hostAgent: new InMemoryHostSimulatorAdapter(),
      autoProcessOutbox: false,
      outboxPollIntervalMs: null,
      driftReconcileIntervalMs: null,
      domainReconcileIntervalMs: null,
      mailRelayRetryIntervalMs: null,
      sftpRetryIntervalMs: null,
      backupScheduleIntervalMs: null,
      recoverUnknownOnStart: false,
      panelDump,
    });
  };

  const fakeDump = async (cmd: PanelDumpCommand) => {
    dumps.push(cmd);
    await writeFile(cmd.args[cmd.args.length - 1]!, "PGDMP fake");
  };

  const panelOps = () =>
    dbClient.db.select().from(operations).where(eq(operations.kind, "panel.backups.create"));
  /** Outcome audits only (succeeded|failed); the enqueue audit `panel.backups.create` (SPEC 15.1) is read by `panelCreateAudits`. */
  const panelAudits = async () =>
    (await dbClient.db.select().from(auditEvents)).filter(
      (a) => !seenAudits.has(a.id) && a.action.startsWith("panel.backups.") && a.action !== "panel.backups.create",
    );
  const panelCreateAudits = async () =>
    (await dbClient.db.select().from(auditEvents)).filter(
      (a) => !seenAudits.has(a.id) && a.action === "panel.backups.create",
    );
  const settingsRow = async () => (await dbClient.db.select().from(backupSettings))[0]!;
  const dumpFiles = () => readdir(dumpDir);
  /** The nightly cursor lives on the default_site policy row (the backup_settings columns are only a mirror). */
  const cursorRow = async () =>
    (await dbClient.db.select().from(backupPolicies).where(eq(backupPolicies.scope, "default_site")))[0]!;
  const panelCopies = async (opId: string) => listPanelBackupCopies(dbClient.db, opId);
  async function setPanelTargets(ids: string[]): Promise<void> {
    await setPolicyTargets(dbClient.db, (await getPolicy(dbClient.db, "panel")).id, ids);
  }

  async function queuePanel(night: Date = NIGHT): Promise<string> {
    await scheduler.tick(night);
    const [op] = await panelOps();
    expect(op).toBeDefined();
    return op!.id;
  }

  /** Concatenates every row a secret must never reach. */
  async function everyRow(): Promise<string> {
    const [ops, steps, outbox, audits, settings] = await Promise.all([
      dbClient.db.select().from(operations),
      dbClient.db.select().from(operationSteps),
      dbClient.db.select().from(outboxEvents),
      dbClient.db.select().from(auditEvents),
      dbClient.db.select().from(backupSettings),
    ]);
    return JSON.stringify({ ops, steps, outbox, audits, settings });
  }

  async function expectNoSecrets(): Promise<void> {
    const dto = await app.nestApp.get(BackupSettingsService).get();
    const sites = await listAdminBackupStatus(dbClient.db);
    const haystack = (await everyRow()) + JSON.stringify({ dto, sites }) + logs.join("\n");
    expect(haystack).not.toContain(KEY_HEX);
    expect(haystack).not.toContain(DB_PW);
    // The master key travels only in panelStart.
    for (const call of calls) {
      if (call.action !== "panelStart") {
        expect(JSON.stringify(call)).not.toContain(KEY_HEX);
      }
    }
  }

  beforeAll(async () => {
    dbClient = createDatabaseClient({ mode: "pglite" });
    await dbClient.migrate();
    await setupInstallation(dbClient.db, {
      installationName: "Panel Copy Test",
      hostHostname: "panel.test",
      hostIpv4: "10.0.0.1",
    });
    sim = new InMemoryDockerSimulatorAdapter();
    const original = sim.backups.bind(sim);
    sim.backups = (async (req: BackupsIpcRequest) => {
      calls.push(req);
      if (req.action === "panelStart") {
        fileSeenAtStart.push(existsSync(join(dumpDir, `${req.jobId}.dump`)));
      }
      return original(req);
    }) as typeof sim.backups;
    jwtSigningKeyPem = generateKeyPairSync("rsa", { modulusLength: 2048 })
      .privateKey.export({ type: "pkcs8", format: "pem" })
      .toString();
    dumpDir = await mkdtemp(join(tmpdir(), "hp-panel-dump-it-"));
    app = await makeApp();
    applier = app.nestApp.get(SiteBackupsApplier);
    scheduler = app.nestApp.get(BackupSchedulerService);
  });

  afterAll(async () => {
    await app.close();
    await dbClient.close();
    await rm(dumpDir, { recursive: true, force: true });
  });

  beforeEach(async () => {
    calls = [];
    fileSeenAtStart = [];
    dumps = [];
    logs = [];
    for (const stream of [process.stdout, process.stderr]) {
      const write = stream.write.bind(stream);
      vi.spyOn(stream, "write").mockImplementation(((chunk: unknown, ...rest: unknown[]) => {
        logs.push(String(chunk));
        return (write as (...a: unknown[]) => boolean)(chunk, ...rest);
      }) as typeof stream.write);
    }
    for (const level of ["log", "warn", "error", "info", "debug"] as const) {
      vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
        logs.push(args.map(String).join(" "));
      });
    }
    for (const level of ["log", "warn", "error", "debug", "verbose"] as const) {
      vi.spyOn(Logger.prototype, level).mockImplementation((...args: unknown[]) => {
        logs.push(args.map(String).join(" "));
      });
    }
    sim.backupState.holdJobs(false);
    applier.pollMs = 0;
    applier.pollGiveUpMs = 0;
    applier.pollDeadlineMs = BACKUP_POLL_DEADLINE_MS;
    applier.panel.dump = fakeDump;
    applier.busyRetryMs = BACKUP_BUSY_RETRY_MS;
    applier.busyWaitMs = BACKUP_BUSY_WAIT_MS;
    await dbClient.db.delete(siteBackups);
    await dbClient.db.delete(outboxEvents);
    await dbClient.db.delete(operationSteps);
    await dbClient.db.delete(operations);
    seenAudits = new Set((await dbClient.db.select({ id: auditEvents.id }).from(auditEvents)).map((a) => a.id));
    // Both policies on the legacy S3 target (the settings row below), no local target, a clean cursor.
    for (const scope of ["default_site", "panel"] as const) {
      await setPolicyTargets(dbClient.db, (await getPolicy(dbClient.db, scope)).id, []);
    }
    // An archived legacy target is never revived: drop every target; the backup_settings trigger recreates the legacy one below.
    await dbClient.db.delete(backupTargets);
    await dbClient.db
      .update(backupPolicies)
      .set({ lastNightlyRunOn: null, nightlyRunStartedAt: null })
      .where(eq(backupPolicies.scope, "default_site"));
    await deleteBackupSettings(dbClient.db);
    await upsertBackupSettings(dbClient.db, KEY, SETTINGS);
    await repairLegacyBackupCopies(dbClient.db);
    for (const scope of ["default_site", "panel"] as const) {
      await setPolicyTargets(dbClient.db, (await getPolicy(dbClient.db, scope)).id, [LEGACY_BACKUP_TARGET_ID]);
    }
    await updatePolicySettings(dbClient.db, "panel", { retentionDays: 21 }, null);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    for (const extra of extraApps.splice(0)) {
      await extra.close();
    }
    for (const name of await dumpFiles()) {
      await rm(join(dumpDir, name), { force: true });
    }
  });

  it("covers a new key outside the nightly window and retries a rotation during the dump", async () => {
    const db = dbClient.db;
    await ensurePlatformOpsOrg(db);
    const input = { organizationId: PLATFORM_OPS_ORG_ID, masterKey: KEY };
    const early = new Date("2026-11-15T00:10:00Z");
    try {
      await ensureTenantBackupKey(db, input);
      expect((await panelKeyCoverage(db)).covered).toBe(false);
      await queuePanel(early);
      await rotateTenantBackupKey(db, input);
      await app.outboxWorker.processPendingOnce();
      expect((await panelKeyCoverage(db)).covered).toBe(false);
      await scheduler.tick(early);
      await app.outboxWorker.processPendingOnce();
      expect((await panelKeyCoverage(db)).covered).toBe(true);
      await scheduler.tick(early);
      expect(await panelOps()).toHaveLength(2);
    } finally {
      await db.update(backupPolicies).set({ keyRevision: 0 }).where(eq(backupPolicies.scope, "panel"));
    }
  });

  it("Panel copy: queued once per night after the last site, under the platform organisation and its own lock", async () => {
    const [host] = await dbClient.db.select().from(hosts).limit(1);
    const [inst] = await dbClient.db.select().from(platformInstallations).limit(1);
    const orgId = `org_${randomUUID()}`;
    const allocId = `alloc_${randomUUID()}`;
    await dbClient.db.insert(organizations).values({
      id: orgId,
      platformInstallationId: inst!.id,
      name: "Customer",
      slug: `customer-${randomUUID().slice(0, 8)}`,
    });
    await dbClient.db.insert(hostAllocations).values({ id: allocId, hostId: host!.id, organizationId: orgId, status: "active" });
    const { site } = await createSiteTransactional(dbClient.db, {
      organizationId: orgId,
      hostAllocationId: allocId,
      name: "Night Site",
      slug: "night-site",
      phpVersion: "8.4",
      siteType: "wordpress",
    });
    await dbClient.db.update(sites).set({ status: "ready" }).where(eq(sites.id, site.id));
    try {
      // First tick queues the site; the panel copy waits for it.
      await scheduler.tick(NIGHT);
      expect(await panelOps()).toHaveLength(0);
      await scheduler.tick(NIGHT);
      expect(await panelOps()).toHaveLength(0);

      await dbClient.db
        .update(operations)
        .set({ status: "succeeded" })
        .where(eq(operations.kind, "site.backups.create"));
      await scheduler.tick(NIGHT);
      const ops = await panelOps();
      expect(ops).toHaveLength(1);
      expect(ops[0]).toMatchObject({
        organizationId: PLATFORM_OPS_ORG_ID,
        resourceType: "host",
        resourceId: "panel",
        lockKey: "panel:db",
        idempotencyKey: "panel-backup:2026-11-15",
        status: "queued",
      });
      const steps = await dbClient.db
        .select({ key: operationSteps.key })
        .from(operationSteps)
        .where(eq(operationSteps.operationId, ops[0]!.id));
      expect(steps.map((s) => s.key)).toEqual(PANEL_BACKUP_STEPS.map((s) => s.key));
      expect((await cursorRow()).nightlyRunStartedAt).toBeNull();

      // A second tick and a rebuilt app queue nothing new.
      await scheduler.tick(new Date(NIGHT.getTime() + 60_000));
      const rebuilt = await makeApp();
      extraApps.push(rebuilt);
      await rebuilt.nestApp.get(BackupSchedulerService).tick(new Date(NIGHT.getTime() + 120_000));
      expect(await panelOps()).toHaveLength(1);
    } finally {
      await dbClient.db.delete(sites).where(eq(sites.id, site.id));
    }
  });

  it("Panel copy: a key another request already took fails only the panel copy, the run is finished and the next night queues its own (#354)", async () => {
    // A request that took tonight's key first (before the key was reserved): same organisation, another target.
    await ensurePlatformOpsOrg(dbClient.db);
    const taken = await enqueueOperationTransactional(dbClient.db, {
      organizationId: PLATFORM_OPS_ORG_ID,
      kind: "site.backups.prune",
      resourceType: "site",
      resourceId: "site_taken_first",
      idempotencyKey: "panel-backup:2026-11-15",
      lockKey: "site:site_taken_first",
      leaseDurationMs: 60_000,
      steps: SITE_BACKUP_PRUNE_STEPS,
      outboxPayload: {},
    });
    await dbClient.db.update(operations).set({ status: "succeeded" }).where(eq(operations.id, taken.operation.id));

    await expect(scheduler.tick(NIGHT)).resolves.toBeUndefined();
    expect(await panelOps()).toHaveLength(0);
    // The sites' run is finished and its audit row kept: the tick did not roll back, and nothing waits for the next one.
    expect(await cursorRow()).toMatchObject({ nightlyRunStartedAt: null, lastNightlyRunOn: "2026-11-15" });
    const nightly = (await dbClient.db.select().from(auditEvents)).filter((a) => !seenAudits.has(a.id) && a.action === "backups.nightly_run");
    expect(nightly).toHaveLength(1);
    expect(await panelCreateAudits()).toHaveLength(0);
    // One warn line with the code only: the key, which the error's own message carries, is never written.
    const lines = logs.filter((line) => line.includes("panel_backup_not_queued"));
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0]!)).toEqual({ event: "panel_backup_not_queued", code: "IDEMPOTENCY_CONFLICT" });
    expect(logs.join("\n")).not.toContain("panel-backup:");
    // The next night is not held back: it has its own key.
    const next = new Date(NIGHT.getTime() + 86_400_000);
    await scheduler.tick(next);
    const ops = await panelOps();
    expect(ops).toHaveLength(1);
    expect(ops[0]).toMatchObject({ idempotencyKey: "panel-backup:2026-11-16", status: "queued" });
  });

  it("Panel copy: nothing is queued when not configured, not available, or without panelDump", async () => {
    await deleteBackupSettings(dbClient.db);
    await scheduler.tick(NIGHT);
    expect(await panelOps()).toHaveLength(0);

    await upsertBackupSettings(dbClient.db, KEY, SETTINGS);
    const noDump = await makeApp(null);
    extraApps.push(noDump);
    await noDump.nestApp.get(BackupSchedulerService).tick(NIGHT);
    expect(await panelOps()).toHaveLength(0);
    expect((await cursorRow()).lastNightlyRunOn).toBe("2026-11-15");

    await dbClient.db
      .update(backupPolicies)
      .set({ lastNightlyRunOn: null })
      .where(eq(backupPolicies.scope, "default_site"));
    registerPolicies();
    const disabled = await createControlPlaneApp({
      listen: false,
      databaseClient: dbClient,
      secretsMasterKey: KEY,
      jwtSigningKeyPem,
      runtimeBackend: "disabled",
      autoProcessOutbox: false,
      outboxPollIntervalMs: null,
      backupScheduleIntervalMs: null,
      recoverUnknownOnStart: false,
      panelDump: panelConfig(),
    });
    extraApps.push(disabled);
    await disabled.nestApp.get(BackupSchedulerService).tick(NIGHT);
    expect(await panelOps()).toHaveLength(0);
  });

  it("Outcome + Dump file + Secrets: success writes the line, one audit, ends the operation and removes the file", async () => {
    const opId = await queuePanel();
    await app.outboxWorker.processPendingOnce();

    const [op] = await panelOps();
    expect(op!.status).toBe("succeeded");
    const row = await settingsRow();
    expect(row).toMatchObject({ lastPanelBackupStatus: "succeeded", lastPanelBackupProblem: null });
    expect(row.lastPanelBackupAt).toBeInstanceOf(Date);
    // SPEC 15.1: the enqueue writes one system audit `panel.backups.create` with exactly {operationId}.
    const created = await panelCreateAudits();
    expect(created).toHaveLength(1);
    expect(created[0]).toMatchObject({
      action: "panel.backups.create",
      actorType: "system",
      organizationId: null,
      targetType: "backups",
    });
    expect(Object.keys(created[0]!.details as object).sort()).toEqual(["operationId"]);
    expect(created[0]!.details).toEqual({ operationId: opId });
    const audits = await panelAudits();
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      action: "panel.backups.succeeded",
      actorType: "system",
      organizationId: null,
      targetType: "backups",
      details: { operationId: opId, problem: null },
    });
    const steps = await dbClient.db.select().from(operationSteps).where(eq(operationSteps.operationId, opId));
    expect(steps.map((s) => [s.key, s.status])).toEqual([
      ["dump", "succeeded"],
      ["upload", "succeeded"],
    ]);

    // The dump: product's fixed arguments, password only in the child's environment.
    expect(dumps).toHaveLength(1);
    expect(dumps[0]!.args).toEqual([
      "--format=custom",
      "--compress=none",
      "--no-password",
      "--file",
      join(dumpDir, `${opId}.dump`),
    ]);
    expect(dumps[0]!.env.PGPASSWORD).toBe(DB_PW);
    expect(JSON.stringify(dumps[0]!.args)).not.toContain(DB_PW);

    const starts = calls.filter((c) => c.action === "panelStart");
    expect(starts).toEqual([
      expect.objectContaining({ jobId: opId, masterKey: KEY_HEX, retentionDays: 21 }),
    ]);
    expect(fileSeenAtStart).toEqual([true]);
    expect(await dumpFiles()).toEqual([]);

    const dto = await app.nestApp.get(BackupSettingsService).get();
    // D4: the admin DTO's lastPanelBackup comes from panel_backup_copies (the copy's finishedAt), not the backup_settings mirror line.
    const [copy] = await panelCopies(opId);
    expect(dto.lastPanelBackup).toEqual({ at: copy!.finishedAt!.toISOString(), status: "succeeded", problem: null });
    await expectNoSecrets();
  });

  it("Copies: the panel copy is recorded per target (job id = operation id, legacy S3 target) and settled with the snapshot", async () => {
    const opId = await queuePanel();
    await app.outboxWorker.processPendingOnce();

    const copies = await panelCopies(opId);
    expect(copies).toHaveLength(1);
    expect(copies[0]).toMatchObject({
      operationId: opId,
      targetId: LEGACY_BACKUP_TARGET_ID,
      targetKind: "s3",
      priority: 1,
      required: true,
      jobId: opId,
      status: "succeeded",
      problem: null,
    });
    expect(copies[0]!.snapshotId).toMatch(/^[0-9a-f]{64}$/);
    expect(copies[0]!.finishedAt).toBeInstanceOf(Date);
    // The mirror on the settings row keeps the line the previous release reads.
    expect(await settingsRow()).toMatchObject({ lastPanelBackupStatus: "succeeded" });
  });

  it.each([1, 2])("reports a restored panel backup with %i unconfirmed destinations at its original time", async (count) => {
    const targets = [LEGACY_BACKUP_TARGET_ID];
    if (count === 2) {
      targets.push((await insertLocalTarget(dbClient.db, { name: "Local", customerSelectable: false, actorId: null })).id);
    }
    const opId = await queuePanel();
    await dbClient.db.update(operations).set({ status: "processing", startedAt: NIGHT }).where(eq(operations.id, opId));
    await insertPanelBackupCopies(dbClient.db, opId, targets.map((targetId, i) => ({ targetId, priority: i + 1, required: true })));
    const restore = readFileSync(new URL("../../../infra/linux/hp-restore-panel.sql", import.meta.url), "utf8");
    await dbClient.db.execute(sql.raw(`DO $$ BEGIN
${restore}
END $$`));

    const outcome = async () => (await app.nestApp.get(BackupSettingsService).get()).lastPanelBackup;
    const alerted = async () => (await app.nestApp.get(AdminHealthService).alerts()).some((a) => a.kind === "panel_backup_failed");
    expect((await panelCopies(opId)).map((c) => [c.status, c.snapshotId])).toEqual(targets.map(() => ["unknown", null]));
    expect(await outcome()).toEqual({ at: NIGHT.toISOString(), status: "succeeded", problem: null });
    expect(await alerted()).toBe(false);

    applier.panel.dump = async () => { throw new Error("dump failed"); };
    await scheduler.tick(new Date(NIGHT.getTime() + 86_400_000));
    await app.outboxWorker.processPendingOnce();
    expect(await outcome()).toMatchObject({ status: "failed" });
    expect(await alerted()).toBe(true);
  });

  it("Copies: the retention of the panel policy travels with panelStart", async () => {
    await updatePolicySettings(dbClient.db, "panel", { retentionDays: 30 }, null);
    await queuePanel();
    await app.outboxWorker.processPendingOnce();
    expect(calls.filter((c) => c.action === "panelStart")).toEqual([expect.objectContaining({ retentionDays: 30 })]);
  });

  it("Copies: a local-only install copies the panel to the local target (dispatch target without S3 data)", async () => {
    await deleteBackupSettings(dbClient.db);
    const { id: localId } = await insertLocalTarget(dbClient.db, { name: "Server", customerSelectable: false, actorId: null });
    await setPanelTargets([localId]);
    await setPolicyTargets(dbClient.db, (await getPolicy(dbClient.db, "default_site")).id, [localId]);

    const opId = await queuePanel();
    await app.outboxWorker.processPendingOnce();

    const starts = calls.filter((c) => c.action === "panelStart");
    expect(starts).toEqual([
      expect.objectContaining({ jobId: opId, target: { kind: "local", targetId: localId }, retentionDays: 21 }),
    ]);
    expect(JSON.stringify(starts[0]!.target)).not.toContain("secretAccessKey");
    expect((await panelOps())[0]!.status).toBe("succeeded");
    expect((await panelCopies(opId)).map((c) => [c.targetId, c.targetKind, c.jobId, c.status])).toEqual([
      [localId, "local", opId, "succeeded"],
    ]);
    expect((await panelAudits()).map((a) => a.action)).toEqual(["panel.backups.succeeded"]);
    expect(await dumpFiles()).toEqual([]);
    await expectNoSecrets();
  });

  it("Copies: a panel policy without usable targets fails with not_configured and writes no copy or dump", async () => {
    const opId = await queuePanel();
    await setPanelTargets([]);
    await app.outboxWorker.processPendingOnce();

    const [op] = await panelOps();
    expect(op).toMatchObject({ status: "failed", errorCode: "VALIDATION_ERROR", errorMessage: "not_configured" });
    expect(await panelCopies(opId)).toEqual([]);
    expect(dumps).toEqual([]);
    expect(calls.filter((c) => c.action === "panelStart")).toEqual([]);
    expect(await settingsRow()).toMatchObject({ lastPanelBackupStatus: "failed", lastPanelBackupProblem: "other" });
    expect(await dumpFiles()).toEqual([]);
  });

  it("Copies: rows exist before the dump, and a replayed apply adds no second row", async () => {
    let seen = -1;
    applier.panel.dump = async (cmd) => {
      const [op] = await panelOps();
      seen = (await panelCopies(op!.id)).length;
      await fakeDump(cmd);
    };
    const opId = await queuePanel();
    await app.outboxWorker.processPendingOnce();
    expect(seen).toBe(1);
    expect(await panelCopies(opId)).toHaveLength(1);
  });

  it("Copies: a failed executor copy is recorded failed with its problem, the operation fails", async () => {
    sim.backupState.failNext("panel_dump_missing");
    const opId = await queuePanel();
    await app.outboxWorker.processPendingOnce();
    expect((await panelOps())[0]!.status).toBe("failed");
    expect(await panelCopies(opId)).toEqual([
      expect.objectContaining({ status: "failed", problem: "panel_dump_missing", snapshotId: null }),
    ]);
  });


  const dumpFailures: [string, () => Promise<void>, string][] = [
    ["absent tool", () => Promise.reject(new PanelDumpError("tool_missing")), "panel_dump_tool_missing"],
    ["pg_dump fails", () => Promise.reject(new PanelDumpError("exit", 1)), "panel_dump_failed"],
  ];
  for (const [name, dump, problem] of dumpFailures) {
    it(`Outcome: ${name} fails with ${problem}, never calls panelStart, removes the file`, async () => {
      applier.panel.dump = async (cmd) => {
        await writeFile(cmd.args[cmd.args.length - 1]!, "partial");
        await dump();
      };
      const opId = await queuePanel();
      await app.outboxWorker.processPendingOnce();

      const [op] = await panelOps();
      expect(op!.status).toBe("failed");
      expect(await settingsRow()).toMatchObject({ lastPanelBackupStatus: "failed", lastPanelBackupProblem: problem });
      const audits = await panelAudits();
      expect(audits.map((a) => [a.action, a.organizationId, (a.details as { problem: string }).problem])).toEqual([
        ["panel.backups.failed", null, problem],
      ]);
      const steps = await dbClient.db.select().from(operationSteps).where(eq(operationSteps.operationId, opId));
      expect(steps.map((s) => [s.key, s.status])).toEqual([
        ["dump", "failed"],
        ["upload", "skipped"],
      ]);
      expect(calls.filter((c) => c.action === "panelStart")).toEqual([]);
      expect(await dumpFiles()).toEqual([]);
      expect(logs.join("\n")).toContain('"event":"panel_dump_failed"');
      await expectNoSecrets();
    });
  }

  const leaseOf = async (opId: string) =>
    (await dbClient.db.select().from(operations).where(eq(operations.id, opId)))[0]!.leaseExpiresAt!.getTime();
  /** Real-time wait: only setInterval/clearInterval are faked in the lease tests. */
  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  /** Holds the panel dump open until `release` is called; the fake interval clock drives the lease. */
  function heldDump(outcome: "resolve" | "reject") {
    let started!: () => void;
    let release!: () => void;
    const startedP = new Promise<void>((r) => (started = r));
    const gate = new Promise<void>((r) => (release = r));
    applier.panel.dump = async (cmd) => {
      await fakeDump(cmd);
      started();
      await gate;
      if (outcome === "reject") throw new PanelDumpError("exit", 1);
    };
    return { started: startedP, release };
  }

  it("renews the operation lease every leaseMs/3 while a long panel dump runs and stops after it", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      expect(applier.leaseMs).toBe(120_000);
      const held = heldDump("resolve");
      const opId = await queuePanel();
      const run = app.outboxWorker.processPendingOnce();
      await held.started;
      expect(vi.getTimerCount()).toBe(1);

      const marker = Date.now() - 60_000;
      await dbClient.db.update(operations).set({ leaseExpiresAt: new Date(marker) }).where(eq(operations.id, opId));
      await vi.advanceTimersByTimeAsync(39_999);
      for (let i = 0; i < 10; i++) {
        await sleep(10);
        expect(await leaseOf(opId)).toBe(marker);
      }

      await vi.advanceTimersByTimeAsync(1);
      const deadline = Date.now() + 5_000;
      while ((await leaseOf(opId)) === marker && Date.now() < deadline) await sleep(10);
      expect(await leaseOf(opId)).toBeGreaterThan(Date.now() + 100_000);

      held.release();
      await run;
      expect((await panelOps())[0]!.status).toBe("succeeded");
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("stops renewing the lease when the panel dump fails", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      const held = heldDump("reject");
      await queuePanel();
      const run = app.outboxWorker.processPendingOnce();
      await held.started;
      expect(vi.getTimerCount()).toBe(1);
      held.release();
      await run;
      expect((await panelOps())[0]!.status).toBe("failed");
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("Outcome: an executor failure class is stored as the problem; the file is removed", async () => {
    sim.backupState.failNext("panel_dump_missing");
    const opId = await queuePanel();
    await app.outboxWorker.processPendingOnce();

    const [op] = await panelOps();
    expect(op!.status).toBe("failed");
    expect(await settingsRow()).toMatchObject({ lastPanelBackupStatus: "failed", lastPanelBackupProblem: "panel_dump_missing" });
    expect((await panelAudits()).map((a) => a.action)).toEqual(["panel.backups.failed"]);
    const steps = await dbClient.db.select().from(operationSteps).where(eq(operationSteps.operationId, opId));
    expect(steps.map((s) => [s.key, s.status])).toEqual([
      ["dump", "succeeded"],
      ["upload", "failed"],
    ]);
    expect(await dumpFiles()).toEqual([]);
    await expectNoSecrets();
  });

  /** The next `count` panelStart requests are refused as the executor refuses one while its two job slots are full. */
  function refuseAsBusy(count: number): () => void {
    let left = count;
    const original = sim.backups;
    sim.backups = (async (req: BackupsIpcRequest) => {
      if (req.action === "panelStart" && left > 0) {
        left -= 1;
        calls.push(req);
        throw Object.assign(new Error("Another backup job is already in progress"), { code: "RESOURCE_LOCKED" });
      }
      return original(req);
    }) as typeof sim.backups;
    return () => {
      sim.backups = original;
    };
  }

  // Each of these runs a night of its own: the night's one wait is kept for the run of its date.
  const busyNight = (days: number) => new Date(NIGHT.getTime() + days * 24 * 3_600_000);

  it("Busy: a copy refused while the executor runs two jobs already is asked again the same night, under the same operation", async () => {
    applier.busyRetryMs = 1;
    const restore = refuseAsBusy(2);
    try {
      const opId = await queuePanel(busyNight(30));
      await app.outboxWorker.processPendingOnce();

      expect((await panelOps()).map((o) => o.status)).toEqual(["succeeded"]);
      expect(calls.filter((c) => c.action === "panelStart").map((c) => c.jobId)).toEqual([opId, opId, opId]);
      expect(dumps).toHaveLength(1);
      expect(await panelCopies(opId)).toEqual([expect.objectContaining({ status: "succeeded", problem: null })]);
      expect((await panelAudits()).map((a) => a.action)).toEqual(["panel.backups.succeeded"]);
      expect(await dumpFiles()).toEqual([]);
      // One copy per date: a later tick of the same night queues nothing.
      await scheduler.tick(new Date(busyNight(30).getTime() + 3_600_000));
      expect(await panelOps()).toHaveLength(1);
    } finally {
      restore();
    }
  });

  it("Busy: a copy still refused when the wait is over fails like any other refusal", async () => {
    applier.busyRetryMs = 1;
    applier.busyWaitMs = 30;
    const restore = refuseAsBusy(Number.MAX_SAFE_INTEGER);
    try {
      const opId = await queuePanel(busyNight(31));
      await app.outboxWorker.processPendingOnce();

      expect((await panelOps()).map((o) => o.status)).toEqual(["failed"]);
      expect(calls.filter((c) => c.action === "panelStart").length).toBeGreaterThan(1);
      expect(await panelCopies(opId)).toEqual([expect.objectContaining({ status: "failed", problem: "other" })]);
      expect(await dumpFiles()).toEqual([]);
    } finally {
      restore();
    }
  });

  it("Busy: with two destinations the copy has one wait, not one per destination", async () => {
    const { id: localId } = await insertLocalTarget(dbClient.db, { name: "Server", customerSelectable: false, actorId: null });
    await setPanelTargets([LEGACY_BACKUP_TARGET_ID, localId]);
    applier.busyRetryMs = 1;
    applier.busyWaitMs = 30;
    const restore = refuseAsBusy(Number.MAX_SAFE_INTEGER);
    try {
      const opId = await queuePanel(busyNight(32));
      await app.outboxWorker.processPendingOnce();

      const starts = calls.flatMap((c) => (c.action === "panelStart" ? [c.jobId] : []));
      // The first destination waited until the end of the wait; the second one, refused after it, fails at once.
      expect(starts.filter((id) => id === opId).length).toBeGreaterThan(1);
      expect(starts.filter((id) => id === `${opId}-t2`)).toHaveLength(1);
      expect((await panelCopies(opId)).map((c) => [c.status, c.problem])).toEqual([
        ["failed", "other"],
        ["failed", "other"],
      ]);
      expect((await panelOps()).map((o) => o.status)).toEqual(["failed"]);
    } finally {
      restore();
    }
  });

  /** Runs the copy until the poll gives up, leaving the operation unknown and the job held. */
  async function runUntilAmbiguous(): Promise<string> {
    sim.backupState.holdJobs();
    const opId = await queuePanel();
    const original = sim.backups;
    sim.backups = (async (req: BackupsIpcRequest) => {
      if (req.action === "status") throw new Error("executor unreachable");
      return original(req);
    }) as typeof sim.backups;
    try {
      await app.outboxWorker.processPendingOnce();
    } finally {
      sim.backups = original;
    }
    const [op] = await panelOps();
    expect(op!.status).toBe("unknown");
    // The job may still read the file.
    expect(await dumpFiles()).toEqual([`${opId}.dump`]);
    return opId;
  }

  it("Recovery: a running job stays pending, then settles succeeded without a second panelStart", async () => {
    const opId = await runUntilAmbiguous();
    await app.outboxWorker.recoverUnknownOperations();
    expect((await panelOps())[0]!.status).toBe("unknown");
    expect(await dumpFiles()).toEqual([`${opId}.dump`]);

    sim.backupState.finishHeld();
    await app.outboxWorker.recoverUnknownOperations();
    expect((await panelOps())[0]!.status).toBe("succeeded");
    expect(sim.backupState.panelJobIds().filter((id) => id === opId)).toHaveLength(1);
    expect(calls.filter((c) => c.action === "panelStart")).toHaveLength(1);
    expect((await settingsRow()).lastPanelBackupStatus).toBe("succeeded");
    expect((await panelAudits()).map((a) => a.action)).toEqual(["panel.backups.succeeded"]);
    expect(await dumpFiles()).toEqual([]);
    await expectNoSecrets();
  });

  it("Recovery: a job the executor no longer knows fails with interrupted", async () => {
    await runUntilAmbiguous();
    sim.backupState.simulateRestart();
    await app.outboxWorker.recoverUnknownOperations();
    const [op] = await panelOps();
    expect(op!.status).toBe("failed");
    expect(await settingsRow()).toMatchObject({ lastPanelBackupStatus: "failed", lastPanelBackupProblem: "interrupted" });
    expect((await panelAudits()).map((a) => a.action)).toEqual(["panel.backups.failed"]);
    expect(calls.filter((c) => c.action === "panelStart")).toHaveLength(1);
    expect(await dumpFiles()).toEqual([]);
    await expectNoSecrets();
  });

  it("Recovery (#427): a row that cannot be written leaves the copy unknown with nothing recorded, and the next pass ends it with one", async () => {
    const opId = await runUntilAmbiguous();
    sim.backupState.simulateRestart();
    const refuse = async (action: string | null) => {
      await dbClient.db.execute(sql.raw("DROP TRIGGER IF EXISTS hp_test_refuse_audit ON audit_events"));
      if (action === null) return;
      await dbClient.db.execute(
        sql.raw(`CREATE OR REPLACE FUNCTION hp_test_refuse_audit() RETURNS trigger AS $$
          BEGIN IF NEW.action = '${action}' THEN RAISE EXCEPTION 'audit refused'; END IF; RETURN NEW; END $$ LANGUAGE plpgsql`),
      );
      await dbClient.db.execute(
        sql.raw("CREATE TRIGGER hp_test_refuse_audit BEFORE INSERT ON audit_events FOR EACH ROW EXECUTE FUNCTION hp_test_refuse_audit()"),
      );
    };
    const recoveredRows = async () =>
      (await dbClient.db.select().from(auditEvents)).filter((a) => a.targetId === opId && a.action.startsWith("operation.recovered."));

    await refuse("operation.recovered.failed");
    try {
      const failed = await app.outboxWorker.recoverUnknownOperations();
      expect(failed.recoveryErrors?.map((e) => e.operationId)).toEqual([opId]);
    } finally {
      await refuse(null);
    }
    // The settle of the run, its own outcome row and the night's line went down with the row that failed.
    expect((await panelOps())[0]!.status).toBe("unknown");
    expect(await panelAudits()).toEqual([]);
    expect((await settingsRow()).lastPanelBackupStatus).toBeNull();
    expect(await recoveredRows()).toEqual([]);

    await app.outboxWorker.recoverUnknownOperations();
    expect((await panelOps())[0]!.status).toBe("failed");
    expect(await settingsRow()).toMatchObject({ lastPanelBackupStatus: "failed", lastPanelBackupProblem: "interrupted" });
    expect((await panelAudits()).map((a) => a.action)).toEqual(["panel.backups.failed"]);
    expect((await recoveredRows()).map((a) => a.action)).toEqual(["operation.recovered.failed"]);
    const events = await dbClient.db.select().from(outboxEvents);
    expect(events.filter((e) => (e.payload as { operationId?: string } | null)?.operationId === opId).map((e) => e.status)).toEqual(["failed"]);
  });

  it("Deadline (R120): a copy the executor keeps running ends the poll as ambiguous and records nothing", async () => {
    sim.backupState.holdJobs();
    applier.pollDeadlineMs = 1;
    const opId = await queuePanel();
    await app.outboxWorker.processPendingOnce();
    expect((await panelOps())[0]!.status).toBe("unknown");
    expect(await panelAudits()).toEqual([]);
    expect((await settingsRow()).lastPanelBackupStatus).toBeNull();
    expect(await dumpFiles()).toEqual([`${opId}.dump`]);
    sim.backupState.holdJobs(false);
    sim.backupState.finishHeld();
  });

  it("Recovery (R120): a copy still running past the deadline fails with timeout once, and the next night is queued again", async () => {
    const opId = await runUntilAmbiguous();
    const recoverSpy = vi.spyOn(applier, "recover");
    await app.outboxWorker.recoverUnknownOperations();
    expect(await recoverSpy.mock.results[0]!.value).toBe("pending");
    expect((await panelOps())[0]!.status).toBe("unknown");
    const nextNight = new Date(NIGHT.getTime() + 86_400_000);
    await scheduler.tick(nextNight);
    expect(await panelOps()).toHaveLength(1);

    const old = new Date(Date.now() - BACKUP_POLL_DEADLINE_MS - 60_000);
    await dbClient.db.update(operations).set({ startedAt: old, submittedAt: old }).where(eq(operations.id, opId));
    const before = calls.length;
    await app.outboxWorker.recoverUnknownOperations();
    await app.outboxWorker.recoverUnknownOperations();
    expect(await recoverSpy.mock.results[1]!.value).toBe("settled");
    expect((await panelOps())[0]!.status).toBe("failed");
    expect(await settingsRow()).toMatchObject({ lastPanelBackupStatus: "failed", lastPanelBackupProblem: "timeout" });
    expect((await panelAudits()).map((a) => a.action)).toEqual(["panel.backups.failed"]);
    expect(calls.slice(before).every((c) => c.action === "status")).toBe(true);
    expect(await dumpFiles()).toEqual([]);

    sim.backupState.holdJobs(false);
    sim.backupState.finishHeld();
    await scheduler.tick(nextNight);
    expect((await panelOps()).filter((o) => o.id !== opId)).toHaveLength(1);
    await expectNoSecrets();
  });

  it("Copies (recovery): the copy stays running while the job runs and settles from the status, with no second start", async () => {
    const opId = await runUntilAmbiguous();
    expect((await panelCopies(opId))[0]!.status).toBe("running");
    sim.backupState.finishHeld();
    await app.outboxWorker.recoverUnknownOperations();
    expect((await panelOps())[0]!.status).toBe("succeeded");
    expect((await panelCopies(opId))[0]).toMatchObject({ status: "succeeded" });
    expect(calls.filter((c) => c.action === "panelStart")).toHaveLength(1);
  });

  it("Copies (recovery): a job the executor lost settles the copy failed with interrupted", async () => {
    const opId = await runUntilAmbiguous();
    sim.backupState.simulateRestart();
    await app.outboxWorker.recoverUnknownOperations();
    expect((await panelCopies(opId))[0]).toMatchObject({ status: "failed", problem: "interrupted" });
  });

  describe("Recovery (issue #183): a read of the copy job that keeps failing", () => {
    const MINUTE = 60_000;
    const clock = { t: Date.now() };
    const coded = (code: string) => Object.assign(new Error(`executor said ${code}`), { code });
    const worker = () => {
      app.outboxWorker.recoveryReads = new RecoveryReadBound(() => clock.t);
      return app.outboxWorker;
    };
    const unconfirmed = async (opId: string) =>
      (await dbClient.db.select().from(auditEvents)).filter(
        (a) => a.action === RECOVERY_UNCONFIRMED_AUDIT_ACTION && a.targetId === opId,
      );
    const stepsOf = async (opId: string) =>
      Object.fromEntries(
        (await dbClient.db.select().from(operationSteps).where(eq(operationSteps.operationId, opId))).map((s) => [
          s.key,
          [s.status, s.message],
        ]),
      );

    /** Every status read runs `fault.before`, then throws `fault.err` while it is not null (else the simulator answers). */
    function faulty(fault: { err: unknown; before?: () => Promise<void> }) {
      const original = sim.backups;
      let reads = 0;
      sim.backups = (async (req: BackupsIpcRequest) => {
        if (req.action === "status") {
          reads += 1;
          await fault.before?.();
          if (fault.err !== null) throw fault.err;
        }
        return original(req);
      }) as typeof sim.backups;
      return { reads: () => reads, restore: () => (sim.backups = original) };
    }

    afterEach(() => {
      sim.backupState.holdJobs(false);
      sim.backupState.finishHeld();
    });

    it("is closed as not confirmed after the bound: copy interrupted, the night's line failed, one audit, the file removed, only reads sent", async () => {
      const opId = await runUntilAmbiguous();
      const sent = calls.length;
      const fault = faulty({ err: coded("INTERNAL_ERROR") });
      try {
        const w = worker();
        await w.recoverUnknownOperations();
        clock.t += RECOVERY_READ_GIVE_UP_MS - 1;
        await w.recoverUnknownOperations();
        expect((await panelOps())[0]!.status).toBe("unknown");
        expect(await dumpFiles()).toEqual([`${opId}.dump`]);

        clock.t += 1;
        await w.recoverUnknownOperations();

        expect((await panelOps())[0]).toMatchObject({
          status: "failed",
          errorCode: "OPERATION_AMBIGUOUS",
          errorMessage: RECOVERY_UNCONFIRMED_TEXT,
        });
        expect((await panelCopies(opId)).map((c) => [c.status, c.problem])).toEqual([["failed", "interrupted"]]);
        expect(await settingsRow()).toMatchObject({ lastPanelBackupStatus: "failed", lastPanelBackupProblem: "interrupted" });
        expect(await stepsOf(opId)).toEqual({
          dump: ["succeeded", "Panel database copied"],
          upload: ["failed", RECOVERY_UNCONFIRMED_TEXT],
        });
        // One audit row for the closing, not the copy's own outcome row as well, nor the pass's row for an ended run (#427).
        expect(await panelAudits()).toEqual([]);
        expect(
          (await dbClient.db.select().from(auditEvents))
            .filter((a) => a.targetId === opId && a.action.startsWith("operation.recovered."))
            .map((a) => a.action),
        ).toEqual([RECOVERY_UNCONFIRMED_AUDIT_ACTION]);
        const rows = await unconfirmed(opId);
        expect(rows).toHaveLength(1);
        expect(rows[0]!.details).toEqual({
          operationId: opId,
          kind: "panel.backups.create",
          resourceType: "host",
          resourceId: "panel",
          minutesWaited: 30,
          failure: "error_code",
        });
        // The operation is no longer active: its file goes, as the start sweep would remove it.
        expect(await dumpFiles()).toEqual([]);
        expect(fault.reads()).toBe(3);
        expect(calls.slice(sent).filter((c) => c.action !== "status")).toEqual([]);

        // A second pass finds nothing in doubt: no read, no row.
        const [closed] = await panelOps();
        await w.recoverUnknownOperations();
        expect(fault.reads()).toBe(3);
        expect((await panelOps())[0]).toEqual(closed);
        expect(await unconfirmed(opId)).toHaveLength(1);
        expect(w.recoveryReads.size).toBe(0);
        await expectNoSecrets();
      } finally {
        fault.restore();
      }
    });

    it("an executor that cannot be reached never closes it; an answer it can read starts the count again", async () => {
      const opId = await runUntilAmbiguous();
      const honest = [coded("DOCKER_ENGINE_UNAVAILABLE"), Object.assign(coded("OPERATION_AMBIGUOUS"), { ambiguousOutcome: true }), coded("RESOURCE_LOCKED")];
      const f: { err: unknown } = { err: honest[0] };
      const fault = faulty(f);
      try {
        const w = worker();
        for (let pass = 0; pass < 48; pass += 1) {
          f.err = honest[pass % honest.length];
          await w.recoverUnknownOperations();
          clock.t += 30 * MINUTE;
        }
        expect((await panelOps())[0]!.status).toBe("unknown");
        expect(fault.reads()).toBe(48);
        expect(w.recoveryReads.size).toBe(0);

        // Counted, then an answer it can read (the job runs), then counted again: the bound is counted from the last one.
        f.err = coded("INTERNAL_ERROR");
        await w.recoverUnknownOperations();
        clock.t += 20 * MINUTE;
        f.err = null;
        await w.recoverUnknownOperations();
        clock.t += 20 * MINUTE;
        f.err = coded("INTERNAL_ERROR");
        await w.recoverUnknownOperations();
        clock.t += RECOVERY_READ_GIVE_UP_MS - MINUTE;
        await w.recoverUnknownOperations();
        expect((await panelOps())[0]!.status).toBe("unknown");

        clock.t += MINUTE;
        await w.recoverUnknownOperations();
        expect((await panelOps())[0]).toMatchObject({ status: "failed", errorCode: "OPERATION_AMBIGUOUS" });
        expect((await unconfirmed(opId))[0]!.details).toMatchObject({ minutesWaited: 30 });
        expect(calls.filter((c) => c.action === "panelStart")).toHaveLength(1);
      } finally {
        fault.restore();
      }
    });

    it("an operation unlocked by hand while the last read fails is closed once: the unlock settled its copies, the closing writes none, the file is kept", async () => {
      const opId = await runUntilAmbiguous();
      let unlockNow = false;
      const fault = faulty({
        err: coded("INTERNAL_ERROR"),
        before: async () => {
          if (unlockNow) await unlockOperationBreakGlass(dbClient.db, { operationId: opId, reason: "checked by hand" });
        },
      });
      try {
        const w = worker();
        await w.recoverUnknownOperations();
        clock.t += RECOVERY_READ_GIVE_UP_MS;
        unlockNow = true;
        await w.recoverUnknownOperations();

        expect((await panelOps())[0]).toMatchObject({ status: "failed", errorCode: "OPERATION_AMBIGUOUS" });
        expect(await unconfirmed(opId)).toEqual([]);
        // The unlock settled the copies as the closing does (issue #201); its dump file is not part of the transaction: the CLI removes it after the commit, and this call does not.
        expect((await panelCopies(opId)).map((c) => [c.status, c.problem])).toEqual([["failed", "interrupted"]]);
        expect(await panelAudits()).toEqual([]);
        expect(await dumpFiles()).toEqual([`${opId}.dump`]);
      } finally {
        fault.restore();
      }
    });

    // Issue #202: the executor starts the copy and its answer cannot be read. The calls go through the real client to a
    // server that runs the simulator and answers garbage, so the error the API sees is the client's own.
    describe("a start whose answer cannot be read (issue #202)", () => {
      let executor: UnreadableExecutor;
      let direct: typeof sim.backups;
      beforeEach(async () => {
        direct = sim.backups;
        executor = await startUnreadableExecutor(sim, (path, body) => path === "/v1/backups" && body["action"] === "panelStart");
        const { client } = executor;
        sim.backups = ((req: BackupsIpcRequest) => client.backups(req)) as typeof sim.backups;
      });
      afterEach(async () => {
        sim.backups = direct;
        await executor.stop();
      });

      const startedOnce = (opId: string) => {
        expect(executor.garbled()).toBe(1);
        expect(calls.filter((c) => c.action === "panelStart")).toHaveLength(1);
        expect(sim.backupState.panelJobIds().filter((id) => id === opId)).toHaveLength(1);
      };

      /** Runs the copy: the executor started the job and the answer is lost, so the operation parks as unknown. */
      async function parkedByAnUnreadableStart(): Promise<string> {
        const opId = await queuePanel();
        await app.outboxWorker.processPendingOnce();
        const [op] = await panelOps();
        expect(op).toMatchObject({ status: "unknown", errorCode: "OPERATION_AMBIGUOUS" });
        startedOnce(opId);
        expect((await panelCopies(opId)).map((c) => c.status)).toEqual(["running"]);
        // The job may be running and still read the file.
        expect(await dumpFiles()).toEqual([`${opId}.dump`]);
        return opId;
      }

      it("parks the operation, and the status of the job it started settles it succeeded with no second start", async () => {
        const opId = await parkedByAnUnreadableStart();
        const sent = calls.length;
        await app.outboxWorker.recoverUnknownOperations();

        expect((await panelOps())[0]!.status).toBe("succeeded");
        expect((await panelCopies(opId))[0]).toMatchObject({ status: "succeeded" });
        expect((await settingsRow()).lastPanelBackupStatus).toBe("succeeded");
        expect((await panelAudits()).map((a) => a.action)).toEqual(["panel.backups.succeeded"]);
        expect(await dumpFiles()).toEqual([]);
        startedOnce(opId);
        expect(calls.slice(sent).every((c) => c.action === "status")).toBe(true);
        expect(await everyRow()).not.toContain(UNREADABLE_BODY);
        await expectNoSecrets();
      });

      it("a job the executor does not know ends interrupted, with nothing sent again", async () => {
        const opId = await parkedByAnUnreadableStart();
        sim.backupState.simulateRestart();
        const sent = calls.length;
        await app.outboxWorker.recoverUnknownOperations();

        expect((await panelOps())[0]!.status).toBe("failed");
        expect((await panelCopies(opId))[0]).toMatchObject({ status: "failed", problem: "interrupted" });
        expect(await settingsRow()).toMatchObject({ lastPanelBackupStatus: "failed", lastPanelBackupProblem: "interrupted" });
        expect(await dumpFiles()).toEqual([]);
        expect(calls.slice(sent).every((c) => c.action === "status")).toBe(true);
        expect(calls.filter((c) => c.action === "panelStart")).toHaveLength(1);
      });

      it("a status that keeps failing is closed by the bound, the lock is released and only status is read", async () => {
        const opId = await parkedByAnUnreadableStart();
        const sent = calls.length;
        const fault = faulty({ err: coded("INTERNAL_ERROR") });
        try {
          const w = worker();
          await w.recoverUnknownOperations();
          clock.t += RECOVERY_READ_GIVE_UP_MS - 1;
          await w.recoverUnknownOperations();
          expect((await panelOps())[0]!.status).toBe("unknown");
          // A new copy is not queued while the lock is held.
          const nextNight = new Date(NIGHT.getTime() + 86_400_000);
          await scheduler.tick(nextNight);
          expect(await panelOps()).toHaveLength(1);

          clock.t += 1;
          await w.recoverUnknownOperations();
          expect((await panelOps())[0]).toMatchObject({
            status: "failed",
            errorCode: "OPERATION_AMBIGUOUS",
            errorMessage: RECOVERY_UNCONFIRMED_TEXT,
          });
          expect((await panelCopies(opId)).map((c) => [c.status, c.problem])).toEqual([["failed", "interrupted"]]);
          expect(await unconfirmed(opId)).toHaveLength(1);
          expect(await dumpFiles()).toEqual([]);
          expect(calls.slice(sent).filter((c) => c.action !== "status")).toEqual([]);
          startedOnce(opId);

          fault.restore();
          await scheduler.tick(nextNight);
          expect((await panelOps()).filter((o) => o.id !== opId)).toHaveLength(1);
        } finally {
          fault.restore();
        }
      });
    });
  });

  it("Dump file: the start sweep keeps an active operation's file and removes a finished one's", async () => {
    const activeId = await queuePanel();
    const doneId = `op_${"e".repeat(32)}`;
    const goneId = `op_${"f".repeat(32)}`;
    await dbClient.db.insert(operations).values({
      id: doneId,
      organizationId: PLATFORM_OPS_ORG_ID,
      kind: "panel.backups.create",
      resourceType: "host",
      resourceId: "panel",
      status: "succeeded",
    });
    for (const id of [activeId, doneId, goneId]) {
      await writeFile(join(dumpDir, `${id}.dump`), "x");
    }
    await writeFile(join(dumpDir, "other.txt"), "x");
    await applier.panel.sweepStaleDumps();
    expect((await dumpFiles()).sort()).toEqual([`${activeId}.dump`, "other.txt"].sort());
  });

  it("Figures: the settings answer sums each site's newest succeeded copy", async () => {
    const [host] = await dbClient.db.select().from(hosts).limit(1);
    const [inst] = await dbClient.db.select().from(platformInstallations).limit(1);
    const orgId = `org_${randomUUID()}`;
    const allocId = `alloc_${randomUUID()}`;
    await dbClient.db.insert(organizations).values({
      id: orgId,
      platformInstallationId: inst!.id,
      name: "Figures",
      slug: `figures-${randomUUID().slice(0, 8)}`,
    });
    await dbClient.db.insert(hostAllocations).values({ id: allocId, hostId: host!.id, organizationId: orgId, status: "active" });
    const made: string[] = [];
    try {
      for (const slug of ["fig-a", "fig-b"]) {
        const { site } = await createSiteTransactional(dbClient.db, {
          organizationId: orgId,
          hostAllocationId: allocId,
          name: slug,
          slug,
          phpVersion: "8.4",
          siteType: "wordpress",
        });
        made.push(site.id);
      }
      const copy = async (siteId: string, at: string, size: number) => {
        const opId = `op_${randomUUID().replace(/-/g, "")}`;
        await insertSiteBackup(dbClient.db, { siteId, kind: "manual", status: "running", operationId: opId, startedAt: new Date(at) });
        await settleSiteBackup(dbClient.db, opId, { status: "succeeded", snapshotId: "a".repeat(64), sizeBytes: size });
      };
      await copy(made[0]!, "2026-11-13T02:00:00Z", 10);
      await copy(made[0]!, "2026-11-14T02:00:00Z", 1000);
      await copy(made[1]!, "2026-11-14T02:00:00Z", 234);
      const dto = await app.nestApp.get(BackupSettingsService).get();
      expect(dto.newestBackupsTotalBytes).toBe(1234);
      const rows = await listAdminBackupStatus(dbClient.db);
      expect(rows.find((r) => r.siteId === made[0])?.lastSuccessSizeBytes).toBe(1000);
    } finally {
      for (const id of made) await dbClient.db.delete(sites).where(eq(sites.id, id));
    }
  });
});
