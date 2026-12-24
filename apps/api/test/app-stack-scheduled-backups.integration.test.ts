import { dueSlots } from "../src/backups/target-schedule.js";
import { randomUUID } from "node:crypto";
import {
  APP_BUILT_IN_TEMPLATES,
  APP_IMAGE_ALLOWLIST,
  AdminAlertDtoSchema,
  AppStackBackupScheduleDtoSchema,
  DEFAULT_BACKUP_RETENTION_DAYS,
  MANUAL_BACKUPS_KEPT,
  isTerminalOperationStatus,
  type AppStackStatus,
} from "@hosting-panel/contracts";
import {
  and,
  appStackBackupSchedules,
  appStackBackups,
  appStackBackupCopies,
  appStacks,
  auditEvents,
  beginBackupStage, finishBackupStage, claimBackupTransfer, completeBackupTransfer,
  backupTargets,
  archiveBackupTarget,
  eq,
  getPolicy,
  inArray,
  insertS3Target,
  markAppStackBackupSchedule,
  operations,
  resourceQuotas,
  rolePermissions,
  roles,
  setAppStackTargets,
  setPolicyTargets,
} from "@hosting-panel/database";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { enqueueAppStackPrune } from "../src/app-stacks/app-stack-backup-retention.js";
import { AppStackNightlyBackupsService } from "../src/app-stacks/app-stack-nightly-backups.service.js";
import { BackupSchedulerService, ensurePlatformOpsOrg } from "../src/backups/backup-scheduler.service.js";
import { OutboxWorkerService } from "../src/runtime/outbox-worker.service.js";
import { CONTROL_PLANE_CONFIG_TOKEN, type ControlPlaneRuntimeConfig } from "../src/tokens.js";
import { APP_TEST_ALLOWLIST, APP_TEST_MASTER_KEY, startAppStackHarness, type AppStackHarness, type HarnessCustomer } from "./fixtures/app-stack-harness.js";

// ADR-0038 K12 through HTTP and the scheduler's tick: the switch of an application, the nightly phase that queues one
// backup after another, the reasons it skips an application, and the alert of a night that went wrong.

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

/** One data volume, no secret, images on the code allowlist. */
const STORAGE_SOURCE = APP_BUILT_IN_TEMPLATES[1]!.source;
/** No volume: nothing to save. */
const WEB_SOURCE = APP_BUILT_IN_TEMPLATES[0]!.source;
const LOCAL = `bkt_${"7".repeat(32)}`;
const DAY = 86_400_000;
const AlertsSchema = z.array(AdminAlertDtoSchema);

describe("application backups every night (ADR-0038 K12)", () => {
  let h: AppStackHarness;
  let storage: string;
  let web: string;
  let policyId: string;

  beforeAll(async () => {
    h = await startAppStackHarness({ runtimeBackend: "linux-systemd", allowlist: [...APP_TEST_ALLOWLIST, ...APP_IMAGE_ALLOWLIST] });
    await h.dbClient.db
      .update(resourceQuotas)
      .set({ maxServices: 1000, maxCpuMilli: 1_000_000, maxMemoryBytes: String(2 ** 50) })
      .where(eq(resourceQuotas.organizationId, h.a.orgId));
    storage = (await h.publish(STORAGE_SOURCE)).versionId;
    web = (await h.publish(WEB_SOURCE)).versionId;
    await h.dbClient.db.insert(backupTargets).values({ id: LOCAL, kind: "local", name: "Deposito-Riservato" });
    policyId = (await getPolicy(h.dbClient.db, "default_site")).id;
    await setPolicyTargets(h.dbClient.db, policyId, [LOCAL]);
  }, 120_000);

  afterAll(async () => {
    await h?.close();
  });

  // A test that stops half way must not leave a switch on for the nights of the tests after it.
  afterEach(async () => {
    await h.dbClient.db.update(appStackBackupSchedules).set({ enabled: false });
  });

  const db = () => h.dbClient.db;
  const base = (c: HarnessCustomer) => `/v1/organizations/${c.orgId}/app-stacks`;
  const idem = () => ({ "Idempotency-Key": randomUUID() });
  const scheduler = () => h.app.nestApp.get(BackupSchedulerService);
  /** Read once: a file run that spans 00:00 UTC keeps its nights apart. */
  const today = Math.floor(Date.now() / DAY) * DAY;
  const midnight = (days: number) => today + days * DAY;
  /** The nights of this file never meet: each test takes its own. */
  const night = (days: number) => new Date(midnight(days) + 23 * 3_600_000);
  const day = (at: Date) => at.toISOString().slice(0, 10);
  const act = (stackId: string, verb: string, token = h.a.token) => h.call(token, "POST", `${base(h.a)}/${stackId}/${verb}`, {}, idem());
  const stackRow = async (stackId: string) => (await db().select().from(appStacks).where(eq(appStacks.id, stackId)))[0]!;
  const opsOf = (stackId: string) => db().select().from(operations).where(eq(operations.resourceId, stackId));
  const nightlyOps = async (stackId: string) => (await opsOf(stackId)).filter((op) => op.idempotencyKey?.startsWith(`app-backup:${stackId}:`));
  const rowsOf = (stackId: string) => db().select().from(appStackBackups).where(eq(appStackBackups.stackId, stackId));
  const audits = (action: string, stackId: string) =>
    db().select().from(auditEvents).where(and(eq(auditEvents.action, action), eq(auditEvents.targetId, stackId)));
  const setStatus = (stackId: string, status: AppStackStatus) => db().update(appStacks).set({ status }).where(eq(appStacks.id, stackId));

  const schedule = (stackId: string, token = h.a.token) => h.call(token, "GET", `${base(h.a)}/${stackId}/backup-schedule`);
  const switchTo = (stackId: string, enabled: unknown, token = h.a.token) =>
    h.call(token, "PUT", `${base(h.a)}/${stackId}/backup-schedule`, { enabled });
  const on = async (stackId: string) => {
    const res = await switchTo(stackId, true);
    expect(res.status, res.raw).toBe(200);
  };
  const off = async (stackId: string) => {
    const res = await switchTo(stackId, false);
    expect(res.status, res.raw).toBe(200);
  };
  const skipOf = async (stackId: string) => (await schedule(stackId)).body.data.lastSkip as Json | null;
  const alerts = async (): Promise<z.infer<typeof AlertsSchema>> => {
    const res = await h.call(h.adminToken, "GET", "/v1/admin/alerts");
    expect(res.status, res.raw).toBe(200);
    return AlertsSchema.parse(res.body.data).filter((alert) => alert.kind === "app_backup_failed");
  };

  /** Runs the worker until nothing of this application is open. */
  async function settle(stackId: string): Promise<string> {
    const worker = h.app.nestApp.get(OutboxWorkerService);
    for (let round = 0; round < 12; round += 1) {
      await worker.processPendingOnce();
      if ((await opsOf(stackId)).every((op) => isTerminalOperationStatus(op.status))) break;
    }
    expect((await opsOf(stackId)).filter((op) => !isTerminalOperationStatus(op.status))).toEqual([]);
    return (await stackRow(stackId)).status;
  }

  async function running(name = `app-${randomUUID().slice(0, 8)}`, versionId = storage): Promise<string> {
    const res = await h.call(h.a.token, "POST", base(h.a), { templateVersionId: versionId, name, deploy: true }, idem());
    expect(res.status, res.raw).toBe(202);
    const stackId = res.body.data.stackId as string;
    expect(await settle(stackId)).toBe("running");
    return stackId;
  }

  async function stopped(name?: string): Promise<string> {
    const stackId = await running(name);
    expect((await act(stackId, "stop")).status).toBe(202);
    expect(await settle(stackId)).toBe("stopped");
    return stackId;
  }

  /** Runs `body` with every destination disabled, then puts each back as it was. */
  async function withoutDestination(body: () => Promise<void>): Promise<void> {
    const enabled = (await db().select().from(backupTargets)).filter((t) => t.enabled).map((t) => t.id);
    await db().update(backupTargets).set({ enabled: false });
    try {
      await body();
    } finally {
      for (const id of enabled) await db().update(backupTargets).set({ enabled: true }).where(eq(backupTargets.id, id));
    }
  }

  describe("the switch", () => {
    it("is off for an application that exists and for a new one, and says who may change it", async () => {
      const stackId = await running("interruttore");
      const read = await schedule(stackId);
      expect(read.status, read.raw).toBe(200);
      expect(AppStackBackupScheduleDtoSchema.parse(read.body.data)).toEqual({ enabled: false, lastSkip: null, canChange: true });
      // Reading the switch of an application of another organization is a 404, like every other read of it.
      expect((await h.call(h.b.token, "GET", `/v1/organizations/${h.b.orgId}/app-stacks/${stackId}/backup-schedule`)).status).toBe(404);
      expect((await h.call(h.b.token, "GET", `/v1/organizations/${h.a.orgId}/app-stacks/${stackId}/backup-schedule`)).status).toBe(404);
    });

    it("changes with app.control, and writes one audit row for a change and none for a repeat", async () => {
      const stackId = await running("acceso");
      const before = await audits("app.stack.backup.schedule", stackId);
      expect(before).toHaveLength(0);

      const turnedOn = await switchTo(stackId, true);
      expect(turnedOn.status, turnedOn.raw).toBe(200);
      expect(AppStackBackupScheduleDtoSchema.parse(turnedOn.body.data)).toEqual({ enabled: true, lastSkip: null, canChange: true });
      expect((await schedule(stackId)).body.data.enabled).toBe(true);
      const [row] = await audits("app.stack.backup.schedule", stackId);
      expect(row).toMatchObject({ organizationId: h.a.orgId, actorId: h.a.userId, targetType: "app_stack" });
      expect(row!.details).toMatchObject({ enabled: true });

      await switchTo(stackId, true);
      expect(await audits("app.stack.backup.schedule", stackId)).toHaveLength(1);
      await off(stackId);
      expect(await audits("app.stack.backup.schedule", stackId)).toHaveLength(2);
      expect((await schedule(stackId)).body.data.enabled).toBe(false);
    });

    it("refuses a user without app.control, who still reads it and is told they cannot change it", async () => {
      const stackId = await running("riservato");
      await db().insert(roles).values([
        { id: "role_app_reader_bk59", name: "app_reader_bk59" as never, description: "Read only", isPreset: false },
        { id: "role_app_editor_bk59", name: "app_editor_bk59" as never, description: "Read and change", isPreset: false },
      ]);
      await db().insert(rolePermissions).values([
        { roleId: "role_app_reader_bk59", permissionKey: "app.read" },
        { roleId: "role_app_editor_bk59", permissionKey: "app.read" },
        { roleId: "role_app_editor_bk59", permissionKey: "app.update" },
      ]);
      for (const role of ["role_app_reader_bk59", "role_app_editor_bk59"]) {
        const who = await h.addMember(h.a.orgId, role as "role_customer_collaborator");
        const read = await schedule(stackId, who.token);
        expect(read.status, role).toBe(200);
        expect(read.body.data).toEqual({ enabled: false, lastSkip: null, canChange: false });
        const refused = await switchTo(stackId, true, who.token);
        expect(refused.status, role).toBe(403);
        expect(await audits("app.stack.backup.schedule", stackId), role).toHaveLength(0);
      }
      expect((await schedule(stackId)).body.data.enabled).toBe(false);
    });

    it("takes one boolean and nothing else", async () => {
      const stackId = await running("sintassi");
      for (const bad of [{}, { enabled: "yes" }, { enabled: true, targetId: LOCAL }, { enabled: null }]) {
        const res = await h.call(h.a.token, "PUT", `${base(h.a)}/${stackId}/backup-schedule`, bad);
        expect(res.status, JSON.stringify(bad)).toBe(400);
      }
      expect((await schedule(stackId)).body.data.enabled).toBe(false);
      expect((await h.call(h.a.token, "PUT", `${base(h.a)}/stk_missing/backup-schedule`, { enabled: true })).status).toBe(404);
    });
  });

  describe("the nightly phase", () => {
    it("saves a running application once per run day, one at a time, with no user and a key of the day", async () => {
      const first = await running("notte-uno");
      const second = await running("notte-due");
      const off1 = await running("notte-spenta");
      await on(first);
      await on(second);
      const [lower, higher] = [first, second].sort() as [string, string];
      const date = day(night(0));

      await scheduler().tick(night(0));
      // One application only: the next waits until this one is done.
      const queued = await nightlyOps(lower);
      expect(queued).toHaveLength(1);
      expect(queued[0]).toMatchObject({
        kind: "stack.backup",
        status: "queued",
        organizationId: h.a.orgId,
        requestedByUserId: null,
        idempotencyKey: `app-backup:${lower}:${date}`,
      });
      expect(await nightlyOps(higher)).toHaveLength(0);
      expect((await stackRow(lower)).status).toBe("stopping");
      const [row] = await rowsOf(lower);
      expect(row).toMatchObject({ kind: "scheduled", status: "running", resumeAfter: true });

      // Ticks while it runs add nothing, and a switched-off application is never asked.
      await scheduler().tick(night(0));
      await scheduler().tick(night(0));
      expect(await nightlyOps(higher)).toHaveLength(0);
      expect(await nightlyOps(off1)).toHaveLength(0);

      expect(await settle(lower)).toBe("running");
      expect(await rowsOf(lower)).toMatchObject([{ kind: "scheduled", status: "succeeded" }]);
      await scheduler().tick(night(0));
      expect(await nightlyOps(higher)).toHaveLength(1);
      expect((await nightlyOps(higher))[0]!.idempotencyKey).toBe(`app-backup:${higher}:${date}`);
      expect(await settle(higher)).toBe("running");

      // The night is done: nothing more is queued, however often the loop ticks.
      await scheduler().tick(night(0));
      await scheduler().tick(night(0));
      expect(await nightlyOps(lower)).toHaveLength(1);
      expect(await nightlyOps(higher)).toHaveLength(1);
      expect(await nightlyOps(off1)).toHaveLength(0);
      expect(await rowsOf(off1)).toHaveLength(0);
      expect(await skipOf(lower)).toBeNull();

      // The list of backups names the kind, and the application's own audit says the night queued it.
      const listed = await h.call(h.a.token, "GET", `${base(h.a)}/${lower}/backups`);
      expect(listed.body.data.backups).toMatchObject([{ kind: "scheduled", status: "succeeded", restorable: true }]);
      const [audit] = await audits("app.stack.backup.scheduled", lower);
      expect(audit).toMatchObject({ actorId: null, actorType: "system", organizationId: h.a.orgId });
      expect(audit!.details).toMatchObject({ operationId: queued[0]!.id, backupId: row!.id });
      // The sites' record keeps its four keys; the applications' own record counts what the night did.
      const sites = await db().select().from(auditEvents).where(eq(auditEvents.action, "backups.nightly_run"));
      expect(Object.keys(sites[0]!.details as Json).sort()).toEqual(["busy", "date", "enqueued", "pruned"]);
      const summary = (await db().select().from(auditEvents).where(eq(auditEvents.action, "backups.app_nightly_run"))).filter(
        (row) => (row.details as Json).date === date,
      );
      expect(summary).toHaveLength(1);
      expect(summary[0]).toMatchObject({ actorId: null, actorType: "system", organizationId: null });
      expect(summary[0]!.details).toEqual({ date, queued: 2, skipped: 0, reasons: {} });
      await off(first);
      await off(second);
    });

    it("saves a stopped application without starting it", async () => {
      const stackId = await stopped("fermo");
      await on(stackId);
      await scheduler().tick(night(1));
      const [op] = await nightlyOps(stackId);
      expect(op).toMatchObject({ kind: "stack.backup", requestedByUserId: null });
      expect((await rowsOf(stackId))[0]).toMatchObject({ kind: "scheduled", resumeAfter: false });
      expect(await settle(stackId)).toBe("stopped");
      expect((await opsOf(stackId)).map((o) => o.kind).filter((kind) => kind !== "stack.deploy" && kind !== "stack.stop")).toEqual(["stack.backup"]);
      expect(await rowsOf(stackId)).toMatchObject([{ kind: "scheduled", status: "succeeded" }]);
      await off(stackId);
    });

    it("an application the night cannot save is skipped with its reason, and the others go on", async () => {
      const busy = await running("occupato");
      const degraded = await running("degradato");
      const failed = await running("fallito");
      const unknown = await running("ignoto");
      const noData = await running("senza-dati", web);
      const fine = await running("sano");
      for (const stackId of [busy, degraded, failed, unknown, noData, fine]) await on(stackId);
      // Another operation of the customer's holds the application: its status says so, until it ends.
      await setStatus(busy, "updating");
      await setStatus(degraded, "degraded");
      await setStatus(failed, "failed");
      await setStatus(unknown, "unknown");
      const date = day(night(2));
      const skipped = [
        [busy, "operation_in_progress"],
        [degraded, "degraded"],
        [failed, "failed"],
        [unknown, "unknown"],
        [noData, "no_data"],
      ] as const;

      // The pass goes by id and stops at the application it queues: the rest is asked once that one is saved.
      await scheduler().tick(night(2));
      expect(await nightlyOps(fine)).toHaveLength(1);
      await settle(fine);
      await scheduler().tick(night(2));
      for (const [stackId, reason] of skipped) {
        expect(await nightlyOps(stackId), reason).toHaveLength(0);
        expect(await skipOf(stackId), reason).toEqual({ night: date, reason });
        expect(await rowsOf(stackId), reason).toHaveLength(0);
      }
      // Nothing was changed on them: a degraded application is left for a person to look at.
      expect((await stackRow(degraded)).status).toBe("degraded");
      expect((await stackRow(failed)).status).toBe("failed");
      expect((await stackRow(unknown)).status).toBe("unknown");
      expect(await nightlyOps(fine)).toHaveLength(1);
      expect(await skipOf(fine)).toBeNull();

      // A skip is not asked again the same night.
      await setStatus(busy, "running");
      await scheduler().tick(night(2));
      expect(await nightlyOps(busy)).toHaveLength(0);

      const summary = (await db().select().from(auditEvents).where(eq(auditEvents.action, "backups.app_nightly_run"))).filter(
        (row) => (row.details as Json).date === date,
      );
      expect(summary).toHaveLength(1);
      expect(summary[0]!.details).toEqual({
        date,
        queued: 1,
        skipped: 5,
        reasons: { degraded: 1, failed: 1, no_data: 1, operation_in_progress: 1, unknown: 1 },
      });

      // The night after sees each application as it is then: the one that is free is saved, the others skipped anew.
      for (let round = 0; round < 3; round += 1) {
        await scheduler().tick(night(3));
        await settle(busy);
        await settle(fine);
      }
      expect(await nightlyOps(busy)).toHaveLength(1);
      expect(await nightlyOps(fine)).toHaveLength(2);
      expect(await skipOf(busy)).toBeNull();
      expect(await skipOf(degraded)).toEqual({ night: day(night(3)), reason: "degraded" });
    });

    it("an application the clean-up holds is asked again later the same night, not skipped", async () => {
      const stackId = await stopped("in-pulizia");
      await on(stackId);
      await ensurePlatformOpsOrg(db());
      expect(await enqueueAppStackPrune(db(), stackId)).toBe(true);
      await scheduler().tick(night(4));
      await scheduler().tick(night(4));
      expect(await nightlyOps(stackId)).toHaveLength(0);
      expect(await skipOf(stackId)).toBeNull();
      expect(await settle(stackId)).toBe("stopped");
      await scheduler().tick(night(4));
      expect(await nightlyOps(stackId)).toHaveLength(1);
      await settle(stackId);
      await off(stackId);
    });

    it("a destination without room skips the night before the application is stopped, and raises the alert until a night saves it", async () => {
      const stackId = await running("pieno");
      await on(stackId);
      expect(await alerts()).toEqual([]);

      h.sim.backupState.failNext("no_space");
      await scheduler().tick(night(5));
      expect(await nightlyOps(stackId)).toHaveLength(0);
      expect(await opsOf(stackId)).toHaveLength(1); // the deploy only
      expect((await stackRow(stackId)).status).toBe("running");
      expect(await skipOf(stackId)).toEqual({ night: day(night(5)), reason: "no_space" });
      expect(await alerts()).toMatchObject([{ kind: "app_backup_failed", severity: "warning", subject: stackId, details: { stackId, stackName: "pieno", reason: "no_space" } }]);

      // The night after finds room: the application is saved and the alert is gone.
      await scheduler().tick(night(6));
      expect(await nightlyOps(stackId)).toHaveLength(1);
      expect(await settle(stackId)).toBe("running");
      expect(await alerts()).toEqual([]);
      expect(await skipOf(stackId)).toBeNull();
      await off(stackId);
    });

    it("an unclear answer of the destination is left to the backup itself, which may fail and say so", async () => {
      const stackId = await running("risposta-incerta");
      await on(stackId);
      h.sim.backupState.failNext("local_target_unmounted");
      await scheduler().tick(night(7));
      // Only a lack of room skips the night: another answer is the backup's to settle.
      expect(await nightlyOps(stackId)).toHaveLength(1);
      await settle(stackId);
      await off(stackId);
    });

    it("never queues the same run day twice, and does nothing without a destination or before the run is done", async () => {
      const stackId = await running("una-volta");
      await on(stackId);
      await withoutDestination(async () => {
        await scheduler().tick(night(8));
      });
      expect(await nightlyOps(stackId)).toHaveLength(0);

      await scheduler().tick(night(8));
      expect(await nightlyOps(stackId)).toHaveLength(1);
      await settle(stackId);
      expect(await rowsOf(stackId)).toHaveLength(1);

      // The night's mark is lost: the key of the day answers, and nothing is queued again.
      await db().update(appStackBackupSchedules).set({ lastRunOn: null }).where(eq(appStackBackupSchedules.stackId, stackId));
      await scheduler().tick(night(8));
      await scheduler().tick(night(8));
      expect(await nightlyOps(stackId)).toHaveLength(1);
      expect(await rowsOf(stackId)).toHaveLength(1);
      expect(await audits("app.stack.backup.scheduled", stackId)).toHaveLength(1);
      expect((await db().select().from(appStackBackupSchedules).where(eq(appStackBackupSchedules.stackId, stackId)))[0]!.lastRunOn).toBe(day(night(8)));

      // The next run day has a key of its own.
      await scheduler().tick(night(9));
      expect((await nightlyOps(stackId)).map((op) => op.idempotencyKey).sort()).toEqual([
        `app-backup:${stackId}:${day(night(8))}`,
        `app-backup:${stackId}:${day(night(9))}`,
      ]);
      await settle(stackId);
      await off(stackId);
    });

    it("an application whose backup cannot be queued is closed as queue_failed, the others are saved, and it is not asked again", async () => {
      const bad = await running("chiave-presa");
      const good = await running("chiave-libera");
      await on(bad);
      await on(good);
      const date = day(night(40));
      // Another request of the organisation holds the key of this application's night.
      await db().insert(operations).values({
        id: `op_${randomUUID().replace(/-/g, "")}`,
        organizationId: h.a.orgId,
        kind: "stack.stop",
        status: "succeeded",
        resourceType: "stack",
        resourceId: bad,
        requestedByUserId: h.a.userId,
        idempotencyKey: `app-backup:${bad}:${date}`,
        requestHash: "f".repeat(64),
      });
      const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      const lines = () => warn.mock.calls.map(([line]) => String(line)).filter((line) => line.includes("app_nightly_backup_queue_failed"));
      try {
        // Whichever of the two comes first, the night goes on to the other.
        await scheduler().tick(night(40));
        await settle(good);
        await scheduler().tick(night(40));
        await settle(good);
        expect(await nightlyOps(good)).toHaveLength(1);
        expect(await rowsOf(good)).toMatchObject([{ kind: "scheduled", status: "succeeded" }]);
        expect((await opsOf(bad)).map((op) => op.kind)).not.toContain("stack.backup");
        expect(await rowsOf(bad)).toHaveLength(0);
        expect(await skipOf(bad)).toEqual({ night: date, reason: "queue_failed" });
        expect(await skipOf(good)).toBeNull();

        // One line, with the application and the code of the error, and nothing else.
        expect(lines()).toHaveLength(1);
        expect(JSON.parse(lines()[0]!)).toEqual({ event: "app_nightly_backup_queue_failed", stackId: bad, code: "IDEMPOTENCY_CONFLICT" });

        // The night is over for it: another pass asks for no more, and the record of the night says what happened.
        await scheduler().tick(night(40));
        await scheduler().tick(night(40));
        expect(lines()).toHaveLength(1);
        expect(await nightlyOps(good)).toHaveLength(1);
        const summary = (await db().select().from(auditEvents).where(eq(auditEvents.action, "backups.app_nightly_run"))).filter(
          (row) => (row.details as Json).date === date,
        );
        expect(summary).toHaveLength(1);
        expect(summary[0]!.details).toEqual({ date, queued: 1, skipped: 1, reasons: { queue_failed: 1 } });
        // A log and a count, no alert.
        expect(await alerts()).toEqual([]);
        // The tab reads it like any other skip.
        expect(AppStackBackupScheduleDtoSchema.parse((await schedule(bad)).body.data)).toEqual({
          enabled: true,
          lastSkip: { night: date, reason: "queue_failed" },
          canChange: true,
        });
      } finally {
        warn.mockRestore();
      }
    });

    describe("the destinations chosen for an application (ADR-0038 K14)", () => {
      let counter = 0;
      /** A second destination, made for the test that asks: a server holds one local destination only. */
      async function remote(): Promise<string> {
        counter += 1;
        return (
          await insertS3Target(db(), APP_TEST_MASTER_KEY, {
            name: `Remoto-${String(counter)}`,
            endpoint: "https://s3.k13.example",
            region: "eu-1",
            bucket: "k13",
            prefix: `scelta-${String(counter)}`,
            accessKeyId: "key",
            secretAccessKey: "secret",
            customerSelectable: false,
            actorId: null,
          })
        ).id;
      }
      const copiesOf = async (stackId: string) =>
        (await db().select().from(appStackBackupCopies).where(inArray(appStackBackupCopies.backupId, (await rowsOf(stackId)).map((row) => row.id)))).map(
          (copy) => [copy.priority, copy.targetId],
        );
      /** Ticks and settles until both applications have had their turn of the night. */
      async function pass(at: Date, ...stacks: string[]): Promise<void> {
        for (let turn = 0; turn < stacks.length; turn += 1) {
          await scheduler().tick(at);
          for (const other of stacks) await settle(other);
        }
      }

      it("polls uncertain deliveries and retries only confirmed transient failures after 5, 15 and 60 minutes", async () => {
        const id = "op_" + randomUUID().replaceAll("-", "");
        await db().insert(operations).values({
          id, kind: "stack.backup", status: "succeeded", organizationId: h.a.orgId,
          resourceId: "test", resourceType: "stack",
        });
        await beginBackupStage(db(), "test-copy", "stack", id);
        let now = night(75);
        expect(await claimBackupTransfer(db(), "stack", now)).toBeNull();
        await finishBackupStage(db(), "test-copy", "snapshot");
        for (const delay of [5, 15, 60]) {
          const claim = (await claimBackupTransfer(db(), "stack", now))!;
          expect(claim.poll).toBe(false);
          expect(await claimBackupTransfer(db(), "stack", new Date(now.getTime() + 31_000))).toEqual({ ...claim, poll: true });
          expect(await completeBackupTransfer(db(), claim, "unreachable", now)).toBe("retry");
          expect(await completeBackupTransfer(db(), claim, null, now)).toBe("stale");
          now = new Date(now.getTime() + delay * 60_000);
          expect(await claimBackupTransfer(db(), "stack", new Date(now.getTime() - 1))).toBeNull();
        }
        const last = (await claimBackupTransfer(db(), "stack", now))!;
        expect(await completeBackupTransfer(db(), last, "repository_locked", now)).toBe("settle");
      });

      it("only sends the due copy and never repeats the local slot", async () => {
        const second = await remote();
        const stack = await running("due-destinazioni");
        await setAppStackTargets(db(), stack, [LOCAL, second]);
        await db().update(backupTargets).set({
          calendar: { frequency: "daily", time: "23:30", timeZone: "UTC" },
        }).where(eq(backupTargets.id, second));
        try {
          await on(stack);
          const at = night(78);
          await pass(at, stack);
          expect(await copiesOf(stack)).toEqual([[1, LOCAL]]);
          at.setUTCMinutes(30);
          await pass(at, stack);
          expect(await dueSlots(db(), new Date(midnight(79)), "appProgress")).toContainEqual({
            targetId: second, day: day(at), after: stack,
          });
          await scheduler().tick(at);
          expect((await copiesOf(stack)).sort()).toEqual([[1, LOCAL], [2, second]]);
        } finally {
          await db().update(backupTargets).set({ calendar: null }).where(eq(backupTargets.id, second));
        }
      });

      it("saves an application where its administrator chose, and one that has no choice where the default says", async () => {
        const second = await remote();
        const chosen = await running("scelta-fatta");
        const plain = await running("scelta-assente");
        await setAppStackTargets(db(), chosen, [second]);
        await on(chosen);
        await on(plain);
        await pass(night(50), chosen, plain);
        expect(await nightlyOps(chosen)).toHaveLength(1);
        expect(await nightlyOps(plain)).toHaveLength(1);
        expect(await copiesOf(chosen)).toEqual([[1, second]]);
        expect(await copiesOf(plain)).toEqual([[1, LOCAL]]);
        expect(await skipOf(chosen)).toBeNull();
        expect(await alerts()).toEqual([]);
        await off(chosen);
        await off(plain);
      });

      it("records an application whose chosen destinations cannot be used as no_destination, saves the others, and never uses the default for it", async () => {
        const gone = await remote();
        const bad = await running("senza-destinazione");
        const good = await running("con-destinazione");
        await setAppStackTargets(db(), bad, [gone]);
        await archiveBackupTarget(db(), gone);
        await on(bad);
        await on(good);
        const date = day(night(51));
        await pass(night(51), bad, good);

        // Not saved on the destinations of the default, not stopped, and the night goes on to the next application.
        expect(await nightlyOps(bad)).toHaveLength(0);
        expect(await rowsOf(bad)).toHaveLength(0);
        expect((await stackRow(bad)).status).toBe("running");
        expect(await nightlyOps(good)).toHaveLength(1);
        expect(await copiesOf(good)).toEqual([[1, LOCAL]]);
        expect(await skipOf(bad)).toEqual({ night: date, reason: "no_destination" });
        expect(AppStackBackupScheduleDtoSchema.parse((await schedule(bad)).body.data)).toEqual({
          enabled: true,
          lastSkip: { night: date, reason: "no_destination" },
          canChange: true,
        });
        // It is not asked again that night, and the record of the night says what happened.
        await pass(night(51), bad, good);
        expect(await nightlyOps(good)).toHaveLength(1);
        const summary = (await db().select().from(auditEvents).where(eq(auditEvents.action, "backups.app_nightly_run"))).filter(
          (row) => (row.details as Json).date === date,
        );
        expect(summary).toHaveLength(1);
        expect(summary[0]!.details).toEqual({ date, queued: 1, skipped: 1, reasons: { no_destination: 1 } });
        // The administrator is told, with the application and the same link as the other nightly alerts.
        expect(await alerts()).toMatchObject([
          { kind: "app_backup_failed", severity: "warning", subject: bad, details: { stackId: bad, stackName: "senza-destinazione", reason: "no_destination" } },
        ]);

        // The administrator chooses a destination that works: the next night saves it, and the alert is gone.
        await setAppStackTargets(db(), bad, [LOCAL]);
        await pass(night(52), bad, good);
        expect(await nightlyOps(bad)).toHaveLength(1);
        expect(await copiesOf(bad)).toEqual([[1, LOCAL]]);
        expect(await skipOf(bad)).toBeNull();
        expect(await alerts()).toEqual([]);
        await off(bad);
        await off(good);
      });

      it("an application on the default that has no usable destination waits, and does not hold back one that has its own", async () => {
        const own = await remote();
        const inherit = await running("in-attesa");
        const chosen = await running("a-parte");
        await setAppStackTargets(db(), chosen, [own]);
        await on(inherit);
        await on(chosen);
        await db().update(backupTargets).set({ enabled: false }).where(eq(backupTargets.id, LOCAL));
        try {
          await pass(night(53), inherit, chosen);
          expect(await nightlyOps(chosen)).toHaveLength(1);
          expect(await copiesOf(chosen)).toEqual([[1, own]]);
          // The default has nowhere to save: nothing is recorded, as before, so the night is open until a destination is back.
          expect(await nightlyOps(inherit)).toHaveLength(0);
          expect(await skipOf(inherit)).toBeNull();
        } finally {
          await db().update(backupTargets).set({ enabled: true }).where(eq(backupTargets.id, LOCAL));
        }
        await pass(night(53), inherit, chosen);
        expect(await nightlyOps(inherit)).toHaveLength(1);
        expect(await copiesOf(inherit)).toEqual([[1, LOCAL]]);
        await off(inherit);
        await off(chosen);
      });
    });

    it("an application the clean-up holds costs no check of the destination", async () => {
      const stackId = await stopped("in-pulizia-senza-prova");
      await on(stackId);
      await ensurePlatformOpsOrg(db());
      expect(await enqueueAppStackPrune(db(), stackId)).toBe(true);
      const calls = vi.spyOn(h.sim, "backups");
      const checks = () => calls.mock.calls.filter(([request]) => (request as { action?: string }).action === "test").length;
      try {
        await scheduler().tick(night(42));
        // The destination is asked with restic, and the application cannot be saved now: it is not asked at all.
        expect(checks()).toBe(0);
        expect(await nightlyOps(stackId)).toHaveLength(0);
        expect(await skipOf(stackId)).toBeNull();
        expect(await settle(stackId)).toBe("stopped");
        await scheduler().tick(night(42));
        expect(checks()).toBeGreaterThan(0);
        expect(await nightlyOps(stackId)).toHaveLength(1);
      } finally {
        calls.mockRestore();
      }
      await settle(stackId);
      await off(stackId);
    });

    it("two processes that queue at the same moment queue one application", async () => {
      const one = await running("insieme-uno");
      const two = await running("insieme-due");
      await on(one);
      await on(two);
      const runDay = day(night(41));
      const phase = h.app.nestApp.get(AppStackNightlyBackupsService) as unknown as {
        queue(due: { stackId: string; organizationId: string; status: AppStackStatus }, runDay: string): Promise<string>;
      };
      const due = (stackId: string) => ({ stackId, organizationId: h.a.orgId, status: "running" as const });
      const answers = await Promise.all([phase.queue(due(one), runDay), phase.queue(due(two), runDay)]);
      // The one that came second finds a backup waiting and leaves its application for a later pass.
      expect([...answers].sort()).toEqual(["queued", "stop"]);
      expect((await nightlyOps(one)).length + (await nightlyOps(two)).length).toBe(1);
      const queued = (await nightlyOps(one)).length === 1 ? one : two;
      const other = queued === one ? two : one;
      expect(await skipOf(other)).toBeNull();
      expect((await stackRow(other)).status).toBe("running");
      await settle(queued);
      await off(one);
      await off(two);
    });

    it("an application switched on today is first saved by the next night, never the moment it is switched on", async () => {
      await scheduler().tick(night(10));
      const stackId = await running("appena-acceso");
      await on(stackId);
      await scheduler().tick(night(10));
      expect(await nightlyOps(stackId)).toHaveLength(0);
      await scheduler().tick(night(11));
      expect(await nightlyOps(stackId)).toHaveLength(1);
      await settle(stackId);
      await off(stackId);
    });
  });

  describe("the alert", () => {
    it("is raised by a nightly backup that failed and cleared by the next one that succeeds", async () => {
      const stackId = await running("andato-male");
      await on(stackId);
      await scheduler().tick(night(12));
      expect(await nightlyOps(stackId)).toHaveLength(1);
      h.sim.backupState.failNext("other");
      await settle(stackId);
      expect(await rowsOf(stackId)).toMatchObject([{ kind: "scheduled", status: "failed" }]);
      expect((await stackRow(stackId)).status).toBe("running");
      const [raised] = await alerts();
      expect(raised).toMatchObject({ kind: "app_backup_failed", subject: stackId, details: { stackId, stackName: "andato-male", reason: "failed" } });
      expect(Object.keys((raised as { details: object }).details).sort()).toEqual(["at", "organizationName", "reason", "stackId", "stackName"]);

      // The next night's backup is on its way: the alert stays until it has succeeded.
      await scheduler().tick(night(13));
      expect(await nightlyOps(stackId)).toHaveLength(2);
      expect(await alerts()).toHaveLength(1);
      await settle(stackId);
      expect(await alerts()).toEqual([]);

      // A switch turned off, or an application deleted, raises nothing.
      // The failed copy is made older than the retention period on the night that looks: its row has the worker's real
      // time, which that night's clock reads as expired only when the real time is before 23:00 UTC. The row is moved,
      // as the prune test below does, so the clean-up goes first at any hour of the day.
      const expired = new Date(night(14).getTime() - (DEFAULT_BACKUP_RETENTION_DAYS + 1) * DAY);
      await db()
        .update(appStackBackups)
        .set({ startedAt: expired, finishedAt: expired })
        .where(and(eq(appStackBackups.stackId, stackId), eq(appStackBackups.status, "failed")));
      // The clean-up of the failed copy goes first and holds the application: the night asks again once it is done.
      await scheduler().tick(night(14));
      await settle(stackId);
      await scheduler().tick(night(14));
      expect(await nightlyOps(stackId)).toHaveLength(3);
      h.sim.backupState.failNext("other");
      await settle(stackId);
      expect(await alerts()).toHaveLength(1);
      await off(stackId);
      expect(await alerts()).toEqual([]);
    });

    it("is not raised again by a switch turned off and on, for a backup that failed before it", async () => {
      const stackId = await running("riacceso");
      await on(stackId);
      await scheduler().tick(night(16));
      expect(await nightlyOps(stackId)).toHaveLength(1);
      h.sim.backupState.failNext("other");
      await settle(stackId);
      expect(await alerts()).toHaveLength(1);

      await off(stackId);
      expect(await alerts()).toEqual([]);
      await on(stackId);
      // The backup that failed is older than the switch: the owner turned it off for that.
      expect(await alerts()).toEqual([]);

      // A night of this life of the switch that fails raises it again.
      await scheduler().tick(night(17));
      if ((await nightlyOps(stackId)).length < 2) {
        // The clean-up of the failed copy goes first and holds the application: the night asks again once it is done.
        await settle(stackId);
        await scheduler().tick(night(17));
      }
      expect(await nightlyOps(stackId)).toHaveLength(2);
      h.sim.backupState.failNext("other");
      await settle(stackId);
      expect(await alerts()).toMatchObject([{ subject: stackId, details: { reason: "failed" } }]);
      await off(stackId);
    });

    it("keeps the unknown outcome of an operation as the alert it is, and adds nothing of its own", async () => {
      const stackId = await running("esito-ignoto");
      await on(stackId);
      await scheduler().tick(night(15));
      const [op] = await nightlyOps(stackId);
      try {
        // The outcome has been unknown for long enough to be an alert of its own.
        await db().update(operations).set({ status: "unknown", updatedAt: new Date(Date.now() - 3_600_000) }).where(eq(operations.id, op!.id));
        const res = await h.call(h.adminToken, "GET", "/v1/admin/alerts");
        const kinds = (res.body.data as Json[]).map((alert) => alert.kind);
        expect(kinds).toContain("operation_unknown");
        expect(kinds).not.toContain("app_backup_failed");
      } finally {
        await db().update(operations).set({ status: "failed" }).where(eq(operations.id, op!.id));
      }
      await off(stackId);
    });
  });

  describe("retention", () => {
    it("keeps a manual copy in its own slots: five nights of copies push none of them out, a fourth manual one still pushes the oldest", async () => {
      const stackId = await stopped("tante-notti");
      const manual: string[] = [];
      for (let n = 0; n < MANUAL_BACKUPS_KEPT; n += 1) {
        const res = await act(stackId, "backups");
        expect(res.status, res.raw).toBe(202);
        await settle(stackId);
        manual.push(((await rowsOf(stackId)).find((row) => row.kind === "manual" && !manual.includes(row.id)))!.id);
      }
      await on(stackId);
      // Five nights, each saved: more copies than a person's manual slots hold.
      for (let n = 0; n < 5; n += 1) {
        await scheduler().tick(night(20 + n));
        expect(await nightlyOps(stackId)).toHaveLength(n + 1);
        await settle(stackId);
      }
      expect((await rowsOf(stackId)).map((row) => row.kind).sort()).toEqual([...Array<string>(MANUAL_BACKUPS_KEPT).fill("manual"), ...Array<string>(5).fill("scheduled")]);

      // The next night saves it again and asks for no clean-up: nothing is past its time, no slot is over.
      await scheduler().tick(night(25));
      expect((await opsOf(stackId)).filter((op) => op.kind === "stack.prune")).toHaveLength(0);
      await settle(stackId);
      const rows = await rowsOf(stackId);
      expect(rows).toHaveLength(MANUAL_BACKUPS_KEPT + 6);
      expect(rows.every((row) => row.status === "succeeded")).toBe(true);

      // A fourth manual copy still takes the first one's slot, and only that: the copies of the nights stay.
      expect((await act(stackId, "backups")).status).toBe(202);
      await settle(stackId);
      await scheduler().tick(night(26));
      expect((await opsOf(stackId)).filter((op) => op.kind === "stack.prune")).toHaveLength(1);
      await settle(stackId);
      const left = await rowsOf(stackId);
      // The night's own backup waited for the clean-up, which holds the application, and is not asked again until the next night.
      expect(left.filter((row) => row.kind === "scheduled")).toHaveLength(6);
      expect(left.filter((row) => row.kind === "manual").map((row) => row.id)).not.toContain(manual[0]);
      expect(left.filter((row) => row.kind === "manual")).toHaveLength(MANUAL_BACKUPS_KEPT);
      await off(stackId);
    });

    it("removes the nightly copies of a deleted application with the retention period, together with its manual ones", async () => {
      const stackId = await stopped("addio-notturno");
      await on(stackId);
      await scheduler().tick(night(30));
      await settle(stackId);
      const manual = await act(stackId, "backups");
      expect(manual.status, manual.raw).toBe(202);
      await settle(stackId);
      const removed = await h.call(h.a.token, "DELETE", `${base(h.a)}/${stackId}`, { confirmName: "addio-notturno", destroyData: true }, idem());
      expect(removed.status, removed.raw).toBe(202);
      await settle(stackId);
      expect((await stackRow(stackId)).deletedAt).not.toBeNull();
      const rows = await rowsOf(stackId);
      const ids = rows.map((row) => row.id);
      expect(rows.map((row) => row.kind).sort()).toEqual(["manual", "scheduled"]);
      expect(h.sim.backupState.appStackSnapshots(stackId)).toHaveLength(2);
      const pruneOps = async () => (await opsOf(stackId)).filter((op) => op.kind === "stack.prune");

      // Three days old on the night that looks: they stay (the rows are moved: the worker reads the real clock).
      const recent = new Date(night(31).getTime() - 3 * DAY);
      await db().update(appStackBackups).set({ startedAt: recent, finishedAt: recent }).where(inArray(appStackBackups.id, ids));
      await scheduler().tick(night(31));
      expect(await pruneOps()).toHaveLength(0);
      expect(await rowsOf(stackId)).toHaveLength(2);

      // Twenty days old, by the clock of the night and by the worker's real one: both go, with their copies and snapshots.
      const old = new Date(Date.now() - 20 * DAY);
      await db().update(appStackBackups).set({ startedAt: old, finishedAt: old }).where(inArray(appStackBackups.id, ids));
      await scheduler().tick(night(32));
      expect(await pruneOps()).toHaveLength(1);
      await settle(stackId);
      expect(await rowsOf(stackId)).toHaveLength(0);
      expect(await db().select().from(appStackBackupCopies).where(inArray(appStackBackupCopies.backupId, ids))).toHaveLength(0);
      expect(h.sim.backupState.appStackSnapshots(stackId)).toHaveLength(0);
      // A deleted application is not saved by any night.
      expect(await nightlyOps(stackId)).toHaveLength(1);
    });
  });

  describe("the switch is read again when the night queues (issue #407)", () => {
    const due = (stackId: string) => ({ stackId, organizationId: h.a.orgId, status: "running" as const });
    const queueOf = () =>
      h.app.nestApp.get(AppStackNightlyBackupsService) as unknown as {
        queue(due: { stackId: string; organizationId: string; status: AppStackStatus }, runDay: string): Promise<string>;
      };
    const summaries = async (date: string) =>
      (await db().select().from(auditEvents).where(eq(auditEvents.action, "backups.app_nightly_run"))).filter((row) => (row.details as Json).date === date);

    it("an application switched off while the night asks its destination is not stopped, saved or recorded", async () => {
      const stackId = await running("spenta-nella-notte");
      await on(stackId);
      const original = h.sim.backups.bind(h.sim);
      let asked = 0;
      // The customer turns the switch off while the night checks the room at the destination, after the list was read.
      const spy = vi.spyOn(h.sim, "backups").mockImplementation(async (request) => {
        if ((request as { action?: string }).action === "test") {
          asked += 1;
          await off(stackId);
        }
        return original(request);
      });
      try {
        await scheduler().tick(night(60));
      } finally {
        spy.mockRestore();
      }
      expect(asked).toBeGreaterThan(0);
      expect(await nightlyOps(stackId)).toHaveLength(0);
      expect((await opsOf(stackId)).filter((op) => op.kind === "stack.backup")).toHaveLength(0);
      expect(await rowsOf(stackId)).toHaveLength(0);
      expect(await audits("app.stack.backup.scheduled", stackId)).toHaveLength(0);
      expect((await stackRow(stackId)).status).toBe("running");
      expect((await schedule(stackId)).body.data.enabled).toBe(false);
      expect(await skipOf(stackId)).toBeNull();
    });

    it("queues nothing for a switch that is off, or for an application the night has already marked", async () => {
      const stackId = await running("chiusa-in-coda");
      await on(stackId);
      const runDay = day(night(63));

      // Off: the list that named the application is stale.
      await off(stackId);
      expect(await queueOf().queue(due(stackId), runDay)).toBe("closed");
      expect(await opsOf(stackId).then((ops) => ops.filter((op) => op.kind === "stack.backup"))).toHaveLength(0);
      expect(await audits("app.stack.backup.scheduled", stackId)).toHaveLength(0);
      expect((await stackRow(stackId)).status).toBe("running");

      // On again, and another process has dealt with the day already: it is not queued a second time.
      await on(stackId);
      expect(await markAppStackBackupSchedule(db(), { stackId, runDay, skip: null })).toBe(true);
      expect(await queueOf().queue(due(stackId), runDay)).toBe("closed");
      expect(await nightlyOps(stackId)).toHaveLength(0);
      expect(await audits("app.stack.backup.scheduled", stackId)).toHaveLength(0);
      expect((await stackRow(stackId)).status).toBe("running");

      // Control: the next night, with the switch on, the same call queues it.
      expect(await queueOf().queue(due(stackId), day(night(64)))).toBe("queued");
      expect(await nightlyOps(stackId)).toHaveLength(1);
      expect(await audits("app.stack.backup.scheduled", stackId)).toHaveLength(1);
      await settle(stackId);
      await off(stackId);
    });

    it("a switch turned off after the backup is queued leaves that backup as it is", async () => {
      const stackId = await running("spenta-dopo");
      await on(stackId);
      await scheduler().tick(night(62));
      expect(await nightlyOps(stackId)).toHaveLength(1);
      await off(stackId);
      expect(await nightlyOps(stackId)).toHaveLength(1);
      expect(await audits("app.stack.backup.scheduled", stackId)).toHaveLength(1);
      expect(await settle(stackId)).toBe("running");
      expect(await rowsOf(stackId)).toMatchObject([{ kind: "scheduled", status: "succeeded" }]);
    });

    it("two processes that finish the night together write one summary row", async () => {
      const stackId = await running("riepilogo-doppio");
      // The sites' run of the night is over and nothing is due: the application is marked by hand, as the night would.
      await scheduler().tick(night(61));
      await on(stackId);
      const runDay = day(night(61));
      expect(await markAppStackBackupSchedule(db(), { stackId, runDay, skip: "no_data" })).toBe(true);
      expect(await summaries(runDay)).toHaveLength(0);

      // Two instances do not share the memory of the run day they have settled: as two API processes do not.
      const config = h.app.nestApp.get<ControlPlaneRuntimeConfig>(CONTROL_PLANE_CONFIG_TOKEN);
      const processes = [new AppStackNightlyBackupsService(h.dbClient, config, h.sim), new AppStackNightlyBackupsService(h.dbClient, config, h.sim)];
      await Promise.all(processes.map((phase) => phase.run()));

      const rows = await summaries(runDay);
      expect(rows).toHaveLength(1);
      expect(rows[0]!.details).toEqual({ date: runDay, queued: 0, skipped: 1, reasons: { no_data: 1 } });
      // A later pass of either adds nothing.
      await Promise.all(processes.map((phase) => phase.run()));
      expect(await summaries(runDay)).toHaveLength(1);
      await off(stackId);
    });
  });
});
