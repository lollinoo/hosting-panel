import { createHash } from "node:crypto";
import { APP_STACK_BACKUP_ACTIONS_PER_HOUR, APP_STACK_STATUSES, appStackScheduledBackupSkip, type AppStackStatus } from "@hosting-panel/contracts";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  AppStackRepositoryError,
  appendAuditEvent,
  appStackBackupSchedules,
  appStackNightlyBackupKey,
  appStackBackups,
  appStacks,
  backupPolicies,
  backupTargets,
  createAppStackTransactional,
  createAppTemplate,
  createDatabaseClient,
  enqueueAppStackBackupTransactional,
  eq,
  getAppStackBackupSchedule,
  getNightlyRunState,
  getPolicy,
  hasActiveAppStackBackupOperation,
  hasAppStackNightlySummary,
  hostAllocations,
  hosts,
  listAppStackBackupAlerts,
  listAppStackBackupCopies,
  listDueAppStackBackupSchedules,
  lockAppStackBackupSchedule,
  markAppStackBackupSchedule,
  newAppEntityId,
  operations,
  organizations,
  platformInstallations,
  setAppStackBackupSchedule,
  setAppStackVolumeStatusTransactional,
  setPolicyTargets,
  settleAppStackBackupAggregate,
  settleAppStackBackupCopy,
  sql,
  tallyAppStackNightlyRun,
  updateAppTemplate,
  users,
  type AppStackBackupWriteResult,
  type AppStackRow,
  type DatabaseClient,
  type EnqueueAppStackBackupInput,
  type HostingPanelDatabase,
  type NewAppStackRevision,
} from "../src/index.js";

// An application saved every night (ADR-0038 K12): the switch, the backup of the kind scheduled, the applications still
// due on a run day, and what the admin health reads.
const ORG = "org_ss_a";
const ORG_B = "org_ss_b";
const ALLOC: Record<string, string> = { [ORG]: "alloc_ss_a", [ORG_B]: "alloc_ss_b" };
const hex = (seed: string) => createHash("sha256").update(seed).digest("hex");
const LOCAL = `bkt_${"3".repeat(32)}`;
const SECOND = `bkt_${"4".repeat(32)}`; // a remote destination, next to the local one
const CUSTOMER = "usr_ss_customer";
const ADMIN = "usr_ss_admin";
const DAY = "2026-12-03";
const NEXT_DAY = "2026-12-04";

function revisionFor(stack: { id: string; organizationId: string; templateVersionId: string }): NewAppStackRevision {
  const revisionId = newAppEntityId("srev");
  const planHash = hex(revisionId);
  return {
    revisionId,
    templateVersionId: stack.templateVersionId,
    plan: {
      schemaVersion: 1,
      stackId: stack.id,
      organizationId: stack.organizationId,
      hostAllocationId: ALLOC[stack.organizationId]!,
      templateVersionId: stack.templateVersionId,
      revisionId,
      planHash,
      components: [{ key: "web", resources: { cpuMilli: 250, memoryBytes: "134217728" } }],
      volumes: [{ key: "data" }],
      ingress: [{ componentKey: "web", port: 8080 }],
    },
    planHash,
    componentKeys: ["web"],
    volumeKeys: ["data"],
    cpuMilli: 250,
    memoryBytes: 134217728,
    parameters: [{ parameterKey: "title", value: "Hello" }],
  };
}

describe("@hosting-panel/database — application backups every night", () => {
  let client: DatabaseClient;
  const db = (): HostingPanelDatabase => client.db;
  let counter = 0;
  let versionId = "";
  let policyId = "";

  async function installed(options: { org?: string; status?: AppStackStatus; name?: string } = {}): Promise<AppStackRow> {
    counter += 1;
    const org = options.org ?? ORG;
    const stackId = newAppEntityId("stk");
    const created = await createAppStackTransactional(db(), {
      stackId,
      organizationId: org,
      hostAllocationId: ALLOC[org]!,
      templateVersionId: versionId,
      name: options.name ?? `Nightly ${String(counter)}`,
      createdBy: null,
      idempotencyKey: `ss-create-${String(counter)}`,
      requestHash: hex(`create ${String(counter)}`),
      deploy: revisionFor({ id: stackId, organizationId: org, templateVersionId: versionId }),
    });
    await db().update(operations).set({ status: "succeeded" }).where(eq(operations.resourceId, stackId));
    await setAppStackVolumeStatusTransactional(db(), { organizationId: org, stackId, volumeKeys: ["data"], status: "present" });
    const [row] = await db()
      .update(appStacks)
      .set({
        status: options.status ?? "running",
        appliedRevisionId: created.stack.desiredRevisionId,
        appliedRoutesHash: hex("routes"),
        appliedAddressesHash: hex("addresses"),
      })
      .where(eq(appStacks.id, stackId))
      .returning();
    return row!;
  }

  function request(stack: AppStackRow, over: Partial<EnqueueAppStackBackupInput> = {}): Promise<AppStackBackupWriteResult> {
    counter += 1;
    return enqueueAppStackBackupTransactional(db(), {
      organizationId: stack.organizationId,
      stackId: stack.id,
      kind: "stack.backup",
      sourceBackupId: null,
      requestedByUserId: null,
      idempotencyKey: `ss-${String(counter)}`,
      requestHash: hex(`request ${String(counter)}`),
      limited: false,
      ...over,
    });
  }

  const scheduled = (stack: AppStackRow, over: Partial<EnqueueAppStackBackupInput> = {}) => request(stack, { backupKind: "scheduled", ...over });

  /**
   * Ends the backup and its operation, as a finished worker would, and leaves the application as it was. `partial` saves
   * the first destination and fails the other one, so the backup needs two destinations (`twoDestinations`).
   */
  async function finish(written: AppStackBackupWriteResult, outcome: "succeeded" | "failed" | "partial", stack: AppStackRow): Promise<void> {
    const copies = await listAppStackBackupCopies(db(), [written.backup.id]).then((m) => m.get(written.backup.id) ?? []);
    if (outcome === "partial") expect(copies).toHaveLength(2);
    for (const [index, copy] of copies.entries()) {
      await settleAppStackBackupCopy(
        db(),
        copy.id,
        outcome === "succeeded" || (outcome === "partial" && index === 0)
          ? { status: "succeeded", snapshotId: hex(copy.id), sizeBytes: 2048 }
          : { status: "failed", problem: "no_space" },
      );
    }
    await settleAppStackBackupAggregate(db(), written.backup.id);
    if (outcome === "partial") expect((await backupsOf(stack.id)).find((b) => b.id === written.backup.id)?.status).toBe("partial");
    await db().update(operations).set({ status: outcome === "failed" ? "failed" : "succeeded" }).where(eq(operations.id, written.operation.id));
    await db().update(appStacks).set({ status: stack.status }).where(eq(appStacks.id, stack.id));
  }

  const setRunDay = (day: string | null) =>
    db().update(backupPolicies).set({ lastNightlyRunOn: day }).where(eq(backupPolicies.id, policyId));
  /** The application's next backups go to two destinations, as an administrator's choice of two does. */
  const twoDestinations = () => setPolicyTargets(db(), policyId, [LOCAL, SECOND]);
  const enable = (stack: AppStackRow, enabled = true) =>
    setAppStackBackupSchedule(db(), { organizationId: stack.organizationId, stackId: stack.id, enabled, updatedBy: ADMIN });
  const backupsOf = async (stackId: string) => db().select().from(appStackBackups).where(eq(appStackBackups.stackId, stackId));

  beforeAll(async () => {
    client = createDatabaseClient({ mode: "pglite" });
    await client.migrate();
    await db().insert(platformInstallations).values({ id: "pin_ss", name: "Platform" });
    await db().insert(hosts).values({
      id: "hst_ss",
      platformInstallationId: "pin_ss",
      name: "ss-host",
      hostname: "panel.ss.example",
      ipv4Address: "10.0.0.72",
      totalCpuMilli: 4000,
      totalMemoryBytes: "4000000000",
      totalStorageBytes: "100000000000",
    });
    for (const org of [ORG, ORG_B]) {
      await db().insert(organizations).values({ id: org, platformInstallationId: "pin_ss", name: org, slug: org.replace(/_/g, "-") });
      await db().insert(hostAllocations).values({ id: ALLOC[org]!, hostId: "hst_ss", organizationId: org, status: "active" });
    }
    await db().insert(users).values([
      { id: CUSTOMER, email: "customer@ss.example.test", name: "Customer" },
      { id: ADMIN, email: "admin@ss.example.test", name: "Admin", platformRole: "infrastructure_admin" },
    ]);
    const template = await createAppTemplate(db(), {
      slug: "ss-alpha",
      name: "ss-alpha",
      description: null,
      category: "web",
      createdBy: null,
      firstVersion: { source: "source ss-alpha", specVersion: 1, compiledSchema: {}, specHash: hex("ss-alpha") },
    });
    await updateAppTemplate(db(), { templateId: template.template.id, enabled: true });
    versionId = template.version.id;
    await db().insert(backupTargets).values({ id: LOCAL, kind: "local", name: "Local" });
    await db().execute(sql`INSERT INTO backup_targets (id, kind, name, config_json, s3_location_key, s3_secret_ciphertext_base64,
        s3_secret_iv_base64, s3_secret_auth_tag_base64, s3_secret_key_version)
      SELECT ${SECOND}, 's3', 'Remote', c.cfg, hp_s3_location_key(c.cfg->>'endpoint', c.cfg->>'bucket', c.cfg->>'prefix'), 'c', 'i', 't', 'v1'
      FROM (SELECT jsonb_build_object('endpoint', 'https://s3.ss.example', 'region', 'r', 'bucket', 'b', 'prefix', 'p',
        'accessKeyId', 'A') AS cfg) c`);
    policyId = (await getPolicy(db(), "default_site")).id;
  }, 120_000);

  beforeEach(async () => {
    await setPolicyTargets(db(), policyId, [LOCAL]);
    await setRunDay(DAY);
    // Every test starts with no operation holding the host.
    await db().update(operations).set({ status: "succeeded" }).where(sql`${operations.status} IN ('queued', 'processing', 'accepted', 'reconciling', 'unknown')`);
  });

  afterAll(async () => {
    await client.close();
  });

  describe("a backup of the kind scheduled", () => {
    it("is a backup like the others, written for nobody, and the application stops and starts as for a manual one", async () => {
      const written = await scheduled(await installed());
      expect(written.backup).toMatchObject({ kind: "scheduled", status: "running", resumeAfter: true, operationId: written.operation.id });
      expect(written.operation).toMatchObject({ kind: "stack.backup", status: "queued", requestedByUserId: null });
      expect(written.stack.status).toBe("stopping");
    });

    it("saves a stopped application without a start", async () => {
      const stack = await installed({ status: "stopped" });
      const written = await scheduled(stack);
      expect(written.backup).toMatchObject({ kind: "scheduled", resumeAfter: false });
      expect(written.stack.status).toBe("stopped");
    });

    it("refuses every status the nightly phase leaves alone, and writes nothing", async () => {
      for (const status of APP_STACK_STATUSES) {
        // A deleted application has no row to ask about: it is not found.
        if (appStackScheduledBackupSkip(status) === null || status === "deleted") continue;
        const stack = await installed({ status });
        const before = await db().select().from(operations).where(eq(operations.resourceId, stack.id));
        const error = await scheduled(stack).then(
          () => null,
          (e: unknown) => e,
        );
        expect(error, status).toBeInstanceOf(Error);
        // Degraded and failed are saved by hand, never by the night: the phase says so with the same error.
        expect(error, status).toMatchObject({ code: "INVALID_TRANSITION", status });
        expect(error, status).toBeInstanceOf(AppStackRepositoryError);
        expect(await db().select().from(operations).where(eq(operations.resourceId, stack.id)), status).toHaveLength(before.length);
        expect(await backupsOf(stack.id), status).toEqual([]);
        expect((await db().select().from(appStacks).where(eq(appStacks.id, stack.id)))[0]!.status, status).toBe(status);
      }
    });

    it("a request that came twice, with the same key, is the same backup", async () => {
      const stack = await installed();
      const first = await scheduled(stack, { idempotencyKey: `app-backup:${stack.id}:${DAY}`, requestHash: hex("same") });
      const again = await scheduled(stack, { idempotencyKey: `app-backup:${stack.id}:${DAY}`, requestHash: hex("same") });
      expect(again.idempotentReplay).toBe(true);
      expect(again.backup.id).toBe(first.backup.id);
      expect(await backupsOf(stack.id)).toHaveLength(1);
    });

    it("is not counted by the hourly limit of the customers", async () => {
      const stack = await installed();
      const first = await scheduled(stack);
      await finish(first, "succeeded", stack);
      for (let i = 0; i < APP_STACK_BACKUP_ACTIONS_PER_HOUR; i += 1) {
        const written = await request(stack, { requestedByUserId: CUSTOMER, limited: true });
        await finish(written, "succeeded", stack);
      }
      await expect(request(stack, { requestedByUserId: CUSTOMER, limited: true })).rejects.toMatchObject({ code: "TOO_MANY" });
    });
  });

  describe("the switch", () => {
    it("is off for an application that has no row, and off for every application that exists", async () => {
      const stack = await installed();
      expect(await getAppStackBackupSchedule(db(), stack.id)).toEqual({ enabled: false, lastRunOn: null, lastSkip: null });
      expect(await db().select().from(appStackBackupSchedules).where(eq(appStackBackupSchedules.stackId, stack.id))).toEqual([]);
    });

    it("turned on takes the current run day as handled, so the first backup is the next night's", async () => {
      const stack = await installed();
      const on = await enable(stack);
      expect(on).toMatchObject({ changed: true, state: { enabled: true, lastRunOn: DAY, lastSkip: null } });
      const [row] = await db().select().from(appStackBackupSchedules).where(eq(appStackBackupSchedules.stackId, stack.id));
      expect(row).toMatchObject({ organizationId: ORG, enabled: true, updatedBy: ADMIN });
      expect(await listDueAppStackBackupSchedules(db(), { runDay: DAY, after: null, limit: 10 })).toEqual([]);
      expect((await listDueAppStackBackupSchedules(db(), { runDay: NEXT_DAY, after: null, limit: 10 })).map((r) => r.stackId)).toContain(stack.id);
    });

    it("turned on before any night ever ran leaves the application due on the first one", async () => {
      await setRunDay(null);
      const stack = await installed();
      expect(await enable(stack)).toMatchObject({ changed: true, state: { enabled: true, lastRunOn: null } });
      expect((await listDueAppStackBackupSchedules(db(), { runDay: DAY, after: null, limit: 50 })).map((r) => r.stackId)).toContain(stack.id);
    });

    it("says whether a write changed anything, so a repeat writes no audit row", async () => {
      const stack = await installed();
      expect((await enable(stack, false)).changed).toBe(false);
      expect((await enable(stack, true)).changed).toBe(true);
      expect((await enable(stack, true)).changed).toBe(false);
      expect((await enable(stack, false)).changed).toBe(true);
      expect(await getAppStackBackupSchedule(db(), stack.id)).toMatchObject({ enabled: false });
    });

    it("turned off forgets the last skip, and the application is no longer due", async () => {
      const stack = await installed();
      await enable(stack);
      await markAppStackBackupSchedule(db(), { stackId: stack.id, runDay: NEXT_DAY, skip: "no_space" });
      expect(await getAppStackBackupSchedule(db(), stack.id)).toEqual({ enabled: true, lastRunOn: NEXT_DAY, lastSkip: "no_space" });
      await enable(stack, false);
      expect(await getAppStackBackupSchedule(db(), stack.id)).toMatchObject({ enabled: false, lastSkip: null });
      expect((await listDueAppStackBackupSchedules(db(), { runDay: "2026-12-30", after: null, limit: 100 })).map((r) => r.stackId)).not.toContain(stack.id);
    });

    it("belongs to the organization of the application", async () => {
      const stack = await installed();
      await expect(setAppStackBackupSchedule(db(), { organizationId: ORG_B, stackId: stack.id, enabled: true, updatedBy: null })).rejects.toThrow();
    });

    it("is read for update by the night that queues, and an application with no row says null (issue #407)", async () => {
      const stack = await installed();
      const lock = (stackId: string) => db().transaction((tx) => lockAppStackBackupSchedule(tx, stackId));
      expect(await lock(stack.id)).toBeNull();
      await enable(stack);
      await markAppStackBackupSchedule(db(), { stackId: stack.id, runDay: NEXT_DAY, skip: "degraded" });
      expect(await lock(stack.id)).toEqual({ enabled: true, lastRunOn: NEXT_DAY, lastSkip: "degraded" });
      await enable(stack, false);
      expect(await lock(stack.id)).toMatchObject({ enabled: false });
    });
  });

  describe("the applications due on a night", () => {
    it("reads the run state of the sites with no lock: the run day, and whether a run is still going", async () => {
      await setRunDay(DAY);
      expect(await getNightlyRunState(db())).toMatchObject({ lastNightlyRunOn: DAY, nightlyRunStartedAt: null });
      await setRunDay(null);
      expect(await getNightlyRunState(db())).toMatchObject({ lastNightlyRunOn: null });
      await setRunDay(DAY);
    });

    it("lists the switched-on ones that the night has not handled, in id order, after a cursor", async () => {
      const stacks = [await installed(), await installed(), await installed(), await installed({ org: ORG_B })];
      for (const stack of stacks) await enable(stack);
      const off = await installed();
      await enable(off);
      await enable(off, false);
      const due = await listDueAppStackBackupSchedules(db(), { runDay: NEXT_DAY, after: null, limit: 1000 });
      const ids = due.map((r) => r.stackId);
      expect(ids).toEqual([...ids].sort());
      expect(ids).toEqual(expect.arrayContaining(stacks.map((s) => s.id)));
      expect(ids).not.toContain(off.id);
      expect(due.find((r) => r.stackId === stacks[3]!.id)).toMatchObject({ organizationId: ORG_B, status: "running" });
      const later = await listDueAppStackBackupSchedules(db(), { runDay: NEXT_DAY, after: ids[0]!, limit: 1000 });
      expect(later.map((r) => r.stackId)).toEqual(ids.slice(1));
      expect(await listDueAppStackBackupSchedules(db(), { runDay: NEXT_DAY, after: null, limit: 2 })).toHaveLength(2);
    });

    it("leaves out a night's handled application and a deleted one", async () => {
      const handled = await installed();
      const gone = await installed();
      await enable(handled);
      await enable(gone);
      await markAppStackBackupSchedule(db(), { stackId: handled.id, runDay: NEXT_DAY, skip: null });
      await db().update(appStacks).set({ status: "deleted", deletedAt: new Date() }).where(eq(appStacks.id, gone.id));
      const ids = (await listDueAppStackBackupSchedules(db(), { runDay: NEXT_DAY, after: null, limit: 1000 })).map((r) => r.stackId);
      expect(ids).not.toContain(handled.id);
      expect(ids).not.toContain(gone.id);
    });

    it("marks a night handled with the reason it was skipped, or none, and does nothing for a switched-off one", async () => {
      const stack = await installed();
      await enable(stack);
      await markAppStackBackupSchedule(db(), { stackId: stack.id, runDay: NEXT_DAY, skip: "degraded" });
      expect(await getAppStackBackupSchedule(db(), stack.id)).toEqual({ enabled: true, lastRunOn: NEXT_DAY, lastSkip: "degraded" });
      await markAppStackBackupSchedule(db(), { stackId: stack.id, runDay: "2026-12-05", skip: null });
      expect(await getAppStackBackupSchedule(db(), stack.id)).toEqual({ enabled: true, lastRunOn: "2026-12-05", lastSkip: null });
      await enable(stack, false);
      expect(await markAppStackBackupSchedule(db(), { stackId: stack.id, runDay: "2026-12-06", skip: null })).toBe(false);
      expect(await getAppStackBackupSchedule(db(), stack.id)).toMatchObject({ lastRunOn: "2026-12-05" });
    });
  });

  describe("what a night did", () => {
    it("names the key of a stack's backup on a night, once", () => {
      expect(appStackNightlyBackupKey("stk_one", DAY)).toBe(`app-backup:stk_one:${DAY}`);
    });

    it("counts the backups the night queued and the applications it skipped, by reason, for that night alone", async () => {
      const [queuedOne, queuedTwo, noSpace, degraded, other, offNow] = [
        await installed(),
        await installed(),
        await installed(),
        await installed(),
        await installed(),
        await installed(),
      ];
      for (const stack of [queuedOne, queuedTwo, noSpace, degraded, other, offNow]) await enable(stack);
      const before = await tallyAppStackNightlyRun(db(), "2026-12-20");
      for (const stack of [queuedOne, queuedTwo]) {
        const written = await scheduled(stack, { idempotencyKey: appStackNightlyBackupKey(stack.id, "2026-12-20") });
        await finish(written, "succeeded", stack);
        await markAppStackBackupSchedule(db(), { stackId: stack.id, runDay: "2026-12-20", skip: null });
      }
      await markAppStackBackupSchedule(db(), { stackId: noSpace.id, runDay: "2026-12-20", skip: "no_space" });
      await markAppStackBackupSchedule(db(), { stackId: degraded.id, runDay: "2026-12-20", skip: "degraded" });
      await markAppStackBackupSchedule(db(), { stackId: other.id, runDay: "2026-12-19", skip: "degraded" });
      await markAppStackBackupSchedule(db(), { stackId: offNow.id, runDay: "2026-12-20", skip: "failed" });
      await enable(offNow, false);
      // A backup made by hand the same day is not the night's.
      await request(await installed(), { idempotencyKey: "ss-by-hand-20" });

      const after = await tallyAppStackNightlyRun(db(), "2026-12-20");
      expect(after.queued - before.queued).toBe(2);
      expect(after.skipped - before.skipped).toBe(2);
      expect((after.reasons.no_space ?? 0) - (before.reasons.no_space ?? 0)).toBe(1);
      expect((after.reasons.degraded ?? 0) - (before.reasons.degraded ?? 0)).toBe(1);
      expect(after.reasons.failed ?? 0).toBe(before.reasons.failed ?? 0);
    });

    it("says whether the night already has its record", async () => {
      expect(await hasAppStackNightlySummary(db(), "2026-12-21")).toBe(false);
      await appendAuditEvent(db(), {
        actorId: null,
        actorType: "system",
        organizationId: null,
        action: "backups.app_nightly_run",
        targetType: "backups",
        targetId: null,
        details: { date: "2026-12-21", queued: 0, skipped: 1, reasons: { no_space: 1 } },
      });
      expect(await hasAppStackNightlySummary(db(), "2026-12-21")).toBe(true);
      expect(await hasAppStackNightlySummary(db(), "2026-12-22")).toBe(false);
    });
  });

  describe("one backup or restore at a time on the host", () => {
    it("is told by any backup or restore that is waiting or running, and by no prune", async () => {
      expect(await hasActiveAppStackBackupOperation(db())).toBe(false);
      const stack = await installed();
      const written = await scheduled(stack);
      expect(await hasActiveAppStackBackupOperation(db())).toBe(true);
      await finish(written, "succeeded", stack);
      expect(await hasActiveAppStackBackupOperation(db())).toBe(false);
      await db().update(operations).set({ status: "processing" }).where(eq(operations.id, written.operation.id));
      expect(await hasActiveAppStackBackupOperation(db())).toBe(true);
      await db().update(operations).set({ kind: "stack.prune" }).where(eq(operations.id, written.operation.id));
      expect(await hasActiveAppStackBackupOperation(db())).toBe(false);
    });
  });

  describe("what the admin health reads", () => {
    const alertFor = async (stackId: string) => (await listAppStackBackupAlerts(db())).find((a) => a.stackId === stackId);

    it("raises for the newest scheduled backup that failed, and clears at the next one that succeeded", async () => {
      const stack = await installed({ name: "Storage" });
      await enable(stack);
      expect(await alertFor(stack.id)).toBeUndefined();

      const bad = await scheduled(stack);
      await finish(bad, "failed", stack);
      const raised = await alertFor(stack.id);
      expect(raised).toMatchObject({ stackId: stack.id, stackName: "Storage", organizationName: ORG, reason: "failed" });
      expect(raised?.at).toBeInstanceOf(Date);

      const better = await scheduled(stack);
      // A backup that has not ended yet leaves the alert as it was.
      expect(await alertFor(stack.id)).toMatchObject({ reason: "failed" });
      await finish(better, "succeeded", stack);
      expect(await alertFor(stack.id)).toBeUndefined();
    });

    it("raises, with the reason partial, for a newest scheduled backup that reached one destination and not the other, and clears at the next one that succeeded", async () => {
      await twoDestinations();
      const stack = await installed({ name: "Meta" });
      await enable(stack);
      expect(await alertFor(stack.id)).toBeUndefined();

      const half = await scheduled(stack);
      // A backup that has not ended yet says nothing.
      expect(await alertFor(stack.id)).toBeUndefined();
      await finish(half, "partial", stack);
      const raised = await alertFor(stack.id);
      expect(raised).toMatchObject({ stackId: stack.id, stackName: "Meta", organizationName: ORG, reason: "partial" });
      expect(raised?.at).toBeInstanceOf(Date);

      const better = await scheduled(stack);
      // The night that follows has not ended: the alert stays as it was.
      expect(await alertFor(stack.id)).toMatchObject({ reason: "partial" });
      await finish(better, "succeeded", stack);
      expect(await alertFor(stack.id)).toBeUndefined();
    });

    it("keeps the alert across a failed night and a partial one, and only a night that succeeded clears it", async () => {
      await twoDestinations();
      const stack = await installed({ name: "Alternata" });
      await enable(stack);
      await finish(await scheduled(stack), "failed", stack);
      expect(await alertFor(stack.id)).toMatchObject({ reason: "failed" });

      // A night that saved to one destination is better than none, and still not a good night: the alert stays.
      await finish(await scheduled(stack), "partial", stack);
      expect(await alertFor(stack.id)).toMatchObject({ reason: "partial" });

      await finish(await scheduled(stack), "failed", stack);
      expect(await alertFor(stack.id)).toMatchObject({ reason: "failed" });
      await finish(await scheduled(stack), "partial", stack);
      expect(await alertFor(stack.id)).toMatchObject({ reason: "partial" });
      await finish(await scheduled(stack), "succeeded", stack);
      expect(await alertFor(stack.id)).toBeUndefined();
    });

    it("lets the later of a partial night and a skipped one name the reason", async () => {
      await twoDestinations();
      const stack = await installed({ name: "Contesa" });
      await enable(stack);
      await finish(await scheduled(stack), "partial", stack);
      expect(await alertFor(stack.id)).toMatchObject({ reason: "partial" });
      await new Promise((resolve) => setTimeout(resolve, 5));
      await markAppStackBackupSchedule(db(), { stackId: stack.id, runDay: NEXT_DAY, skip: "no_space" });
      expect(await alertFor(stack.id)).toMatchObject({ reason: "no_space" });
      // A night that saves the application ends both.
      await markAppStackBackupSchedule(db(), { stackId: stack.id, runDay: "2026-12-05", skip: null });
      await finish(await scheduled(stack), "succeeded", stack);
      expect(await alertFor(stack.id)).toBeUndefined();
    });

    it("ignores a partial backup that started before the switch was turned on, and one made by hand", async () => {
      await twoDestinations();
      const stack = await installed({ name: "Riacceso mezzo" });
      await enable(stack);
      await finish(await scheduled(stack), "partial", stack);
      expect(await alertFor(stack.id)).toMatchObject({ reason: "partial" });

      await enable(stack, false);
      expect(await alertFor(stack.id)).toBeUndefined();
      await new Promise((resolve) => setTimeout(resolve, 5));
      await enable(stack);
      // The half night is older than the switch: it is not a night of this life of the switch.
      expect(await alertFor(stack.id)).toBeUndefined();

      const manual = await installed();
      await enable(manual);
      await finish(await request(manual), "partial", manual);
      expect(await alertFor(manual.id)).toBeUndefined();

      // A partial night of the switch's new life raises it.
      await finish(await scheduled(stack), "partial", stack);
      expect(await alertFor(stack.id)).toMatchObject({ reason: "partial" });
    });

    it("raises for a night skipped for lack of space or of a destination, and for no other skip", async () => {
      const stack = await installed();
      await enable(stack);
      for (const skip of ["operation_in_progress", "degraded", "failed", "unknown", "no_data", "not_ready"] as const) {
        await markAppStackBackupSchedule(db(), { stackId: stack.id, runDay: NEXT_DAY, skip });
        expect(await alertFor(stack.id), skip).toBeUndefined();
      }
      await markAppStackBackupSchedule(db(), { stackId: stack.id, runDay: NEXT_DAY, skip: "no_space" });
      expect(await alertFor(stack.id)).toMatchObject({ reason: "no_space" });
      await markAppStackBackupSchedule(db(), { stackId: stack.id, runDay: "2026-12-05", skip: null });
      expect(await alertFor(stack.id)).toBeUndefined();
      // No destination of its own can be used (ADR-0038 K14): the administrator is told, until a night saves it.
      await markAppStackBackupSchedule(db(), { stackId: stack.id, runDay: "2026-12-06", skip: "no_destination" });
      expect(await alertFor(stack.id)).toMatchObject({ stackId: stack.id, reason: "no_destination" });
      expect((await alertFor(stack.id))?.at).toBeInstanceOf(Date);
      await markAppStackBackupSchedule(db(), { stackId: stack.id, runDay: "2026-12-07", skip: "not_ready" });
      expect(await alertFor(stack.id)).toBeUndefined();
      await markAppStackBackupSchedule(db(), { stackId: stack.id, runDay: "2026-12-08", skip: "no_destination" });
      expect(await alertFor(stack.id)).toMatchObject({ reason: "no_destination" });
      await markAppStackBackupSchedule(db(), { stackId: stack.id, runDay: "2026-12-09", skip: null });
      expect(await alertFor(stack.id)).toBeUndefined();
    });

    it("says nothing for an application that is switched off, deleted, or whose failed backup was made by hand", async () => {
      const off = await installed();
      await enable(off);
      const offBad = await scheduled(off);
      await finish(offBad, "failed", off);
      expect(await alertFor(off.id)).toMatchObject({ reason: "failed" });
      await enable(off, false);
      expect(await alertFor(off.id)).toBeUndefined();

      const manual = await installed();
      await enable(manual);
      await finish(await request(manual), "failed", manual);
      expect(await alertFor(manual.id)).toBeUndefined();

      const gone = await installed();
      await enable(gone);
      await finish(await scheduled(gone), "failed", gone);
      await db().update(appStacks).set({ status: "deleted", deletedAt: new Date() }).where(eq(appStacks.id, gone.id));
      expect(await alertFor(gone.id)).toBeUndefined();
    });

    it("does not raise again, when the switch is turned on again, the alert of a backup that failed before", async () => {
      const stack = await installed({ name: "Riacceso" });
      await enable(stack);
      await finish(await scheduled(stack), "failed", stack);
      expect(await alertFor(stack.id)).toMatchObject({ reason: "failed" });

      await enable(stack, false);
      expect(await alertFor(stack.id)).toBeUndefined();
      await new Promise((resolve) => setTimeout(resolve, 5));
      await enable(stack);
      // The failed backup is older than the switch: it is what the owner turned the switch off for, not a new night.
      expect(await alertFor(stack.id)).toBeUndefined();

      // A backup the switch's new life made, and that failed, raises it.
      await finish(await scheduled(stack), "failed", stack);
      expect(await alertFor(stack.id)).toMatchObject({ reason: "failed" });
    });

    it("sets the moment of the switch each time it goes from off to on, and a repeat leaves it where it is", async () => {
      const stack = await installed();
      const enabledAt = async () => (await db().select().from(appStackBackupSchedules).where(eq(appStackBackupSchedules.stackId, stack.id)))[0]!.enabledAt;
      await enable(stack, false);
      expect(await enabledAt()).toBeNull();
      await enable(stack);
      const first = await enabledAt();
      expect(first).toBeInstanceOf(Date);
      await new Promise((resolve) => setTimeout(resolve, 5));
      await enable(stack);
      expect(await enabledAt()).toEqual(first);
      await enable(stack, false);
      expect(await enabledAt()).toEqual(first);
      await new Promise((resolve) => setTimeout(resolve, 5));
      await enable(stack);
      expect((await enabledAt())!.getTime()).toBeGreaterThan(first!.getTime());
    });
  });
});
