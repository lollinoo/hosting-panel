import { createHash, randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  APP_STACK_TASK_STEPS,
  ApprovedStackPlanSchema,
  type AppStackOperationKind,
  type AppStackPlanComponentV1,
  type ApprovedStackPlan,
  type OperationKind,
  appStackBackupOperationSteps,
  appStackLockKey,
  appStackTaskQueueKey,
} from "@hosting-panel/contracts";
import {
  BREAK_GLASS_UNLOCK_TEXT,
  addAppStackDomainsTransactional,
  appStackBackupCopies,
  appStackBackups,
  appStackDeployments,
  appStackTaskRuns,
  appStacks,
  and,
  auditEvents,
  createAppStackTransactional,
  createAppTemplate,
  createDatabaseClient,
  enqueueAppStackOperationTransactional,
  enqueueOperationTransactional,
  eq,
  getSiteWordpressState,
  hostAllocations,
  hosts,
  insertLocalTarget,
  insertPanelBackupCopies,
  markSiteRestoreRunning,
  newAppEntityId,
  operations,
  operationSteps,
  organizations,
  outboxEvents,
  panelBackupCopies,
  platformInstallations,
  repairOrphanedAppStackStatusesTransactional,
  resourceQuotas,
  siteBackupCopies,
  siteBackups,
  sites,
  transitionOperation,
  unlockOperationBreakGlassTransactional,
  updateAppStackDeploymentTransactional,
  updateAppTemplate,
  type AppStackWriteResult,
  type DatabaseClient,
  type NewAppStackRevision,
} from "@hosting-panel/database";
import type { DockerExecutorPort } from "@hosting-panel/executor-contracts";
import type { HostAgentPort } from "@hosting-panel/host-agent-contracts";
import { computeAppStackPlanHash } from "@hosting-panel/hosting-domain";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { AppStackRuntime } from "../src/app-stacks/app-stack-runtime.js";
import { describeBreakGlassUnlock, runBreakGlassUnlock } from "../src/cli/break-glass.js";
import { PANEL_BACKUP_STEPS } from "../src/backups/panel-backup-applier.js";
import { UNLOCK_SETTLERS, settleUnlockedOperationResource } from "../src/runtime/operation-unlock-settle.js";
import { OutboxWorkerService } from "../src/runtime/outbox-worker.service.js";
import type { SiteProvisioner } from "../src/runtime/site-provisioner.js";
import type { SiteDomainsApplier } from "../src/sites/site-domains-applier.js";
import type { SiteFilesApplier } from "../src/sites/site-files-applier.js";
import { siteRetryChecks } from "../src/sites/site-retry.js";
import { SITE_WORDPRESS_UPDATE_STEPS } from "../src/sites/site-wordpress-applier.js";
import { SITE_WORDPRESS_IMPORT_STEPS } from "../src/sites/site-wordpress-import-applier.js";
import type { ControlPlaneRuntimeConfig } from "../src/tokens.js";
import { FakeStackExecutor } from "./support/fake-stack-executor.js";

// Issue #201 (FEAT-31): the break-glass unlock closes an operation as the worker's own give-up closing does, and writes
// the resource of its kind with it, in one transaction. One scenario per group of kinds; the executor is never reached.

const ORG = "org_bg201";
const ALLOC = "alloc_bg201";
const QUOTA = "quota_bg201";
const NGINX = `nginxinc/nginx-unprivileged@sha256:${"a".repeat(64)}`;
const START = Date.UTC(2026, 11, 3, 12);
const REASON = "checked by hand";
const hex = (seed: string) => createHash("sha256").update(seed).digest("hex");

function component(key: string): AppStackPlanComponentV1 {
  return {
    key,
    image: NGINX,
    runAsUser: null,
    argv: null,
    environment: [],
    secretFiles: [],
    resources: { cpuMilli: 250, memoryBytes: "134217728" },
    expose: [8080],
    dependsOn: [],
    volumes: [],
    healthcheck: { kind: "tcp", port: 8080, intervalSeconds: 10, timeoutSeconds: 3 },
  };
}

describe("the break-glass unlock settles the resource of its operation (issue #201)", () => {
  let dbClient: DatabaseClient;
  let versionId = "";
  let localTargetId = "";
  let n = 0;
  let fake: ReturnType<typeof FakeStackExecutor.create>;
  let clock: { now(): number; sleep(ms: number): Promise<void> };
  /** Every call that reached the executor from the worker passes below: must stay empty. */
  const reached: string[] = [];
  const config: ControlPlaneRuntimeConfig = {
    oidcIssuer: "https://issuer.local",
    oidcAudience: "hosting-panel-api",
    enableDevOidc: true,
    runtimeBackend: "local-simulator",
    secretsMasterKey: randomBytes(32),
    jwtSigningKeyPem: null,
    autoProcessOutbox: false,
  };
  const db = () => dbClient.db;

  // ---- fixtures ---------------------------------------------------------------------------------------------------

  function revision(stackId: string): NewAppStackRevision {
    const revisionId = newAppEntityId("srev");
    const components = [component("web")];
    const base = {
      schemaVersion: 1 as const,
      stackId,
      organizationId: ORG,
      hostAllocationId: ALLOC,
      templateVersionId: versionId,
      revisionId,
      components,
      volumes: [],
      ingress: [{ componentKey: "web", port: 8080 }],
    };
    const plan: ApprovedStackPlan = { ...base, planHash: computeAppStackPlanHash(base) };
    expect(ApprovedStackPlanSchema.safeParse(plan).success).toBe(true);
    return {
      revisionId,
      templateVersionId: versionId,
      plan,
      planHash: plan.planHash,
      componentKeys: ["web"],
      volumeKeys: [],
      cpuMilli: 250,
      memoryBytes: 134217728,
      parameters: [],
    };
  }

  async function createStack() {
    n += 1;
    const stackId = newAppEntityId("stk");
    const write = await createAppStackTransactional(db(), {
      stackId,
      organizationId: ORG,
      hostAllocationId: ALLOC,
      templateVersionId: versionId,
      name: `Stack ${String(n)}`,
      createdBy: null,
      idempotencyKey: `bg201-${String(n)}`,
      requestHash: hex(`create ${String(n)}`),
      deploy: revision(stackId),
    });
    await addAppStackDomainsTransactional(db(), {
      organizationId: ORG,
      stackId,
      entries: [{ hostname: `bg201-${String(n)}.example.test`, componentKey: "web", internalPort: 8080 }],
    });
    return { stackId, write };
  }

  function enqueueStack(stackId: string, kind: AppStackOperationKind, componentKey?: string) {
    n += 1;
    return enqueueAppStackOperationTransactional(db(), {
      organizationId: ORG,
      stackId,
      kind,
      requestedByUserId: null,
      idempotencyKey: `bg201-${String(n)}`,
      requestHash: hex(`enqueue ${String(n)}`),
      revision: null,
      destroyData: false,
      ...(componentKey === undefined ? {} : { componentKey }),
    });
  }

  /** What the worker does: processing, the handler, and on OPERATION_AMBIGUOUS the operation parked unknown. */
  async function applyStack(write: AppStackWriteResult, componentKey?: string): Promise<string | undefined> {
    const op = write.operation!;
    await transitionOperation(db(), op.id, "processing");
    try {
      await new AppStackRuntime(dbClient, fake, config, clock).apply(op, {
        operationId: op.id,
        stackId: write.stack.id,
        deploymentId: write.deployment!.id,
        revisionId: write.deployment!.revisionId,
        ...(componentKey === undefined ? {} : { componentKey }),
      });
      return undefined;
    } catch (err) {
      const code = (err as { code?: string }).code;
      if (code === "OPERATION_AMBIGUOUS") await transitionOperation(db(), op.id, "unknown");
      return code;
    }
  }

  async function parkedStack(write: AppStackWriteResult, componentKey?: string): Promise<void> {
    expect(await applyStack(write, componentKey)).toBe("OPERATION_AMBIGUOUS");
    expect((await opOf(write.operation!.id)).status).toBe("unknown");
    fake.calls.length = 0;
  }

  /**
   * An operation of any other kind, parked unknown as the worker leaves one whose outcome it could not read: `running`
   * is the step it was in (the first by default), the others are still pending.
   */
  async function parkedOperation(
    kind: OperationKind,
    resourceType: "site" | "service" | "host" | "stack",
    resourceId: string,
    lockKey: string,
    options: {
      readonly steps?: readonly { readonly key: string; readonly label: string }[];
      readonly payload?: Record<string, unknown>;
      readonly running?: string;
    } = {},
  ) {
    n += 1;
    const steps = options.steps ?? [
      { key: "first", label: "First step" },
      { key: "second", label: "Second step" },
    ];
    const enqueued = await enqueueOperationTransactional(db(), {
      organizationId: ORG,
      kind,
      resourceType,
      resourceId,
      lockKey,
      idempotencyKey: `bg201-op-${String(n)}`,
      outboxPayload: options.payload ?? {},
      steps,
    });
    const id = enqueued.operation.id;
    await transitionOperation(db(), id, "processing");
    const running = options.running ?? steps[0]!.key;
    await db().update(operationSteps).set({ status: "running" }).where(and(eq(operationSteps.operationId, id), eq(operationSteps.key, running)));
    await transitionOperation(db(), id, "unknown", { errorCode: "OPERATION_AMBIGUOUS", errorMessage: "The executor did not answer." });
    return id;
  }

  /** A copy of a site backup, still running (or as `status` says). */
  async function siteCopy(backupId: string, jobId: string, status: "running" | "succeeded" = "running") {
    await db().insert(siteBackupCopies).values({
      id: `bkc_bg201_${randomBytes(6).toString("hex")}`,
      backupId,
      targetId: localTargetId,
      priority: 1,
      required: true,
      jobId,
      status,
      ...(status === "succeeded" ? { snapshotId: "snap_bg201", sizeBytes: 1024, finishedAt: new Date() } : {}),
    });
  }

  const setStep = (opId: string, key: string, status: "succeeded" | "running") =>
    db().update(operationSteps).set({ status }).where(and(eq(operationSteps.operationId, opId), eq(operationSteps.key, key)));

  async function newSite(status: "deploying" | "ready" | "degraded" = "deploying") {
    n += 1;
    const id = `sit_bg201_${String(n)}`;
    await db().insert(sites).values({
      id,
      organizationId: ORG,
      hostAllocationId: ALLOC,
      name: `Site ${String(n)}`,
      slug: `bg201-site-${String(n)}`,
      status,
      siteType: "wordpress",
    });
    return id;
  }

  async function newBackup(siteId: string, operationId: string, patch: Partial<typeof siteBackups.$inferInsert> = {}) {
    const id = `bkp_bg201_${randomBytes(6).toString("hex")}`;
    await db().insert(siteBackups).values({ id, siteId, kind: "manual", status: "running", operationId, ...patch });
    return id;
  }

  // ---- readers ----------------------------------------------------------------------------------------------------

  const opOf = async (id: string) => (await db().select().from(operations).where(eq(operations.id, id)))[0]!;
  const stepsOf = async (id: string) =>
    (await db().select().from(operationSteps).where(eq(operationSteps.operationId, id))).sort((a, b) => a.key.localeCompare(b.key));
  const stackOf = async (id: string) => (await db().select().from(appStacks).where(eq(appStacks.id, id)))[0]!;
  const deploymentOf = async (id: string) => (await db().select().from(appStackDeployments).where(eq(appStackDeployments.id, id)))[0]!;
  const siteOf = async (id: string) => (await db().select().from(sites).where(eq(sites.id, id)))[0]!;
  const backupOf = async (id: string) => (await db().select().from(siteBackups).where(eq(siteBackups.id, id)))[0]!;
  const copiesOf = async (backupId: string) => db().select().from(siteBackupCopies).where(eq(siteBackupCopies.backupId, backupId));
  const stateOf = async (siteId: string) => await getSiteWordpressState(db(), { organizationId: ORG, siteId });
  const stepStatuses = async (opId: string) => Object.fromEntries((await stepsOf(opId)).map((step) => [step.key, step.status]));
  const auditsOf = async (action: string, opId: string) =>
    (await db().select().from(auditEvents).where(eq(auditEvents.action, action))).filter(
      (row) => (row.details as { operationId?: string } | null)?.operationId === opId,
    );
  const unlockAudits = async (opId: string) =>
    db()
      .select()
      .from(auditEvents)
      .where(and(eq(auditEvents.action, "breakglass.operation.unlock"), eq(auditEvents.targetId, opId)));
  const unlock = (operationId: string) => runBreakGlassUnlock({ dbClient, operationId, reason: REASON });

  /** The one text and code every unlocked operation carries, and the one audit row. */
  async function expectClosedByHand(opId: string) {
    expect(await opOf(opId)).toMatchObject({
      status: "failed",
      errorCode: "OPERATION_AMBIGUOUS",
      errorMessage: BREAK_GLASS_UNLOCK_TEXT,
    });
    for (const step of await stepsOf(opId)) {
      expect(["succeeded", "failed", "skipped", "cancelled"]).toContain(step.status);
    }
    expect(await unlockAudits(opId)).toHaveLength(1);
  }

  /** The executor behind the worker: every call that reaches it is recorded and refused. */
  function silentExecutor(): DockerExecutorPort {
    return new Proxy(fake, {
      get(target, prop) {
        const value: unknown = Reflect.get(target, prop, target);
        if (typeof value !== "function") return value;
        return () => {
          reached.push(String(prop));
          throw new Error("the executor was reached after a break-glass unlock");
        };
      },
    }) as unknown as DockerExecutorPort;
  }

  function worker(): OutboxWorkerService {
    const port = silentExecutor();
    return new OutboxWorkerService(
      dbClient,
      port,
      {} as unknown as HostAgentPort,
      config,
      {} as unknown as SiteProvisioner,
      {} as unknown as SiteDomainsApplier,
      {} as unknown as SiteFilesApplier,
      undefined,
      undefined,
      undefined,
      new AppStackRuntime(dbClient, port, config, clock),
    );
  }

  /** A database of its own with one organisation, one host, one quota, one template and the local backup target. */
  async function useWorld(): Promise<void> {
    dbClient = createDatabaseClient({ mode: "pglite" });
    await dbClient.migrate();
    await db().insert(platformInstallations).values({ id: "pin_bg201", name: "Platform" });
    await db().insert(hosts).values({
      id: "hst_bg201",
      platformInstallationId: "pin_bg201",
      name: "bg201-host",
      hostname: "panel.bg201.example",
      ipv4Address: "10.0.1.201",
      totalCpuMilli: 4000,
      totalMemoryBytes: "4000000000",
      totalStorageBytes: "100000000000",
    });
    await db().insert(organizations).values({ id: ORG, platformInstallationId: "pin_bg201", name: ORG, slug: "org-bg201" });
    await db().insert(hostAllocations).values({ id: ALLOC, hostId: "hst_bg201", organizationId: ORG, status: "active" });
    await db().insert(resourceQuotas).values({
      id: QUOTA,
      organizationId: ORG,
      hostAllocationId: ALLOC,
      maxSites: 10,
      maxServices: 1000,
      maxCpuMilli: 1_000_000,
      maxMemoryBytes: "1000000000000",
      maxStorageBytes: "1000000000000",
    });
    const template = await createAppTemplate(db(), {
      slug: "bg201-demo",
      name: "bg201-demo",
      description: null,
      category: "web",
      createdBy: null,
      firstVersion: { source: "source bg201", specVersion: 1, compiledSchema: {}, specHash: hex("bg201") },
    });
    await updateAppTemplate(db(), { templateId: template.template.id, enabled: true });
    versionId = template.version.id;
    localTargetId = (await insertLocalTarget(db(), { name: "This server", customerSelectable: true, actorId: null })).id;
  }

  /** What every group of tests below needs: its own database, a fresh fake executor and clock for each test. */
  function inItsOwnWorld(): void {
    beforeAll(useWorld, 120_000);
    afterAll(async () => {
      await dbClient.close();
    });
    beforeEach(() => {
      fake = FakeStackExecutor.create();
      reached.length = 0;
      let t = START;
      clock = {
        now: () => t,
        sleep: async (ms) => {
          t += ms;
        },
      };
    });
  }

  describe("one scenario per group of kinds", () => {
    inItsOwnWorld();

    it("a stack deploy becomes unknown, its deployment failed with OPERATION_AMBIGUOUS, and the lock is free", async () => {
      const { stackId, write } = await createStack();
      fake.failNext("createAppStackComponents", "ambiguous");
      await parkedStack(write);
      // As the worker parked it: the deployment is as the operation left it, not closed.
      expect(await deploymentOf(write.deployment!.id)).toMatchObject({ status: "unknown" });

      const result = await unlock(write.operation!.id);

      expect(result.operation.status).toBe("failed");
      await expectClosedByHand(write.operation!.id);
      expect(await deploymentOf(write.deployment!.id)).toMatchObject({ status: "failed", problem: "OPERATION_AMBIGUOUS" });
      expect((await stackOf(stackId)).status).toBe("unknown");
      // What the unlock did to the application is not known: nothing is undone and nothing is sent.
      expect(fake.calls).toEqual([]);
      // The lock is free and an unknown application allows every action.
      expect((await enqueueStack(stackId, "stack.start")).operation).toMatchObject({ status: "queued" });
    });

    it("a stack delete becomes delete_failed: it is not deleted, and Delete is the way on", async () => {
      const { stackId, write } = await createStack();
      expect(await applyStack(write)).toBeUndefined();
      expect((await stackOf(stackId)).status).toBe("running");
      fake.calls.length = 0;
      const del = await enqueueStack(stackId, "stack.delete");
      fake.failNext("removeAppStack", "ambiguous");
      await parkedStack(del);
      expect((await stackOf(stackId)).status).toBe("deleting");

      await unlock(del.operation!.id);

      await expectClosedByHand(del.operation!.id);
      expect(await stackOf(stackId)).toMatchObject({ status: "delete_failed", deletedAt: null, resourceQuotaId: QUOTA });
      expect(await deploymentOf(del.deployment!.id)).toMatchObject({ status: "failed", problem: "OPERATION_AMBIGUOUS" });
      expect(fake.calls).toEqual([]);
      await expect(enqueueStack(stackId, "stack.start")).rejects.toMatchObject({ code: "INVALID_TRANSITION" });
      expect((await enqueueStack(stackId, "stack.delete")).operation).toMatchObject({ status: "queued" });
    });

    it("a stack recreation becomes unknown like any stack action: nothing is sent, the revision is untouched, and the lock is free (#352)", async () => {
      const { stackId, write } = await createStack();
      expect(await applyStack(write)).toBeUndefined();
      const applied = (await stackOf(stackId)).appliedRevisionId;
      expect(applied).not.toBeNull();
      fake.calls.length = 0;
      const recreate = await enqueueStack(stackId, "stack.recreate_component", "web");
      expect((await stackOf(stackId)).status).toBe("updating");
      fake.failNext("createAppStackComponents", "ambiguous");
      await parkedStack(recreate, "web");

      await unlock(recreate.operation!.id);

      await expectClosedByHand(recreate.operation!.id);
      expect(await deploymentOf(recreate.deployment!.id)).toMatchObject({ status: "failed", problem: "OPERATION_AMBIGUOUS" });
      expect(await stackOf(stackId)).toMatchObject({ status: "unknown", appliedRevisionId: applied });
      expect(fake.calls).toEqual([]);
      expect((await enqueueStack(stackId, "stack.restart")).operation).toMatchObject({ status: "queued" });
    });

    it("a site provision becomes degraded: the customer is offered Try again, and the lock is free", async () => {
      const siteId = await newSite("deploying");
      const opId = await parkedOperation("site.provision", "site", siteId, `site:${siteId}`);

      await unlock(opId);

      await expectClosedByHand(opId);
      expect((await siteOf(siteId)).status).toBe("degraded");
      const checks = await siteRetryChecks(db(), [{ id: siteId, siteType: "wordpress", status: "degraded" }]);
      expect(checks.get(siteId)).toMatchObject({ deleteAsked: false, type: expect.anything() });
      expect(checks.get(siteId)!.type).not.toBeNull();
      const again = await enqueueOperationTransactional(db(), {
        organizationId: ORG,
        kind: "site.provision",
        resourceType: "site",
        resourceId: siteId,
        lockKey: `site:${siteId}`,
        outboxPayload: {},
      });
      expect(again.operation.status).toBe("queued");
    });

    it("a site restore runs the closing of the worker's give-up: the restore fails as outcome_unconfirmed", async () => {
      const siteId = await newSite("ready");
      const opId = await parkedOperation("site.backups.restore", "site", siteId, `site:${siteId}`);
      const backupId = await newBackup(siteId, `${opId}-backup`, { status: "succeeded", finishedAt: new Date() });
      await markSiteRestoreRunning(db(), backupId, opId);

      await unlock(opId);

      await expectClosedByHand(opId);
      expect(await backupOf(backupId)).toMatchObject({ restoreStatus: "failed", restoreProblem: "outcome_unconfirmed" });
      expect((await backupOf(backupId)).restoredAt).not.toBeNull();
    });

    it("a site backup's copies become failed/interrupted, and so does the backup", async () => {
      const siteId = await newSite("ready");
      const opId = await parkedOperation("site.backups.create", "site", siteId, `site:${siteId}`);
      const backupId = await newBackup(siteId, opId);
      await db().insert(siteBackupCopies).values({
        id: `bkc_bg201_${randomBytes(6).toString("hex")}`,
        backupId,
        targetId: localTargetId,
        priority: 1,
        required: true,
        jobId: opId,
        status: "running",
      });

      await unlock(opId);

      await expectClosedByHand(opId);
      expect((await copiesOf(backupId)).map((c) => [c.status, c.problem])).toEqual([["failed", "interrupted"]]);
      expect(await backupOf(backupId)).toMatchObject({ status: "failed", problem: "interrupted" });
    });

    it.each([
      ["service.deploy", "service"],
      ["service.restart", "service"],
      ["service.stop", "service"],
      ["host.job", "host"],
      ["stack.prune", "stack"],
      ["stack.download", "stack"],
      ["site.wordpress.inspect", "site"],
    ] as const)("%s closes the operation only: no row of a resource is written", async (kind, resourceType) => {
      const resourceId = `res_bg201_${String((n += 1))}`;
      const opId = await parkedOperation(kind, resourceType, resourceId, `${resourceType}:${resourceId}`);
      const before = {
        sites: await db().select().from(sites),
        stacks: await db().select().from(appStacks),
        backups: await db().select().from(siteBackups),
        outbox: await db().select().from(outboxEvents),
      };

      await unlock(opId);

      await expectClosedByHand(opId);
      expect({
        sites: await db().select().from(sites),
        stacks: await db().select().from(appStacks),
        backups: await db().select().from(siteBackups),
        outbox: await db().select().from(outboxEvents),
      }).toEqual(before);
    });

    it("a WordPress update whose copy step is open closes its copies: none stays running, and lastUpdate says the copy failed", async () => {
      const siteId = await newSite("ready");
      const opId = await parkedOperation("site.wordpress.update", "site", siteId, `site:${siteId}`, {
        steps: SITE_WORDPRESS_UPDATE_STEPS,
        running: "backup",
        payload: { siteId, target: { scope: "all" } },
      });
      const backupId = await newBackup(siteId, opId);
      await siteCopy(backupId, opId);

      await unlock(opId);

      await expectClosedByHand(opId);
      expect((await copiesOf(backupId)).map((c) => [c.status, c.problem])).toEqual([["failed", "interrupted"]]);
      expect(await backupOf(backupId)).toMatchObject({ status: "failed", problem: "interrupted" });
      expect((await stateOf(siteId))?.lastUpdate).toMatchObject({ operationId: opId, status: "failed", problem: "interrupted", backup: "failed" });
      expect(await auditsOf("site.wordpress.update.finished", opId)).toHaveLength(1);
    });

    it("a WordPress update past its copy keeps the copy it took and ends as one whose outcome nobody knows", async () => {
      const siteId = await newSite("ready");
      const opId = await parkedOperation("site.wordpress.update", "site", siteId, `site:${siteId}`, {
        steps: SITE_WORDPRESS_UPDATE_STEPS,
        running: "update",
        payload: { siteId, target: { scope: "all" } },
      });
      await setStep(opId, "backup", "succeeded");
      const backupId = await newBackup(siteId, opId, { status: "succeeded", finishedAt: new Date() });
      await siteCopy(backupId, opId, "succeeded");

      await unlock(opId);

      await expectClosedByHand(opId);
      expect((await copiesOf(backupId)).map((c) => [c.status, c.problem])).toEqual([["succeeded", null]]);
      expect((await backupOf(backupId)).status).toBe("succeeded");
      expect((await stateOf(siteId))?.lastUpdate).toMatchObject({ operationId: opId, status: "failed", problem: "outcome_unknown", backup: "taken" });
    });

    it("a WordPress import is unlocked too, as the recovery gives it up: the copy step open closes the copies, and nothing changed", async () => {
      const siteId = await newSite("ready");
      const opId = await parkedOperation("site.wordpress.import", "site", siteId, `site:${siteId}`, {
        steps: SITE_WORDPRESS_IMPORT_STEPS,
        running: "backup",
      });
      const backupId = await newBackup(siteId, opId);
      await siteCopy(backupId, opId);
      const siteBefore = await siteOf(siteId);

      await unlock(opId);

      await expectClosedByHand(opId);
      expect(await stepStatuses(opId)).toEqual({
        check: "skipped",
        backup: "failed",
        unpack: "skipped",
        database: "skipped",
        switch: "skipped",
        finish: "skipped",
      });
      expect((await copiesOf(backupId)).map((c) => [c.status, c.problem])).toEqual([["failed", "interrupted"]]);
      expect(await backupOf(backupId)).toMatchObject({ status: "failed", problem: "interrupted" });
      expect((await stateOf(siteId))?.lastImport).toMatchObject({ operationId: opId, outcome: "nothing_changed", reason: "interrupted", backup: "failed" });
      expect(await auditsOf("site.wordpress.import.finished", opId)).toHaveLength(1);
      // The site itself is not written, and its lock is free.
      expect(await siteOf(siteId)).toEqual(siteBefore);
      const again = await enqueueOperationTransactional(db(), {
        organizationId: ORG,
        kind: "site.deploy",
        resourceType: "site",
        resourceId: siteId,
        lockKey: `site:${siteId}`,
        outboxPayload: {},
      });
      expect(again.operation.status).toBe("queued");
    });

    it("a WordPress import cut off after its copy ends as not confirmed, with the copy it took", async () => {
      const siteId = await newSite("ready");
      const opId = await parkedOperation("site.wordpress.import", "site", siteId, `site:${siteId}`, {
        steps: SITE_WORDPRESS_IMPORT_STEPS,
        running: "switch",
      });
      for (const key of ["check", "backup", "unpack", "database"]) await setStep(opId, key, "succeeded");

      await unlock(opId);

      await expectClosedByHand(opId);
      expect(await stepStatuses(opId)).toMatchObject({ backup: "succeeded", database: "succeeded", switch: "failed", finish: "skipped" });
      expect((await stateOf(siteId))?.lastImport).toMatchObject({ operationId: opId, outcome: "unconfirmed", reason: "other", backup: "taken" });
      expect(await auditsOf("site.wordpress.import.finished", opId)).toHaveLength(1);
    });

    it.each([
      ["its deployment still open", "unknown"],
      ["its deployment already closed", "succeeded"],
    ] as const)("a stack delete whose finalise had committed (%s) stays deleted, and the deployment ends as the recovery ends it", async (_label, deploymentStatus) => {
      const { stackId, write } = await createStack();
      expect(await applyStack(write)).toBeUndefined();
      fake.calls.length = 0;
      const del = await enqueueStack(stackId, "stack.delete");
      fake.failNext("removeAppStack", "ambiguous");
      await parkedStack(del);
      // The finalise of the delete committed, and the panel stopped before it closed the operation.
      await updateAppStackDeploymentTransactional(db(), {
        organizationId: ORG,
        stackId,
        deploymentId: del.deployment!.id,
        deploymentStatus,
        problem: null,
        stackStatus: "deleted",
      });
      const committed = await stackOf(stackId);
      expect(committed.status).toBe("deleted");
      expect(committed.deletedAt).not.toBeNull();

      await unlock(del.operation!.id);

      await expectClosedByHand(del.operation!.id);
      expect(await deploymentOf(del.deployment!.id)).toMatchObject({ status: "succeeded", problem: null });
      expect((await deploymentOf(del.deployment!.id)).endedAt).not.toBeNull();
      expect(await stackOf(stackId)).toMatchObject({ status: "deleted", deletedAt: committed.deletedAt, resourceQuotaId: null });
      expect(fake.calls).toEqual([]);
    });

    it("a stack restore fails its copies and the restore it was reading, marks the data as half written, and leaves the application unknown", async () => {
      const { stackId, write } = await createStack();
      expect(await applyStack(write)).toBeUndefined();
      fake.calls.length = 0;
      await db().update(appStacks).set({ status: "stopping" }).where(eq(appStacks.id, stackId));
      const opId = await parkedOperation("stack.restore", "stack", stackId, appStackLockKey(stackId), {
        steps: appStackBackupOperationSteps("stack.restore"),
        running: "restore",
      });
      const safetyId = newAppEntityId("sbak");
      const sourceId = newAppEntityId("sbak");
      await db().insert(appStackBackups).values([
        { id: safetyId, stackId, organizationId: ORG, kind: "pre_restore", status: "running", operationId: opId, volumeKeys: ["data"] },
        {
          id: sourceId,
          stackId,
          organizationId: ORG,
          kind: "manual",
          status: "succeeded",
          operationId: `op_bg201_${randomBytes(6).toString("hex")}`,
          volumeKeys: ["data"],
          restoreOperationId: opId,
          restoreStatus: "running",
        },
      ]);
      await db().insert(appStackBackupCopies).values({
        id: newAppEntityId("sbkc"),
        backupId: safetyId,
        targetId: localTargetId,
        priority: 1,
        required: true,
        jobId: opId,
        status: "running",
      });

      await unlock(opId);

      await expectClosedByHand(opId);
      const copies = await db().select().from(appStackBackupCopies).where(eq(appStackBackupCopies.backupId, safetyId));
      expect(copies.map((c) => [c.status, c.problem])).toEqual([["failed", "interrupted"]]);
      const [safety] = await db().select().from(appStackBackups).where(eq(appStackBackups.id, safetyId));
      expect(safety).toMatchObject({ status: "failed", leftIncomplete: true });
      const [source] = await db().select().from(appStackBackups).where(eq(appStackBackups.id, sourceId));
      expect(source).toMatchObject({ restoreStatus: "failed", restoreProblem: "interrupted" });
      expect((await stackOf(stackId)).status).toBe("unknown");
      expect(fake.calls).toEqual([]);
    });

    it("an application task run whose outcome is lost ends as unknown, and is never started again", async () => {
      const { stackId } = await createStack();
      const opId = await parkedOperation("stack.task", "stack", stackId, appStackTaskQueueKey(stackId), {
        steps: APP_STACK_TASK_STEPS,
        running: "run",
      });
      const runId = newAppEntityId("srun");
      await db().insert(appStackTaskRuns).values({
        id: runId,
        stackId,
        organizationId: ORG,
        taskKey: "migrate",
        componentKey: "web",
        trigger: "manual",
        operationId: opId,
        status: "running",
        startedAt: new Date(),
      });

      await unlock(opId);

      await expectClosedByHand(opId);
      const [run] = await db().select().from(appStackTaskRuns).where(eq(appStackTaskRuns.id, runId));
      expect(run).toMatchObject({ status: "unknown", problem: "outcome_lost", exitCode: null, output: "" });
      expect(run!.endedAt).not.toBeNull();
    });

    it("a site backup download is closed as failed/interrupted, so nobody is offered a file that may not exist", async () => {
      const siteId = await newSite("ready");
      const opId = await parkedOperation("site.backups.download", "site", siteId, `site:${siteId}`);
      const backupId = await newBackup(siteId, `${opId}-backup`, {
        status: "succeeded",
        finishedAt: new Date(),
        archiveOperationId: opId,
        archiveStatus: "preparing",
      });

      await unlock(opId);

      await expectClosedByHand(opId);
      expect(await backupOf(backupId)).toMatchObject({ archiveStatus: "failed", archiveProblem: "interrupted", archiveReadyUntil: null });
    });

    describe("a panel copy", () => {
      let dir = "";
      let warned: string[] = [];
      beforeEach(async () => {
        dir = await mkdtemp(join(tmpdir(), "bg201-dump-"));
        warned = [];
      });
      afterEach(async () => {
        await rm(dir, { recursive: true, force: true });
      });

      async function parkedPanelCopy() {
        const opId = await parkedOperation("panel.backups.create", "host", "panel", "panel:db", { steps: PANEL_BACKUP_STEPS });
        await insertPanelBackupCopies(db(), opId, [{ targetId: localTargetId, priority: 1, required: true }]);
        await writeFile(join(dir, `${opId}.dump`), "dump");
        return opId;
      }
      const panelUnlock = (operationId: string) =>
        runBreakGlassUnlock({ dbClient, operationId, reason: REASON, panelDumpDir: dir, warn: (m) => warned.push(m) });

      it("fails its copies, and its dump file is removed only after the unlock committed", async () => {
        const opId = await parkedPanelCopy();
        const other = `op_${"0".repeat(32)}`;
        await writeFile(join(dir, `${other}.dump`), "another copy");
        // An unlock that is refused (the operation is not unknown) leaves the file.
        await db().update(operations).set({ status: "processing" }).where(eq(operations.id, opId));
        await expect(panelUnlock(opId)).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
        expect((await readdir(dir)).sort()).toEqual([`${opId}.dump`, `${other}.dump`].sort());
        await db().update(operations).set({ status: "unknown" }).where(eq(operations.id, opId));

        await panelUnlock(opId);

        await expectClosedByHand(opId);
        const copies = await db().select().from(panelBackupCopies).where(eq(panelBackupCopies.operationId, opId));
        expect(copies.map((c) => [c.status, c.problem])).toEqual([["failed", "interrupted"]]);
        // Only its own file goes.
        expect(await readdir(dir)).toEqual([`${other}.dump`]);
        expect(warned).toEqual([]);
      });

      it("keeps the unlock when the file cannot be removed, and tells so without the path", async () => {
        const opId = await parkedPanelCopy();
        // A directory where the file should be: removing it as a file fails.
        await rm(join(dir, `${opId}.dump`));
        await mkdir(join(dir, `${opId}.dump`));

        const result = await panelUnlock(opId);

        expect(result.operation.status).toBe("failed");
        await expectClosedByHand(opId);
        expect(warned).toHaveLength(1);
        expect(warned[0]).not.toContain(dir);
        expect(warned[0]).not.toContain(opId);
        expect(warned[0]).toContain("The next start of the API removes it");
      });

      it("removes nothing when no absolute dump directory is known", async () => {
        const opId = await parkedPanelCopy();

        await runBreakGlassUnlock({ dbClient, operationId: opId, reason: REASON, panelDumpDir: "relative/dir", warn: (m) => warned.push(m) });

        await expectClosedByHand(opId);
        expect(await readdir(dir)).toEqual([`${opId}.dump`]);
        expect(warned).toEqual([]);
      });
    });

    it("a failure inside the closing of the resource rolls back the whole unlock, the operation included", async () => {
      const siteId = await newSite("deploying");
      const opId = await parkedOperation("site.provision", "site", siteId, `site:${siteId}`);
      const operationBefore = await opOf(opId);
      const stepsBefore = await stepsOf(opId);

      await expect(
        unlockOperationBreakGlassTransactional(db(), {
          operationId: opId,
          reason: REASON,
          settleResource: async (tx, op) => {
            // The real closing writes the site; the failure comes after it.
            await settleUnlockedOperationResource(tx, op);
            throw new Error("the closing failed after it wrote");
          },
        }),
      ).rejects.toThrow("the closing failed after it wrote");

      expect((await siteOf(siteId)).status).toBe("deploying");
      expect(await opOf(opId)).toEqual(operationBefore);
      expect(await stepsOf(opId)).toEqual(stepsBefore);
      expect(await unlockAudits(opId)).toHaveLength(0);
    });

    it("the CLI prints the sentence the page shows, with the error code", async () => {
      const siteId = await newSite("ready");
      const opId = await parkedOperation("site.deploy", "site", siteId, `site:${siteId}`);

      const printed = describeBreakGlassUnlock(await unlock(opId));

      expect(printed).toEqual({
        operationId: opId,
        status: "failed",
        errorCode: "OPERATION_AMBIGUOUS",
        errorMessage: BREAK_GLASS_UNLOCK_TEXT,
        auditEventId: (await unlockAudits(opId))[0]!.id,
      });
    });

    it("every operation kind has a closing", () => {
      // The table is a Record over the kind type, so a kind added without one fails the typecheck; this guards the table.
      for (const kind of Object.keys(UNLOCK_SETTLERS)) expect(typeof UNLOCK_SETTLERS[kind as OperationKind]).toBe("function");
      expect(Object.keys(UNLOCK_SETTLERS).length).toBeGreaterThanOrEqual(36);
    });
  });

  describe("what the worker does afterwards", () => {
    inItsOwnWorld();

    it("a later worker pass leaves the settled state as it is and sends nothing to the executor; the stack repair keeps unknown", async () => {
      const { stackId, write } = await createStack();
      fake.failNext("createAppStackComponents", "ambiguous");
      await parkedStack(write);
      await unlock(write.operation!.id);
      const before = {
        operation: await opOf(write.operation!.id),
        steps: await stepsOf(write.operation!.id),
        deployment: await deploymentOf(write.deployment!.id),
        stack: await stackOf(stackId),
      };
      // The outbox event of the operation is left as it is (it still reads pending here): the worker completes it unworked.
      const w = worker();
      const later = new Date(clock.now() + 60 * 60_000);

      await w.processPendingOnce();
      await w.recoverUnknownOperations(later);
      await repairOrphanedAppStackStatusesTransactional(db(), new Date(later.getTime()));

      expect({
        operation: await opOf(write.operation!.id),
        steps: await stepsOf(write.operation!.id),
        deployment: await deploymentOf(write.deployment!.id),
        stack: await stackOf(stackId),
      }).toEqual(before);
      expect(before.stack.status).toBe("unknown");
      expect(reached).toEqual([]);
      expect(fake.calls).toEqual([]);
    });
  });
});
