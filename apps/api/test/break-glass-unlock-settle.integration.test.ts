import { createHash, randomBytes } from "node:crypto";
import {
  ApprovedStackPlanSchema,
  type AppStackOperationKind,
  type AppStackPlanComponent,
  type ApprovedStackPlan,
  type OperationKind,
} from "@hosting-panel/contracts";
import {
  BREAK_GLASS_UNLOCK_TEXT,
  addAppStackDomainsTransactional,
  appStackDeployments,
  appStacks,
  and,
  auditEvents,
  createAppStackTransactional,
  createAppTemplate,
  createDatabaseClient,
  enqueueAppStackOperationTransactional,
  enqueueOperationTransactional,
  eq,
  hostAllocations,
  hosts,
  insertLocalTarget,
  markSiteRestoreRunning,
  newAppEntityId,
  operations,
  operationSteps,
  organizations,
  outboxEvents,
  platformInstallations,
  repairOrphanedAppStackStatusesTransactional,
  resourceQuotas,
  siteBackupCopies,
  siteBackups,
  sites,
  transitionOperation,
  unlockOperationBreakGlassTransactional,
  updateAppTemplate,
  type AppStackWriteResult,
  type DatabaseClient,
  type NewAppStackRevision,
} from "@hosting-panel/database";
import type { DockerExecutorPort } from "@hosting-panel/executor-contracts";
import type { HostAgentPort } from "@hosting-panel/host-agent-contracts";
import { computeAppStackPlanHash } from "@hosting-panel/hosting-domain";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { AppStackRuntime } from "../src/app-stacks/app-stack-runtime.js";
import { describeBreakGlassUnlock, runBreakGlassUnlock } from "../src/cli/break-glass.js";
import {
  UNLOCK_SETTLERS,
  WORDPRESS_IMPORT_UNLOCK_REFUSED,
  settleUnlockedOperationResource,
} from "../src/runtime/operation-unlock-settle.js";
import { OutboxWorkerService } from "../src/runtime/outbox-worker.service.js";
import type { SiteProvisioner } from "../src/runtime/site-provisioner.js";
import type { SiteDomainsApplier } from "../src/sites/site-domains-applier.js";
import type { SiteFilesApplier } from "../src/sites/site-files-applier.js";
import { siteRetryChecks } from "../src/sites/site-retry.js";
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

function component(key: string): AppStackPlanComponent {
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

  function enqueueStack(stackId: string, kind: AppStackOperationKind) {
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
    });
  }

  /** What the worker does: processing, the handler, and on OPERATION_AMBIGUOUS the operation parked unknown. */
  async function applyStack(write: AppStackWriteResult): Promise<string | undefined> {
    const op = write.operation!;
    await transitionOperation(db(), op.id, "processing");
    try {
      await new AppStackRuntime(dbClient, fake, config, clock).apply(op, {
        operationId: op.id,
        stackId: write.stack.id,
        deploymentId: write.deployment!.id,
        revisionId: write.deployment!.revisionId,
      });
      return undefined;
    } catch (err) {
      const code = (err as { code?: string }).code;
      if (code === "OPERATION_AMBIGUOUS") await transitionOperation(db(), op.id, "unknown");
      return code;
    }
  }

  async function parkedStack(write: AppStackWriteResult): Promise<void> {
    expect(await applyStack(write)).toBe("OPERATION_AMBIGUOUS");
    expect((await opOf(write.operation!.id)).status).toBe("unknown");
    fake.calls.length = 0;
  }

  /** An operation of any other kind, parked unknown as the worker leaves one whose outcome it could not read. */
  async function parkedOperation(kind: OperationKind, resourceType: "site" | "service" | "host", resourceId: string, lockKey: string) {
    n += 1;
    const enqueued = await enqueueOperationTransactional(db(), {
      organizationId: ORG,
      kind,
      resourceType,
      resourceId,
      lockKey,
      idempotencyKey: `bg201-op-${String(n)}`,
      outboxPayload: {},
      steps: [
        { key: "first", label: "First step" },
        { key: "second", label: "Second step" },
      ],
    });
    const id = enqueued.operation.id;
    await transitionOperation(db(), id, "processing");
    await db().update(operationSteps).set({ status: "running" }).where(and(eq(operationSteps.operationId, id), eq(operationSteps.key, "first")));
    await transitionOperation(db(), id, "unknown", { errorCode: "OPERATION_AMBIGUOUS", errorMessage: "The executor did not answer." });
    return id;
  }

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

    it("a WordPress import is refused with a sentence, and nothing is written: not the operation, not a step, not the audit row", async () => {
      const siteId = await newSite("ready");
      const opId = await parkedOperation("site.wordpress.import", "site", siteId, `site:${siteId}`);
      const operationBefore = await opOf(opId);
      const stepsBefore = await stepsOf(opId);
      const siteBefore = await siteOf(siteId);

      await expect(unlock(opId)).rejects.toMatchObject({ code: "NOT_SUPPORTED", message: WORDPRESS_IMPORT_UNLOCK_REFUSED });

      expect(await opOf(opId)).toEqual(operationBefore);
      expect(await stepsOf(opId)).toEqual(stepsBefore);
      expect(await siteOf(siteId)).toEqual(siteBefore);
      expect(await unlockAudits(opId)).toHaveLength(0);
      // It still holds the lock of the site.
      await expect(
        enqueueOperationTransactional(db(), {
          organizationId: ORG,
          kind: "site.deploy",
          resourceType: "site",
          resourceId: siteId,
          lockKey: `site:${siteId}`,
          outboxPayload: {},
        }),
      ).rejects.toMatchObject({ code: "RESOURCE_LOCKED" });
      expect(WORDPRESS_IMPORT_UNLOCK_REFUSED).toContain("docs/runbooks/break-glass-unlock.md");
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
