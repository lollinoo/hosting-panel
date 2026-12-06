import { createHash, randomBytes } from "node:crypto";
import {
  APP_STACK_BACKUP_STEPS_BY_KIND,
  APP_TEMPLATE_LIMITS,
  ApprovedStackPlanSchema,
  PLATFORM_OPS_ORG_ID,
  appStackEnqueueTarget,
  type AppStackBackupOperationKind,
  type AppStackOperationKind,
  type AppStackPlanComponentV1,
  type ApprovedStackPlan,
  type BackupsIpcRequest,
  type ErrorCode,
} from "@hosting-panel/contracts";
import {
  BREAK_GLASS_UNLOCK_TEXT,
  addAppStackDomainsTransactional,
  and,
  auditEvents,
  appStackBackupCopies,
  appStackBackups,
  appStackDeployments,
  appStacks,
  asc,
  backupTargets,
  createAppStackTransactional,
  createAppTemplate,
  createDatabaseClient,
  enqueueAppStackBackupTransactional,
  enqueueAppStackDownloadTransactional,
  enqueueAppStackOperationTransactional,
  eq,
  getAppStackLockHolder,
  getPolicy,
  hostAllocations,
  hosts,
  insertS3Target,
  listAppStackBackupRetentionScopes,
  listAppStackBackupsForRetention,
  newAppEntityId,
  operations,
  operationSteps,
  organizations,
  outboxEvents,
  platformInstallations,
  resolveDispatchTarget,
  setPolicyTargets,
  transitionOperation,
  updateAppTemplate,
  type DatabaseClient,
  type NewAppStackRevision,
} from "@hosting-panel/database";
import { SimulatedBackups } from "@hosting-panel/docker-executor";
import type { DockerExecutorPort } from "@hosting-panel/executor-contracts";
import type { HostAgentPort } from "@hosting-panel/host-agent-contracts";
import { computeAppStackPlanHash } from "@hosting-panel/hosting-domain";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { enqueueAppStackPrune, listAppStackPruneCandidates } from "../src/app-stacks/app-stack-backup-retention.js";
import {
  APP_STACK_BACKUP_FAILED_TEXT,
  APP_STACK_BACKUP_POLL_DEADLINE_MS,
  APP_STACK_BACKUP_POLL_GIVE_UP_MS,
  APP_STACK_BACKUP_POLL_MS,
  APP_STACK_BACKUP_STEP_DONE_TEXT,
  APP_STACK_BACKUP_STEP_NOT_NEEDED_TEXT,
  appStackRestorePollDeadlineMs,
} from "../src/app-stacks/app-stack-backup-runtime.js";
import { AppStackBackupsService } from "../src/app-stacks/app-stack-backups.service.js";
import { AppStackRuntime } from "../src/app-stacks/app-stack-runtime.js";
import {
  APP_STACK_FAILURE,
  APP_STACK_STEP_FAILED_TEXT,
  APP_STACK_STEP_SKIPPED_TEXT,
  APP_STACK_UNCERTAIN_TEXT,
} from "../src/app-stacks/app-stack-runtime-policy.js";
import { ControlPlaneError } from "../src/common/control-plane.error.js";
import { unlockOperationBreakGlass } from "../src/runtime/operation-unlock-settle.js";
import { OutboxWorkerService } from "../src/runtime/outbox-worker.service.js";
import {
  RECOVERY_READ_GIVE_UP_MS,
  RECOVERY_UNCONFIRMED_AUDIT_ACTION,
  RECOVERY_UNCONFIRMED_TEXT,
  RecoveryReadBound,
} from "../src/runtime/recovery-read-bound.js";
import type { SiteProvisioner } from "../src/runtime/site-provisioner.js";
import type { SiteDomainsApplier } from "../src/sites/site-domains-applier.js";
import type { SiteFilesApplier } from "../src/sites/site-files-applier.js";
import type { ControlPlaneRuntimeConfig } from "../src/tokens.js";
import { FakeStackExecutor } from "./support/fake-stack-executor.js";

// ADR-0038: the backup kinds through AppStackRuntime (no worker) on PGlite, with the scripted fake for the
// application and the backup simulator for the jobs. The fake clock's sleep advances time, so polls cost nothing.

/** The next `failures` renewals of an operation's lease throw, as a lost database connection would. */
const lease = vi.hoisted(() => ({ failures: 0 }));
/** The next `failures` closes of an operation (one `settleOperation` transaction) throw, as a database that does not answer. */
const close = vi.hoisted(() => ({ failures: 0 }));
vi.mock("@hosting-panel/database", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@hosting-panel/database")>();
  return {
    ...actual,
    renewOperationLease: async (...args: Parameters<typeof actual.renewOperationLease>) => {
      if (lease.failures > 0) {
        lease.failures -= 1;
        throw new Error("connection terminated");
      }
      return actual.renewOperationLease(...args);
    },
    settleOperation: async (...args: Parameters<typeof actual.settleOperation>) => {
      if (close.failures > 0) {
        close.failures -= 1;
        throw new Error("connection terminated");
      }
      return actual.settleOperation(...args);
    },
  };
});

const ORG = "org_bk";
const ALLOC = "alloc_bk";
const NGINX = `nginxinc/nginx-unprivileged@sha256:${"a".repeat(64)}`;
const LOCAL = `bkt_${"1".repeat(32)}`;
const START = Date.UTC(2026, 10, 22, 12);
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const hex = (seed: string) => createHash("sha256").update(seed).digest("hex");
type OperationRow = typeof operations.$inferSelect;

const WEB: AppStackPlanComponentV1 = {
  key: "web",
  image: NGINX,
  runAsUser: null,
  argv: null,
  environment: [],
  secretFiles: [],
  resources: { cpuMilli: 250, memoryBytes: "134217728" },
  expose: [8080],
  dependsOn: [],
  volumes: [{ volumeKey: "data", containerPath: "/app/data", readOnly: false }],
  healthcheck: { kind: "tcp", port: 8080, intervalSeconds: 10, timeoutSeconds: 3 },
};
const INGRESS = [{ componentKey: "web", port: 8080 }];
const busy = () => Object.assign(new Error("busy"), { code: "RESOURCE_LOCKED" });
/** What the executor answers to a start whose checks used the API's wait (#434): refused, nothing started. */
const tooSlow = () => Object.assign(new Error("took too long"), { code: "DOCKER_ENGINE_UNAVAILABLE" });

describe("AppStackRuntime: backup, restore and clean-up of an application (ADR-0038)", () => {
  let dbClient: DatabaseClient;
  let versionId = "";
  let policyId = "";
  let remote = "";
  let n = 0;
  let fake: ReturnType<typeof FakeStackExecutor.create>;
  let sim: SimulatedBackups;
  /** Runs before a backup request reaches the simulator; throwing refuses the request. */
  let before: ((req: BackupsIpcRequest) => void) | null = null;
  /** Runs after the simulator accepted a request; throwing loses the answer. */
  let after: ((req: BackupsIpcRequest) => void) | null = null;
  let onSleep: (() => void) | null = null;
  let clock: { now(): number; sleep(ms: number): Promise<void>; elapsed(): number; advance(ms: number): void };
  const config: ControlPlaneRuntimeConfig = {
    oidcIssuer: "https://issuer.local",
    oidcAudience: "hosting-panel-api",
    enableDevOidc: true,
    runtimeBackend: "linux-systemd",
    secretsMasterKey: randomBytes(32),
    jwtSigningKeyPem: null,
    autoProcessOutbox: false,
  };
  const db = () => dbClient.db;
  const runtime = (executor: DockerExecutorPort = fake, cfg: ControlPlaneRuntimeConfig = config) =>
    new AppStackRuntime(dbClient, executor, cfg, clock);

  function revision(stackId: string, volumeKeys: readonly string[] = ["data"]): NewAppStackRevision {
    const revisionId = newAppEntityId("srev");
    const base = {
      schemaVersion: 1 as const,
      stackId,
      organizationId: ORG,
      hostAllocationId: ALLOC,
      templateVersionId: versionId,
      revisionId,
      // Every volume of a plan is mounted by a component; for ["data"] this is WEB itself.
      components: [{ ...WEB, volumes: volumeKeys.map((key) => ({ volumeKey: key, containerPath: `/app/${key}`, readOnly: false })) }],
      volumes: volumeKeys.map((key) => ({ key })),
      ingress: INGRESS,
    };
    const plan: ApprovedStackPlan = { ...base, planHash: computeAppStackPlanHash(base) };
    expect(ApprovedStackPlanSchema.safeParse(plan).success).toBe(true);
    return {
      revisionId,
      templateVersionId: versionId,
      plan,
      planHash: plan.planHash,
      componentKeys: ["web"],
      volumeKeys: [...volumeKeys],
      cpuMilli: 250,
      memoryBytes: 134217728,
      parameters: [],
    };
  }

  /** What the worker does around apply: processing first, then the handler; returns what it threw. */
  async function apply(op: OperationRow, rt = runtime()): Promise<unknown> {
    await transitionOperation(db(), op.id, "processing");
    const [deployment] = await db().select().from(appStackDeployments).where(eq(appStackDeployments.operationId, op.id));
    try {
      await rt.apply(op, { operationId: op.id, stackId: op.resourceId, deploymentId: deployment?.id, revisionId: deployment?.revisionId });
      return undefined;
    } catch (err) {
      return err;
    }
  }

  const trace = () => fake.calls.map((c) => c.method);
  const stackOf = async (id: string) => (await db().select().from(appStacks).where(eq(appStacks.id, id)))[0]!;
  const opOf = async (id: string) => (await db().select().from(operations).where(eq(operations.id, id)))[0]!;
  const backupOf = async (id: string) => (await db().select().from(appStackBackups).where(eq(appStackBackups.id, id)))[0]!;
  const copiesOf = (backupId: string) =>
    db().select().from(appStackBackupCopies).where(eq(appStackBackupCopies.backupId, backupId)).orderBy(asc(appStackBackupCopies.priority));
  const stepsOf = async (operationId: string) =>
    Object.fromEntries(
      (await db().select().from(operationSteps).where(eq(operationSteps.operationId, operationId))).map((s) => [s.key, [s.status, s.message]]),
    );
  const done = (kind: AppStackBackupOperationKind) =>
    Object.fromEntries(APP_STACK_BACKUP_STEPS_BY_KIND[kind].map((k) => [k, ["succeeded", APP_STACK_BACKUP_STEP_DONE_TEXT[k]]]));
  const FAILED = ["failed", APP_STACK_STEP_FAILED_TEXT];
  const SKIPPED = ["skipped", APP_STACK_STEP_SKIPPED_TEXT];
  const NOT_NEEDED = ["skipped", APP_STACK_BACKUP_STEP_NOT_NEEDED_TEXT];
  const expectFailed = (err: unknown, code: ErrorCode, kind: AppStackBackupOperationKind) => {
    expect(err).toBeInstanceOf(ControlPlaneError);
    expect((err as ControlPlaneError).code).toBe(code);
    expect((err as ControlPlaneError).message).toBe(APP_STACK_BACKUP_FAILED_TEXT[kind]);
  };
  const expectParked = (err: unknown) => {
    expect(err).toBeInstanceOf(ControlPlaneError);
    expect((err as ControlPlaneError).code).toBe("OPERATION_AMBIGUOUS");
    expect((err as ControlPlaneError).message).toBe(APP_STACK_UNCERTAIN_TEXT);
  };

  async function lifecycle(stackId: string, kind: AppStackOperationKind) {
    n += 1;
    const write = await enqueueAppStackOperationTransactional(db(), {
      organizationId: ORG,
      stackId,
      kind,
      requestedByUserId: null,
      idempotencyKey: `bk-${String(n)}`,
      requestHash: hex(`lifecycle ${String(n)}`),
      revision: null,
      destroyData: false,
    });
    expect(await apply(write.operation!)).toBeUndefined();
  }

  /** An application with one data volume and a web address, brought to running; the fake's trace cleared afterwards. */
  async function running(volumeKeys: readonly string[] = ["data"]) {
    n += 1;
    const stackId = newAppEntityId("stk");
    const rev = revision(stackId, volumeKeys);
    const write = await createAppStackTransactional(db(), {
      stackId,
      organizationId: ORG,
      hostAllocationId: ALLOC,
      templateVersionId: versionId,
      name: `Stack ${String(n)}`,
      createdBy: null,
      idempotencyKey: `bk-${String(n)}`,
      requestHash: hex(`create ${String(n)}`),
      deploy: rev,
    });
    await addAppStackDomainsTransactional(db(), {
      organizationId: ORG,
      stackId,
      entries: [{ hostname: `bk${String(n)}.example.test`, componentKey: "web", internalPort: 8080 }],
    });
    expect(await apply(write.operation!)).toBeUndefined();
    expect((await stackOf(stackId)).status).toBe("running");
    fake.calls.length = 0;
    return { stackId, rev };
  }

  async function stopped() {
    const created = await running();
    await lifecycle(created.stackId, "stack.stop");
    expect((await stackOf(created.stackId)).status).toBe("stopped");
    fake.calls.length = 0;
    return created;
  }

  function request(stackId: string, kind: "stack.backup" | "stack.restore" = "stack.backup", sourceBackupId: string | null = null) {
    n += 1;
    return enqueueAppStackBackupTransactional(db(), {
      organizationId: ORG,
      stackId,
      kind,
      sourceBackupId,
      requestedByUserId: null,
      idempotencyKey: `bk-${String(n)}`,
      requestHash: hex(`backup ${String(n)}`),
      limited: false,
    });
  }

  /** The operation a backup or a restore queued to bring the application back, if any. */
  const resumeOf = async (operationId: string) =>
    (await db().select().from(operations).where(eq(operations.idempotencyKey, `resume:${operationId}`)))[0] ?? null;

  /**
   * The executor's status answer says it is changing the application while `state.changing` holds (what the model shows
   * is then whatever the test left in it); a `state.fault` makes the read throw instead.
   */
  function statusReads(changing = true) {
    const state: { changing: boolean; fault: unknown } = { changing, fault: null };
    const read = fake.getAppStackStatus.bind(fake);
    Object.assign(fake, {
      getAppStackStatus: async (req: Parameters<typeof read>[0]) => {
        if (state.fault !== null) throw state.fault;
        return { ...(await read(req)), changing: state.changing };
      },
    });
    return state;
  }

  /** What a pass that only waits leaves as it was: the application, the action with its steps, and every operation of the application. */
  const snapshot = async (stackId: string, operationId: string) => ({
    stack: await stackOf(stackId),
    operation: await opOf(operationId),
    steps: await stepsOf(operationId),
    operations: await db()
      .select({ id: operations.id, status: operations.status })
      .from(operations)
      .where(eq(operations.resourceId, stackId))
      .orderBy(asc(operations.submittedAt), asc(operations.id)),
  });

  /** Throws when the application's lock is free: an action asked now would be queued. */
  async function expectLocked(stackId: string) {
    n += 1;
    await expect(
      enqueueAppStackOperationTransactional(db(), {
        organizationId: ORG,
        stackId,
        kind: "stack.start",
        requestedByUserId: null,
        idempotencyKey: `bk-${String(n)}`,
        requestHash: hex(`lifecycle ${String(n)}`),
        revision: null,
        destroyData: false,
      }),
    ).rejects.toMatchObject({ code: "RESOURCE_LOCKED" });
  }

  /** Runs that operation as the worker would on its next pass. */
  async function resume(operationId: string) {
    const next = await resumeOf(operationId);
    expect(next?.status).toBe("queued");
    expect(await apply(next!)).toBeUndefined();
  }

  /** A running application with one good backup, running again after it. */
  async function withBackup(volumeKeys: readonly string[] = ["data"]) {
    const { stackId } = await running(volumeKeys);
    const { operation, backup } = await request(stackId);
    expect(await apply(operation)).toBeUndefined();
    await resume(operation.id);
    expect((await stackOf(stackId)).status).toBe("running");
    fake.calls.length = 0;
    return { stackId, source: await backupOf(backup.id) };
  }

  /** Good backups of a stopped application, oldest first, one hour apart, the newest one hour before START. */
  async function backups(stackId: string, count: number): Promise<string[]> {
    const ids: string[] = [];
    for (let i = 0; i < count; i += 1) {
      const { operation, backup } = await request(stackId);
      expect(await apply(operation)).toBeUndefined();
      await db()
        .update(appStackBackups)
        .set({ startedAt: new Date(START - (count - i) * HOUR) })
        .where(eq(appStackBackups.id, backup.id));
      ids.push(backup.id);
    }
    return ids;
  }

  /**
   * `count` restores that fail while writing, one hour apart before START: the first from `sourceId`, the next ones
   * from the first safety backup, as the page advises. Returns the safety backups, oldest first.
   */
  async function failedRestores(stackId: string, sourceId: string, count: number): Promise<string[]> {
    const safety: string[] = [];
    for (let i = 0; i < count; i += 1) {
      const { operation: op, backup } = await request(stackId, "stack.restore", i === 0 ? sourceId : safety[0]!);
      await db()
        .update(appStackBackups)
        .set({ startedAt: new Date(START - (count - i) * HOUR) })
        .where(eq(appStackBackups.id, backup.id));
      before = (req) => {
        if (req.action === "stackRestore") sim.failNext("no_space");
      };
      expectFailed(await apply(op), "INTERNAL_ERROR", "stack.restore");
      expect((await stackOf(stackId)).status).toBe("stopped");
      safety.push(backup.id);
    }
    before = null;
    return safety;
  }

  /** What the Backup section of the application's page reads. */
  const page = async (stackId: string) => new AppStackBackupsService(dbClient, config, fake).list(await stackOf(stackId));

  /** The nightly request for one application. */
  async function prune(stackId: string): Promise<OperationRow> {
    expect(await enqueueAppStackPrune(db(), stackId)).toBe(true);
    const [op] = await db()
      .select()
      .from(operations)
      .where(and(eq(operations.kind, "stack.prune"), eq(operations.resourceId, stackId), eq(operations.status, "queued")));
    return op!;
  }

  beforeAll(async () => {
    dbClient = createDatabaseClient({ mode: "pglite" });
    await dbClient.migrate();
    await db().insert(platformInstallations).values({ id: "pin_bk", name: "Platform" });
    await db().insert(hosts).values({
      id: "hst_bk",
      platformInstallationId: "pin_bk",
      name: "bk-host",
      hostname: "panel.bk.example",
      ipv4Address: "10.0.0.64",
      totalCpuMilli: 64000,
      totalMemoryBytes: "64000000000",
      totalStorageBytes: "100000000000",
    });
    await db().insert(organizations).values([
      { id: ORG, platformInstallationId: "pin_bk", name: ORG, slug: "org-bk" },
      { id: PLATFORM_OPS_ORG_ID, platformInstallationId: "pin_bk", name: "Platform operations", slug: "platform-ops" },
    ]);
    await db().insert(hostAllocations).values({ id: ALLOC, hostId: "hst_bk", organizationId: ORG, status: "active" });
    const template = await createAppTemplate(db(), {
      slug: "bk-demo",
      name: "bk-demo",
      description: null,
      category: "web",
      createdBy: null,
      firstVersion: { source: "source bk", specVersion: 1, compiledSchema: {}, specHash: hex("bk") },
    });
    await updateAppTemplate(db(), { templateId: template.template.id, enabled: true });
    versionId = template.version.id;
    await db().insert(backupTargets).values({ id: LOCAL, kind: "local", name: "Local" });
    remote = (
      await insertS3Target(db(), config.secretsMasterKey, {
        name: "Remote",
        endpoint: "https://s3.example.test",
        region: "eu-west-1",
        bucket: "backups",
        prefix: "panel",
        accessKeyId: "AKIAEXAMPLEKEY",
        secretAccessKey: "not-a-real-key",
        customerSelectable: false,
        actorId: null,
      })
    ).id;
    policyId = (await getPolicy(db(), "default_site")).id;
  }, 120_000);

  afterAll(async () => {
    await dbClient.close();
  });

  beforeEach(async () => {
    fake = FakeStackExecutor.create();
    sim = new SimulatedBackups();
    before = null;
    after = null;
    onSleep = null;
    lease.failures = 0;
    close.failures = 0;
    // The fake's own backups belong to an empty simulator: these tests script the jobs.
    Object.assign(fake, {
      backups: async (req: BackupsIpcRequest) => {
        before?.(req);
        const result = await sim.handle(req);
        after?.(req);
        return result;
      },
    });
    let t = START;
    clock = {
      now: () => t,
      sleep: async (ms) => {
        t += ms;
        onSleep?.();
      },
      elapsed: () => t - START,
      advance: (ms) => {
        t += ms;
      },
    };
    await setPolicyTargets(db(), policyId, [LOCAL]);
  });

  describe("stack.backup", () => {
    it("a running application: addresses withdrawn, stopped, its data copied, then started again by an operation of its own", async () => {
      const { stackId } = await running();
      const { operation: op, backup, stack } = await request(stackId);
      expect(stack.status).toBe("stopping");
      expect(backup).toMatchObject({ kind: "manual", status: "running", volumeKeys: ["data"], resumeAfter: true });

      expect(await apply(op)).toBeUndefined();

      expect(trace()).toEqual(["unpublishAppStackRoutes", "stopAppStack"]);
      expect(sim.appStackJobs()).toEqual([
        { action: "stackStart", jobId: op.id, stackId, organizationId: ORG, volumeKeys: ["data"], snapshotId: null },
      ]);
      const saved = await backupOf(backup.id);
      expect(saved).toMatchObject({ status: "succeeded", problem: null });
      expect(saved.finishedAt).not.toBeNull();
      const [copy] = await copiesOf(backup.id);
      expect(copy).toMatchObject({ priority: 1, status: "succeeded", problem: null, targetId: LOCAL });
      expect(sim.appStackSnapshots(stackId)).toEqual([copy!.snapshotId]);
      expect(await opOf(op.id)).toMatchObject({ status: "succeeded", errorCode: null });
      expect(await stepsOf(op.id)).toEqual(done("stack.backup"));

      expect(await resumeOf(op.id)).toMatchObject({ kind: "stack.start", status: "queued", organizationId: ORG, resourceId: stackId });
      expect(await stackOf(stackId)).toMatchObject({ status: "starting", appliedRoutesHash: null });
      await resume(op.id);
      expect((await stackOf(stackId)).status).toBe("running");
      expect(fake.stack(stackId).routes).toHaveLength(1);
    });

    it("the stop names the applied plan's components in plan order, so a database goes down after what uses it (#100)", async () => {
      const { stackId } = await running();
      const { operation: op } = await request(stackId);

      expect(await apply(op)).toBeUndefined();

      expect(fake.calls.find((c) => c.method === "stopAppStack")?.request).toEqual({ stackId, organizationId: ORG, order: ["web"] });
    });

    it("an application whose installed version is not the one asked for is stopped without one (#100)", async () => {
      const { stackId, rev } = await running();
      n += 1;
      // An upgrade that failed past create: the containers may be the asked-for version's, which the applied plan does not name.
      const v2 = revision(stackId);
      const upgrade = await enqueueAppStackOperationTransactional(db(), {
        organizationId: ORG,
        stackId,
        kind: "stack.upgrade",
        requestedByUserId: null,
        idempotencyKey: `bk-${String(n)}`,
        requestHash: hex(`upgrade ${String(n)}`),
        revision: v2,
        destroyData: false,
      });
      fake.failNext("createAppStackComponents", "definite");
      expect(await apply(upgrade.operation!)).toBeInstanceOf(Error);
      expect(await stackOf(stackId)).toMatchObject({ status: "failed", appliedRevisionId: rev.revisionId, desiredRevisionId: v2.revisionId });
      fake.calls.length = 0;
      const { operation: op } = await request(stackId);

      expect(await apply(op)).toBeUndefined();

      expect(fake.calls.find((c) => c.method === "stopAppStack")?.request).toEqual({ stackId, organizationId: ORG });
    });

    it("a stopped application stays stopped: nothing is withdrawn, stopped or queued", async () => {
      const { stackId } = await stopped();
      const { operation: op, backup, stack } = await request(stackId);
      expect(stack.status).toBe("stopped");
      expect(backup.resumeAfter).toBe(false);

      expect(await apply(op)).toBeUndefined();

      expect(trace()).toEqual([]);
      expect(await stepsOf(op.id)).toEqual({ ...done("stack.backup"), unpublish: NOT_NEEDED, stop: NOT_NEEDED });
      expect((await backupOf(backup.id)).status).toBe("succeeded");
      expect((await stackOf(stackId)).status).toBe("stopped");
      expect(await resumeOf(op.id)).toBeNull();
    });

    it("two destinations: both receive a copy, each under its own job", async () => {
      await setPolicyTargets(db(), policyId, [LOCAL, remote]);
      const { stackId } = await stopped();
      const { operation: op, backup } = await request(stackId);

      expect(await apply(op)).toBeUndefined();

      expect(sim.appStackJobs().map((j) => j.jobId)).toEqual([op.id, `${op.id}-t2`]);
      expect((await copiesOf(backup.id)).map((c) => [c.priority, c.targetId, c.status])).toEqual([
        [1, LOCAL, "succeeded"],
        [2, remote, "succeeded"],
      ]);
      expect(sim.appStackSnapshots(stackId)).toHaveLength(2);
      expect((await backupOf(backup.id)).status).toBe("succeeded");
    });

    it("two destinations, one failing: the backup is partial and the action still succeeds", async () => {
      await setPolicyTargets(db(), policyId, [LOCAL, remote]);
      const { stackId } = await stopped();
      const { operation: op, backup } = await request(stackId);
      before = (req) => {
        if (req.action === "stackStart" && req.jobId === `${op.id}-t2`) sim.failNext("unreachable");
      };

      expect(await apply(op)).toBeUndefined();

      expect((await copiesOf(backup.id)).map((c) => [c.priority, c.status, c.problem])).toEqual([
        [1, "succeeded", null],
        [2, "failed", "unreachable"],
      ]);
      expect(await backupOf(backup.id)).toMatchObject({ status: "partial", problem: "unreachable" });
      expect((await opOf(op.id)).status).toBe("succeeded");
      expect(await stepsOf(op.id)).toEqual({ ...done("stack.backup"), unpublish: NOT_NEEDED, stop: NOT_NEEDED });
    });

    it("no copy saved: the backup and the action fail, and the application starts again", async () => {
      const { stackId } = await running();
      const { operation: op, backup } = await request(stackId);
      sim.failNext("no_space");

      expectFailed(await apply(op), "INTERNAL_ERROR", "stack.backup");

      expect(await backupOf(backup.id)).toMatchObject({ status: "failed", problem: "no_space" });
      expect(await opOf(op.id)).toMatchObject({ status: "failed", errorCode: "INTERNAL_ERROR", errorMessage: "The backup did not finish." });
      expect(await stepsOf(op.id)).toEqual({ ...done("stack.backup"), copy: FAILED, settle: SKIPPED });
      expect(await resumeOf(op.id)).toMatchObject({ kind: "stack.start", status: "queued" });
      expect((await stackOf(stackId)).status).toBe("starting");
    });

    it("the stop fails for certain: no copy is tried, the application is marked degraded and a restart is queued", async () => {
      const { stackId } = await running();
      const { operation: op, backup } = await request(stackId);
      fake.failNext("stopAppStack", "definite");

      expectFailed(await apply(op), "INTERNAL_ERROR", "stack.backup");

      expect(sim.appStackJobs()).toEqual([]);
      expect(await backupOf(backup.id)).toMatchObject({ status: "failed", problem: "other" });
      expect(await stepsOf(op.id)).toEqual({ ...done("stack.backup"), stop: FAILED, copy: SKIPPED, settle: SKIPPED });
      expect(await resumeOf(op.id)).toMatchObject({ kind: "stack.restart", status: "queued" });
      expect(await stackOf(stackId)).toMatchObject({ status: appStackEnqueueTarget("stack.restart", "degraded"), appliedRoutesHash: null });
      await resume(op.id);
      expect((await stackOf(stackId)).status).toBe("running");
      expect(fake.stack(stackId).routes).toHaveLength(1);
    });

    it("a stop in doubt parks the action; recovery reads the application, closes the copy as interrupted and starts it again", async () => {
      const { stackId } = await running();
      const { operation: op, backup } = await request(stackId);
      fake.failNext("stopAppStack", "ambiguous");

      expectParked(await apply(op));
      expect((await stackOf(stackId)).status).toBe("unknown");
      expect((await opOf(op.id)).status).toBe("processing");
      expect((await backupOf(backup.id)).status).toBe("running");

      await transitionOperation(db(), op.id, "unknown");
      fake.calls.length = 0;
      fake.failNext("getAppStackStatus", "definite");
      expect(await runtime().recover(await opOf(op.id))).toBe("pending");
      expect((await opOf(op.id)).status).toBe("unknown");

      fake.calls.length = 0;
      expect(await runtime().recover(await opOf(op.id))).toBe("settled");
      expect(trace()).toEqual(["getAppStackStatus"]);
      expect(sim.appStackJobs()).toEqual([]);
      expect(await backupOf(backup.id)).toMatchObject({ status: "failed", problem: "interrupted" });
      expect(await opOf(op.id)).toMatchObject({
        status: "failed",
        errorCode: "OPERATION_INTERRUPTED",
        errorMessage: APP_STACK_FAILURE.OPERATION_INTERRUPTED.text,
      });
      expect(await stepsOf(op.id)).toEqual({ ...done("stack.backup"), stop: FAILED, copy: SKIPPED, settle: SKIPPED });
      expect(await resumeOf(op.id)).toMatchObject({ kind: "stack.start", status: "queued" });
      expect(await stackOf(stackId)).toMatchObject({ status: "starting", appliedRoutesHash: null });
    });

    it("a stop whose unpublish answer is lost: recovery sees no routes, drops their hash, and the restart it queues writes them again", async () => {
      const { stackId } = await running();
      const routesHash = (await stackOf(stackId)).appliedRoutesHash;
      expect(routesHash).not.toBeNull();
      const { operation: op } = await request(stackId);
      // The executor withdrew the routes; its answer could not be read.
      fake.failNext("unpublishAppStackRoutes", "ambiguous");

      expectParked(await apply(op));
      expect(trace()).toEqual(["unpublishAppStackRoutes"]);
      expect(sim.appStackJobs()).toEqual([]);

      await transitionOperation(db(), op.id, "unknown");
      fake.calls.length = 0;
      expect(await runtime().recover(await opOf(op.id))).toBe("settled");
      expect(trace()).toEqual(["getAppStackStatus"]);
      expect((await stackOf(stackId)).appliedRoutesHash).toBeNull();
      const resume = await resumeOf(op.id);
      expect(resume).toMatchObject({ kind: "stack.restart", status: "queued" });

      fake.calls.length = 0;
      expect(await apply(resume!)).toBeUndefined();
      expect(trace()).toContain("publishAppStackRoutes");
      expect(await stackOf(stackId)).toMatchObject({ status: "running", appliedRoutesHash: routesHash });
    });

    it("a stop whose unpublish answer is lost, read while the executor still withdraws the routes: recovery waits and changes nothing, a later read settles as above", async () => {
      const { stackId } = await running();
      const routesHash = (await stackOf(stackId)).appliedRoutesHash;
      expect(routesHash).not.toBeNull();
      const published = fake.stack(stackId).routes;
      const { operation: op, backup } = await request(stackId);
      fake.failNext("unpublishAppStackRoutes", "ambiguous");
      expectParked(await apply(op));
      await transitionOperation(db(), op.id, "unknown");
      // What the executor lists in the middle of its call: the routes still published and the component running.
      fake.stack(stackId).routes = published;
      const state = statusReads();
      const parked = await snapshot(stackId, op.id);
      expect(parked.stack.appliedRoutesHash).toBe(routesHash);

      fake.calls.length = 0;
      expect(await runtime().recover(await opOf(op.id))).toBe("pending");
      expect(trace()).toEqual(["getAppStackStatus"]);
      expect(await snapshot(stackId, op.id)).toEqual(parked);
      expect((await opOf(op.id)).status).toBe("unknown");
      expect((await backupOf(backup.id)).status).toBe("running");
      expect(await resumeOf(op.id)).toBeNull();
      await expectLocked(stackId);

      // The change has ended and no route is left: the same read as in the case above.
      fake.stack(stackId).routes = [];
      state.changing = false;
      fake.calls.length = 0;
      expect(await runtime().recover(await opOf(op.id))).toBe("settled");
      expect(trace()).toEqual(["getAppStackStatus"]);
      expect((await stackOf(stackId)).appliedRoutesHash).toBeNull();
      const restart = await resumeOf(op.id);
      expect(restart).toMatchObject({ kind: "stack.restart", status: "queued" });

      fake.calls.length = 0;
      expect(await apply(restart!)).toBeUndefined();
      expect(trace()).toContain("publishAppStackRoutes");
      expect(await stackOf(stackId)).toMatchObject({ status: "running", appliedRoutesHash: routesHash });
    });

    it("a stop in doubt, read while the executor still stops the components: recovery waits instead of marking the application degraded, a later read settles it", async () => {
      const { stackId } = await running();
      const { operation: op, backup } = await request(stackId);
      fake.failNext("stopAppStack", "ambiguous");
      expectParked(await apply(op));
      await transitionOperation(db(), op.id, "unknown");
      // One component has not been stopped yet.
      fake.stack(stackId).components.get("web")!.state = "running";
      const state = statusReads();
      const parked = await snapshot(stackId, op.id);
      expect(parked.stack.status).toBe("unknown");

      fake.calls.length = 0;
      expect(await runtime().recover(await opOf(op.id))).toBe("pending");
      expect(trace()).toEqual(["getAppStackStatus"]);
      expect(await snapshot(stackId, op.id)).toEqual(parked);
      expect((await backupOf(backup.id)).status).toBe("running");
      expect(await resumeOf(op.id)).toBeNull();
      await expectLocked(stackId);

      fake.stack(stackId).components.get("web")!.state = "exited";
      state.changing = false;
      expect(await runtime().recover(await opOf(op.id))).toBe("settled");
      expect(await backupOf(backup.id)).toMatchObject({ status: "failed", problem: "interrupted" });
      expect(await resumeOf(op.id)).toMatchObject({ kind: "stack.start", status: "queued" });
      expect(await stackOf(stackId)).toMatchObject({ status: "starting", appliedRoutesHash: null });
    });

    it("a copy the executor refuses because the application is busy is closed as busy", async () => {
      const { stackId } = await stopped();
      const { operation: op, backup } = await request(stackId);
      before = (req) => {
        if (req.action === "stackStart") throw busy();
      };

      expectFailed(await apply(op), "INTERNAL_ERROR", "stack.backup");

      expect(await backupOf(backup.id)).toMatchObject({ status: "failed", problem: "site_busy" });
      expect(await resumeOf(op.id)).toBeNull();
      expect((await stackOf(stackId)).status).toBe("stopped");
    });

    it("a copy the executor refuses because its checks took too long is a failed copy, not a lost answer (#434)", async () => {
      const { stackId } = await stopped();
      const { operation: op, backup } = await request(stackId);
      before = (req) => {
        if (req.action === "stackStart") throw tooSlow();
      };

      expectFailed(await apply(op), "INTERNAL_ERROR", "stack.backup");

      // Failed at once with nothing to read afterwards: recovery has no job to close as interrupted.
      expect(await backupOf(backup.id)).toMatchObject({ status: "failed", problem: "other" });
      expect((await opOf(op.id)).status).toBe("failed");
      expect(await resumeOf(op.id)).toBeNull();
      expect((await stackOf(stackId)).status).toBe("stopped");
    });

    it("a long copy is read every five seconds until it ends", async () => {
      const { stackId } = await stopped();
      const { operation: op, backup } = await request(stackId);
      sim.holdJobs();
      let waits = 0;
      onSleep = () => {
        waits += 1;
        if (waits === 3) sim.finishHeld();
      };
      const began = clock.elapsed();

      expect(await apply(op)).toBeUndefined();

      expect(clock.elapsed() - began).toBe(3 * APP_STACK_BACKUP_POLL_MS);
      expect((await backupOf(backup.id)).status).toBe("succeeded");
    });

    it("a copy the executor no longer knows (it restarted) is closed as interrupted", async () => {
      const { stackId } = await running();
      const { operation: op, backup } = await request(stackId);
      sim.holdJobs();
      onSleep = () => {
        sim.simulateRestart();
      };

      expectFailed(await apply(op), "INTERNAL_ERROR", "stack.backup");

      expect(await backupOf(backup.id)).toMatchObject({ status: "failed", problem: "interrupted" });
      expect(await resumeOf(op.id)).toMatchObject({ kind: "stack.start" });
    });

    it("the executor stops answering: the action is parked, and recovery settles it from the job's state without a second copy", async () => {
      const { stackId } = await running();
      const { operation: op, backup } = await request(stackId);
      sim.holdJobs();
      let silent = true;
      before = (req) => {
        if (silent && req.action === "status") throw new Error("socket closed");
      };
      const began = clock.elapsed();

      expectParked(await apply(op));

      expect(clock.elapsed() - began).toBe(APP_STACK_BACKUP_POLL_GIVE_UP_MS);
      // Stopped for certain: parking leaves the application as the stop step wrote it.
      expect((await stackOf(stackId)).status).toBe("stopped");
      await transitionOperation(db(), op.id, "unknown");
      fake.calls.length = 0;
      expect(await runtime().recover(await opOf(op.id))).toBe("pending");
      silent = false;
      expect(await runtime().recover(await opOf(op.id))).toBe("pending");
      sim.finishHeld();
      expect(await runtime().recover(await opOf(op.id))).toBe("settled");

      expect(trace()).toEqual([]);
      expect(sim.appStackJobs()).toHaveLength(1);
      expect((await backupOf(backup.id)).status).toBe("succeeded");
      expect((await copiesOf(backup.id))[0]!.snapshotId).not.toBeNull();
      expect((await opOf(op.id)).status).toBe("succeeded");
      expect(await stepsOf(op.id)).toEqual(done("stack.backup"));
      expect(await resumeOf(op.id)).toMatchObject({ kind: "stack.start", status: "queued" });
    });

    it("a lease renewal that fails while the copy runs parks the backup: nothing starts the application before the copy's end is read", async () => {
      const { stackId } = await running();
      const { operation: op, backup } = await request(stackId);
      before = (req) => {
        if (req.action !== "stackStart") return;
        sim.holdJobs();
        lease.failures = 1;
      };

      expectParked(await apply(op));

      expect((await stackOf(stackId)).status).toBe("stopped");
      expect((await backupOf(backup.id)).status).toBe("running");
      expect(await resumeOf(op.id)).toBeNull();
      await expectLocked(stackId);

      before = null;
      await transitionOperation(db(), op.id, "unknown");
      expect(await runtime().recover(await opOf(op.id))).toBe("pending");
      sim.finishHeld();
      expect(await runtime().recover(await opOf(op.id))).toBe("settled");

      expect(sim.appStackJobs()).toHaveLength(1);
      expect((await backupOf(backup.id)).status).toBe("succeeded");
      expect((await opOf(op.id)).status).toBe("succeeded");
      expect(await resumeOf(op.id)).toMatchObject({ kind: "stack.start", status: "queued" });
    });

    it("where application backups cannot run, the action fails before any request leaves", async () => {
      const { stackId } = await stopped();
      const { operation: op, backup } = await request(stackId);

      expectFailed(await apply(op, runtime(fake, { ...config, runtimeBackend: "local-simulator" })), "NOT_SUPPORTED", "stack.backup");

      expect(trace()).toEqual([]);
      expect(sim.appStackJobs()).toEqual([]);
      expect(await backupOf(backup.id)).toMatchObject({ status: "failed", problem: "tool_unavailable" });
      expect(await stepsOf(op.id)).toEqual({ validate: FAILED, unpublish: SKIPPED, stop: SKIPPED, copy: SKIPPED, settle: SKIPPED });
      expect((await stackOf(stackId)).status).toBe("stopped");
    });
  });

  describe("stack.restore", () => {
    it("saves the data as they are, writes the chosen backup back and starts the application again", async () => {
      const { stackId, source } = await withBackup();
      const [sourceCopy] = await copiesOf(source.id);
      const { operation: op, backup: safety } = await request(stackId, "stack.restore", source.id);
      expect(safety).toMatchObject({ kind: "pre_restore", status: "running", resumeAfter: true });
      expect(await backupOf(source.id)).toMatchObject({ restoreStatus: "running", restoreOperationId: op.id });

      expect(await apply(op)).toBeUndefined();

      expect(trace()).toEqual(["unpublishAppStackRoutes", "stopAppStack"]);
      expect(sim.appStackJobs().slice(1)).toEqual([
        { action: "stackStart", jobId: op.id, stackId, organizationId: ORG, volumeKeys: ["data"], snapshotId: null },
        { action: "stackRestore", jobId: `${op.id}-apply`, stackId, organizationId: ORG, volumeKeys: ["data"], snapshotId: sourceCopy!.snapshotId },
      ]);
      expect((await backupOf(safety.id)).status).toBe("succeeded");
      const restored = await backupOf(source.id);
      expect(restored).toMatchObject({ status: "succeeded", restoreStatus: "succeeded", restoreProblem: null });
      expect(restored.restoredAt).not.toBeNull();
      expect((await opOf(op.id)).status).toBe("succeeded");
      expect(await stepsOf(op.id)).toEqual(done("stack.restore"));
      await resume(op.id);
      expect((await stackOf(stackId)).status).toBe("running");
    });

    it("stops the application in the applied plan's order too (#100)", async () => {
      const { stackId, source } = await withBackup();
      const { operation: op } = await request(stackId, "stack.restore", source.id);

      expect(await apply(op)).toBeUndefined();

      expect(fake.calls.find((c) => c.method === "stopAppStack")?.request).toEqual({ stackId, organizationId: ORG, order: ["web"] });
    });

    it("a stopped application is restored and stays stopped", async () => {
      const { stackId } = await stopped();
      const [sourceId] = await backups(stackId, 1);
      const { operation: op } = await request(stackId, "stack.restore", sourceId);

      expect(await apply(op)).toBeUndefined();

      expect(trace()).toEqual([]);
      expect(await stepsOf(op.id)).toEqual({ ...done("stack.restore"), unpublish: NOT_NEEDED, stop: NOT_NEEDED });
      expect(await backupOf(sourceId!)).toMatchObject({ restoreStatus: "succeeded" });
      expect((await stackOf(stackId)).status).toBe("stopped");
      expect(await resumeOf(op.id)).toBeNull();
    });

    it("without the safety backup nothing is written back: the restore fails and the application starts again", async () => {
      const { stackId, source } = await withBackup();
      const { operation: op, backup: safety } = await request(stackId, "stack.restore", source.id);
      sim.failNext("no_space");

      expectFailed(await apply(op), "INTERNAL_ERROR", "stack.restore");

      expect(sim.appStackJobs().map((j) => j.action)).toEqual(["stackStart", "stackStart"]);
      expect(await backupOf(safety.id)).toMatchObject({ status: "failed", problem: "no_space" });
      expect(await backupOf(source.id)).toMatchObject({ restoreStatus: "failed", restoreProblem: "no_space" });
      expect(await opOf(op.id)).toMatchObject({ status: "failed", errorMessage: "The restore did not finish." });
      expect(await stepsOf(op.id)).toEqual({ ...done("stack.restore"), copy: FAILED, restore: SKIPPED, settle: SKIPPED });
      expect(await resumeOf(op.id)).toMatchObject({ kind: "stack.start", status: "queued" });
    });

    it("a backup whose copies are gone cannot be written back: the application starts again untouched", async () => {
      const { stackId, source } = await withBackup();
      const { operation: op } = await request(stackId, "stack.restore", source.id);
      await db()
        .update(appStackBackupCopies)
        .set({ status: "failed", snapshotId: null, problem: "other" })
        .where(eq(appStackBackupCopies.backupId, source.id));

      expectFailed(await apply(op), "INTERNAL_ERROR", "stack.restore");

      expect(sim.appStackJobs().map((j) => j.action)).toEqual(["stackStart", "stackStart"]);
      expect(await backupOf(source.id)).toMatchObject({ restoreStatus: "failed", restoreProblem: "backup_copy_missing" });
      expect(await stepsOf(op.id)).toEqual({ ...done("stack.restore"), restore: FAILED, settle: SKIPPED });
      expect(await resumeOf(op.id)).toMatchObject({ kind: "stack.start", status: "queued" });
    });

    it("a restore the executor refuses before it starts leaves the data alone: the application starts again", async () => {
      const { stackId, source } = await withBackup();
      const { operation: op } = await request(stackId, "stack.restore", source.id);
      before = (req) => {
        if (req.action === "stackRestore") throw busy();
      };

      expectFailed(await apply(op), "INTERNAL_ERROR", "stack.restore");

      expect(await backupOf(source.id)).toMatchObject({ restoreStatus: "failed", restoreProblem: "site_busy" });
      expect(await stepsOf(op.id)).toEqual({ ...done("stack.restore"), restore: FAILED, settle: SKIPPED });
      expect(await resumeOf(op.id)).toMatchObject({ kind: "stack.start", status: "queued" });
    });

    it("a restore the executor refuses because its checks took too long is a failed restore, not a lost answer (#434)", async () => {
      const { stackId, source } = await withBackup();
      const { operation: op } = await request(stackId, "stack.restore", source.id);
      before = (req) => {
        if (req.action === "stackRestore") throw tooSlow();
      };

      expectFailed(await apply(op), "INTERNAL_ERROR", "stack.restore");

      expect(await backupOf(source.id)).toMatchObject({ restoreStatus: "failed", restoreProblem: "other" });
      expect((await opOf(op.id)).status).toBe("failed");
      expect(await resumeOf(op.id)).toMatchObject({ kind: "stack.start", status: "queued" });
    });

    it("a restore that fails while writing leaves the application stopped, with the safety backup to go back to", async () => {
      const { stackId, source } = await withBackup();
      const { operation: op, backup: safety } = await request(stackId, "stack.restore", source.id);
      before = (req) => {
        if (req.action === "stackRestore") sim.failNext("files_unreadable");
      };

      expectFailed(await apply(op), "INTERNAL_ERROR", "stack.restore");

      expect(await backupOf(source.id)).toMatchObject({ restoreStatus: "failed", restoreProblem: "files_unreadable" });
      expect((await backupOf(safety.id)).status).toBe("succeeded");
      expect(await stepsOf(op.id)).toEqual({ ...done("stack.restore"), restore: FAILED, settle: SKIPPED });
      expect(await resumeOf(op.id)).toBeNull();
      expect((await stackOf(stackId)).status).toBe("stopped");
    });

    it("a restore the executor says wrote nothing leaves the data alone: the application starts again and the data are not recorded as half written", async () => {
      const { stackId, source } = await withBackup();
      const { operation: op, backup: safety } = await request(stackId, "stack.restore", source.id);
      before = (req) => {
        if (req.action === "stackRestore") sim.failNext("wrong_key", { wroteNothing: true });
      };

      expectFailed(await apply(op), "INTERNAL_ERROR", "stack.restore");

      expect(await backupOf(source.id)).toMatchObject({ restoreStatus: "failed", restoreProblem: "wrong_key" });
      expect(await backupOf(safety.id)).toMatchObject({ status: "succeeded", leftIncomplete: false });
      expect(await stepsOf(op.id)).toEqual({ ...done("stack.restore"), restore: FAILED, settle: SKIPPED });
      expect(await resumeOf(op.id)).toMatchObject({ kind: "stack.start", status: "queued" });
      await resume(op.id);
      expect((await stackOf(stackId)).status).toBe("running");
      before = null;
      const { backup: next } = await request(stackId, "stack.restore", source.id);
      expect(next.incompleteData).toBe(false);
    });

    it("a restore that failed after it began to write, or without the mark, still leaves the application stopped and the data half written", async () => {
      const { stackId, source } = await withBackup();
      const { operation: op, backup: safety } = await request(stackId, "stack.restore", source.id);
      before = (req) => {
        // The same failure class as a marked one: only the mark decides.
        if (req.action === "stackRestore") sim.failNext("wrong_key");
      };

      expectFailed(await apply(op), "INTERNAL_ERROR", "stack.restore");

      expect(await backupOf(safety.id)).toMatchObject({ status: "succeeded", leftIncomplete: true });
      expect(await resumeOf(op.id)).toBeNull();
      expect((await stackOf(stackId)).status).toBe("stopped");
    });

    // Issue #253: the executor restores each volume in a container of its own, each under its own two hours, so a
    // restore that is still running after six hours is not a lost one when the application has several volumes.
    describe("how long a restore is followed (#253)", () => {
      // A plan lists its volumes sorted by key.
      const VOLUMES = ["cache", "data", "media"];
      /** One status read an hour apart instead of one every five seconds: the clock leaps, the executor's job stays held. */
      const leapAnHour = (onHour: (hours: number) => void) => {
        let hours = 0;
        onSleep = () => {
          clock.advance(HOUR - APP_STACK_BACKUP_POLL_MS);
          hours += 1;
          onHour(hours);
        };
      };
      /** Holds the write-back job only (the safety copy before it ends at once) and returns when it was sent. */
      const holdRestore = () => {
        const sent = { at: -1 };
        before = (req) => {
          if (req.action !== "stackRestore") return;
          sim.holdJobs();
          sent.at = clock.elapsed();
        };
        return sent;
      };

      it("a restore of three volumes that ends after six hours still settles as restored", async () => {
        const { stackId, source } = await withBackup(VOLUMES);
        const { operation: op } = await request(stackId, "stack.restore", source.id);
        holdRestore();
        leapAnHour((hours) => {
          if (hours === 7) sim.finishHeld();
        });

        expect(await apply(op)).toBeUndefined();

        expect(await backupOf(source.id)).toMatchObject({ restoreStatus: "succeeded", restoreProblem: null });
        expect((await opOf(op.id)).status).toBe("succeeded");
      });

      it("a restore of three volumes that has not ended after eight hours is parked, and its application stays locked", async () => {
        const { stackId, source } = await withBackup(VOLUMES);
        const { operation: op } = await request(stackId, "stack.restore", source.id);
        const sent = holdRestore();
        leapAnHour(() => undefined);

        expectParked(await apply(op));

        expect(clock.elapsed() - sent.at).toBe(8 * HOUR);
        expect((await backupOf(source.id)).restoreStatus).toBe("running");
        await expectLocked(stackId);
      });

      it("a second copy adds the executor's pull and one more fetch to the wait: a restore of three volumes with one is parked after ten hours", async () => {
        await setPolicyTargets(db(), policyId, [LOCAL, remote]);
        const { stackId, source } = await withBackup(VOLUMES);
        expect((await copiesOf(source.id)).map((c) => c.status)).toEqual(["succeeded", "succeeded"]);
        const { operation: op } = await request(stackId, "stack.restore", source.id);
        const sent = holdRestore();
        leapAnHour(() => undefined);

        expectParked(await apply(op));

        expect(clock.elapsed() - sent.at).toBe(10 * HOUR);
      });

      it("the wait is the executor's limits plus an hour, up to a whole hour, and never under the six hours of the other jobs", () => {
        // 2 h to fetch each volume, 4 min to pull the tool of each source, one hour more, up to a whole hour.
        expect(appStackRestorePollDeadlineMs(1, false)).toBe(6 * HOUR);
        expect(appStackRestorePollDeadlineMs(3, false)).toBe(8 * HOUR);
        expect(appStackRestorePollDeadlineMs(2, true)).toBe(8 * HOUR);
        expect(appStackRestorePollDeadlineMs(3, true)).toBe(10 * HOUR);
        // The most volumes an application may have: a larger limit must come back here and to the formula.
        expect(appStackRestorePollDeadlineMs(APP_TEMPLATE_LIMITS.volumes, true)).toBe(20 * HOUR);
        expect(appStackRestorePollDeadlineMs(1, true)).toBe(APP_STACK_BACKUP_POLL_DEADLINE_MS);
        expect(APP_STACK_BACKUP_POLL_DEADLINE_MS).toBe(6 * HOUR);
      });
    });

    describe("a second copy of the backup (ADR-0038 K5)", () => {
      /** A backup with a good copy on each of two destinations, and the restore requests that leave for the executor. */
      async function twoCopies() {
        await setPolicyTargets(db(), policyId, [LOCAL, remote]);
        const { stackId, source } = await withBackup();
        const copies = await copiesOf(source.id);
        expect(copies.map((c) => [c.targetId, c.status])).toEqual([
          [LOCAL, "succeeded"],
          [remote, "succeeded"],
        ]);
        const sent: BackupsIpcRequest[] = [];
        before = (req) => {
          if (req.action === "stackRestore") sent.push(req);
        };
        return { stackId, source, copies, sent };
      }

      /**
       * A destination the panel can no longer resolve: the legacy target, archived, while backup_settings holds no such
       * location (the one way a stored target resolves to nothing). Returns what puts the row back, since one legacy
       * target is all the table takes and the rows of this file outlive a test.
       */
      async function unresolvable(id: string): Promise<() => Promise<void>> {
        const [row] = await db().select().from(backupTargets).where(eq(backupTargets.id, id));
        await db()
          .update(backupTargets)
          .set({
            legacySettings: true,
            configJson: {},
            s3SecretCiphertextBase64: null,
            s3SecretIvBase64: null,
            s3SecretAuthTagBase64: null,
            s3SecretKeyVersion: null,
            enabled: false,
            customerSelectable: false,
            archivedAt: new Date(),
          })
          .where(eq(backupTargets.id, id));
        expect(await resolveDispatchTarget(db(), config.secretsMasterKey, id)).toBeNull();
        return async () => {
          await db()
            .update(backupTargets)
            .set({
              legacySettings: false,
              configJson: row!.configJson,
              s3SecretCiphertextBase64: row!.s3SecretCiphertextBase64,
              s3SecretIvBase64: row!.s3SecretIvBase64,
              s3SecretAuthTagBase64: row!.s3SecretAuthTagBase64,
              s3SecretKeyVersion: row!.s3SecretKeyVersion,
              enabled: row!.enabled,
              customerSelectable: row!.customerSelectable,
              archivedAt: null,
            })
            .where(eq(backupTargets.id, id));
        };
      }

      it("two good copies on two destinations: the request carries the first, and the second as its fallback, in priority order", async () => {
        const { stackId, source, copies, sent } = await twoCopies();
        const { operation: op } = await request(stackId, "stack.restore", source.id);

        expect(await apply(op)).toBeUndefined();

        const local = await resolveDispatchTarget(db(), config.secretsMasterKey, LOCAL);
        const s3 = await resolveDispatchTarget(db(), config.secretsMasterKey, remote);
        expect(sent).toHaveLength(1);
        expect(sent[0]).toMatchObject({
          action: "stackRestore",
          jobId: `${op.id}-apply`,
          snapshotId: copies[0]!.snapshotId,
          target: local,
          fallback: { snapshotId: copies[1]!.snapshotId, target: s3 },
        });
        // The first copy was good: the job never went on to the second.
        expect(sim.appStackJobs().filter((j) => j.action === "stackRestore")).toHaveLength(1);
        expect(sim.appStackJobs().filter((j) => j.action === "stackRestore")[0]).not.toHaveProperty("usedFallback");
        expect(await backupOf(source.id)).toMatchObject({ restoreStatus: "succeeded", restoreProblem: null });
      });

      it("the first copy cannot be opened and the second can: one job, one restore, and the application is restored", async () => {
        const { stackId, source, copies, sent } = await twoCopies();
        const { operation: op, backup: safety } = await request(stackId, "stack.restore", source.id);
        const queue = before!;
        before = (req) => {
          queue(req);
          // The first source is refused before any volume is touched; the second answers the same job.
          if (req.action === "stackRestore") sim.failNext("wrong_key", { wroteNothing: true });
        };

        expect(await apply(op)).toBeUndefined();

        expect(sent).toHaveLength(1);
        const jobs = sim.appStackJobs().filter((j) => j.action === "stackRestore");
        expect(jobs).toEqual([
          {
            action: "stackRestore",
            jobId: `${op.id}-apply`,
            stackId,
            organizationId: ORG,
            volumeKeys: ["data"],
            snapshotId: copies[0]!.snapshotId,
            fallbackSnapshotId: copies[1]!.snapshotId,
            usedFallback: true,
          },
        ]);
        expect(await backupOf(source.id)).toMatchObject({ restoreStatus: "succeeded", restoreProblem: null });
        expect(await backupOf(safety.id)).toMatchObject({ status: "succeeded", leftIncomplete: false });
        expect((await opOf(op.id)).status).toBe("succeeded");
        expect(await stepsOf(op.id)).toEqual(done("stack.restore"));
        expect(await resumeOf(op.id)).toMatchObject({ kind: "stack.start", status: "queued" });
      });

      it("both copies refused before any volume is touched: the restore fails with the mark and the application starts again", async () => {
        const { stackId, source } = await twoCopies();
        const { operation: op, backup: safety } = await request(stackId, "stack.restore", source.id);
        before = (req) => {
          if (req.action !== "stackRestore") return;
          sim.failNext("wrong_key", { wroteNothing: true });
          sim.failNext("unreachable", { wroteNothing: true });
        };

        expectFailed(await apply(op), "INTERNAL_ERROR", "stack.restore");

        // The class is the second source's: the job's end is the end of its last attempt.
        expect(await backupOf(source.id)).toMatchObject({ restoreStatus: "failed", restoreProblem: "unreachable" });
        expect(await backupOf(safety.id)).toMatchObject({ status: "succeeded", leftIncomplete: false });
        expect(await resumeOf(op.id)).toMatchObject({ kind: "stack.start", status: "queued" });
      });

      it("one good copy: the request has no fallback key at all", async () => {
        await setPolicyTargets(db(), policyId, [LOCAL, remote]);
        const { stackId, source } = await withBackup();
        const [, second] = await copiesOf(source.id);
        await db().update(appStackBackupCopies).set({ status: "failed", snapshotId: null, problem: "other" }).where(eq(appStackBackupCopies.id, second!.id));
        const sent: BackupsIpcRequest[] = [];
        before = (req) => {
          if (req.action === "stackRestore") sent.push(req);
        };
        const { operation: op } = await request(stackId, "stack.restore", source.id);

        expect(await apply(op)).toBeUndefined();

        expect(sent).toHaveLength(1);
        expect(Object.keys(sent[0]!).sort()).toEqual(["action", "jobId", "organizationId", "snapshotId", "stackId", "target", "volumeKeys"]);
      });

      it("the secret of the second copy's destination cannot be decrypted: the request carries the first copy alone, and the restore goes ahead", async () => {
        const { stackId, source, copies, sent } = await twoCopies();
        const [row] = await db().select().from(backupTargets).where(eq(backupTargets.id, remote));
        const { operation: op } = await request(stackId, "stack.restore", source.id);
        // The row goes bad after the safety backup has used it: the restore is the next to read it.
        const seen = fake.backups.bind(fake);
        Object.assign(fake, {
          backups: async (req: BackupsIpcRequest) => {
            const answer = await seen(req);
            if (req.action === "stackStart" && req.jobId.endsWith("-t2")) {
              await db().update(backupTargets).set({ s3SecretAuthTagBase64: Buffer.alloc(16).toString("base64") }).where(eq(backupTargets.id, remote));
            }
            return answer;
          },
        });
        try {
          expect(await apply(op)).toBeUndefined();
          await expect(resolveDispatchTarget(db(), config.secretsMasterKey, remote)).rejects.toThrow();

          expect(sent).toHaveLength(1);
          expect(sent[0]).toMatchObject({ snapshotId: copies[0]!.snapshotId, target: { kind: "local", targetId: LOCAL } });
          expect(sent[0]).not.toHaveProperty("fallback");
          expect(await backupOf(source.id)).toMatchObject({ restoreStatus: "succeeded", restoreProblem: null });
        } finally {
          await db().update(backupTargets).set({ s3SecretAuthTagBase64: row!.s3SecretAuthTagBase64 }).where(eq(backupTargets.id, remote));
        }
      });

      it("the second copy's destination no longer resolves: the request has no fallback key", async () => {
        // A destination the panel can no longer resolve is skipped, as the first one would be.
        const gone = (
          await insertS3Target(db(), config.secretsMasterKey, {
            name: "Gone",
            endpoint: "https://s3.example.test",
            region: "eu-west-1",
            bucket: "gone-bucket",
            prefix: "panel",
            accessKeyId: "AKIAEXAMPLEKEY",
            secretAccessKey: "not-a-real-key",
            customerSelectable: false,
            actorId: null,
          })
        ).id;
        await setPolicyTargets(db(), policyId, [LOCAL, gone]);
        const { stackId, source } = await withBackup();
        expect((await copiesOf(source.id)).map((c) => [c.targetId, c.status])).toEqual([
          [LOCAL, "succeeded"],
          [gone, "succeeded"],
        ]);
        const putBack = await unresolvable(gone);
        try {
          const sent: BackupsIpcRequest[] = [];
          before = (req) => {
            if (req.action === "stackRestore") sent.push(req);
          };
          const { operation: op } = await request(stackId, "stack.restore", source.id);

          expect(await apply(op)).toBeUndefined();

          expect(sent).toHaveLength(1);
          expect(sent[0]).not.toHaveProperty("fallback");
          expect(await backupOf(source.id)).toMatchObject({ restoreStatus: "succeeded" });
        } finally {
          await putBack();
        }
      });

      it("the first copy's destination no longer resolves: the second becomes the request's own source, with no fallback", async () => {
        const gone = (
          await insertS3Target(db(), config.secretsMasterKey, {
            name: "Gone first",
            endpoint: "https://s3.example.test",
            region: "eu-west-1",
            bucket: "gone-first-bucket",
            prefix: "panel",
            accessKeyId: "AKIAEXAMPLEKEY",
            secretAccessKey: "not-a-real-key",
            customerSelectable: false,
            actorId: null,
          })
        ).id;
        await setPolicyTargets(db(), policyId, [gone, LOCAL]);
        const { stackId, source } = await withBackup();
        const copies = await copiesOf(source.id);
        expect(copies.map((c) => c.targetId)).toEqual([gone, LOCAL]);
        const putBack = await unresolvable(gone);
        try {
          const sent: BackupsIpcRequest[] = [];
          before = (req) => {
            if (req.action === "stackRestore") sent.push(req);
          };
          const { operation: op } = await request(stackId, "stack.restore", source.id);

          expect(await apply(op)).toBeUndefined();

          expect(sent).toHaveLength(1);
          expect(sent[0]).toMatchObject({ snapshotId: copies[1]!.snapshotId, target: { kind: "local", targetId: LOCAL } });
          expect(sent[0]).not.toHaveProperty("fallback");
        } finally {
          await putBack();
        }
      });
    });

    it("an answer lost after a restore that wrote nothing: recovery reads the job's end and starts the application again", async () => {
      const { stackId, source } = await withBackup();
      const { operation: op, backup: safety } = await request(stackId, "stack.restore", source.id);
      let restoresSent = 0;
      before = (req) => {
        if (req.action !== "stackRestore") return;
        restoresSent += 1;
        sim.failNext("wrong_key", { wroteNothing: true });
      };
      after = (req) => {
        if (req.action === "stackRestore") throw new ControlPlaneError("OPERATION_AMBIGUOUS", "answer lost");
      };

      expectParked(await apply(op));
      expect(await resumeOf(op.id)).toBeNull();

      after = null;
      await transitionOperation(db(), op.id, "unknown");
      fake.calls.length = 0;
      expect(await runtime().recover(await opOf(op.id))).toBe("settled");

      expect(trace()).toEqual([]);
      expect(restoresSent).toBe(1);
      expect(sim.appStackJobs().filter((j) => j.action === "stackRestore")).toHaveLength(1);
      expect(await backupOf(source.id)).toMatchObject({ restoreStatus: "failed", restoreProblem: "wrong_key" });
      expect(await backupOf(safety.id)).toMatchObject({ status: "succeeded", leftIncomplete: false });
      expect(await opOf(op.id)).toMatchObject({ status: "failed", errorCode: "OPERATION_INTERRUPTED" });
      expect(await resumeOf(op.id)).toMatchObject({ kind: "stack.start", status: "queued" });
    });

    it("an answer lost after a restore that failed without the mark: recovery leaves the application stopped", async () => {
      const { stackId, source } = await withBackup();
      const { operation: op, backup: safety } = await request(stackId, "stack.restore", source.id);
      before = (req) => {
        if (req.action === "stackRestore") sim.failNext("wrong_key");
      };
      after = (req) => {
        if (req.action === "stackRestore") throw new ControlPlaneError("OPERATION_AMBIGUOUS", "answer lost");
      };

      expectParked(await apply(op));
      after = null;
      await transitionOperation(db(), op.id, "unknown");
      expect(await runtime().recover(await opOf(op.id))).toBe("settled");

      expect(await backupOf(source.id)).toMatchObject({ restoreStatus: "failed", restoreProblem: "wrong_key" });
      expect(await backupOf(safety.id)).toMatchObject({ status: "succeeded", leftIncomplete: true });
      expect(await resumeOf(op.id)).toBeNull();
      expect((await stackOf(stackId)).status).toBe("stopped");
    });

    it("an answer lost after the restore was accepted: recovery reads the job, never sends it again, and starts the application", async () => {
      const { stackId, source } = await withBackup();
      const { operation: op } = await request(stackId, "stack.restore", source.id);
      let restoresSent = 0;
      before = (req) => {
        if (req.action === "stackRestore") restoresSent += 1;
      };
      after = (req) => {
        if (req.action === "stackRestore") throw new ControlPlaneError("OPERATION_AMBIGUOUS", "answer lost");
      };

      expectParked(await apply(op));
      expect((await stackOf(stackId)).status).toBe("stopped");
      // Not closed (so not recorded as a restore that wrote nothing), and nothing starts the application yet.
      expect((await backupOf(source.id)).restoreStatus).toBe("running");
      expect(await resumeOf(op.id)).toBeNull();

      after = null;
      await transitionOperation(db(), op.id, "unknown");
      fake.calls.length = 0;
      expect(await runtime().recover(await opOf(op.id))).toBe("settled");

      expect(trace()).toEqual([]);
      expect(restoresSent).toBe(1);
      expect(sim.appStackJobs().filter((j) => j.action === "stackRestore")).toHaveLength(1);
      expect((await backupOf(source.id)).restoreStatus).toBe("succeeded");
      expect((await opOf(op.id)).status).toBe("succeeded");
      expect(await stepsOf(op.id)).toEqual(done("stack.restore"));
      expect(await resumeOf(op.id)).toMatchObject({ kind: "stack.start", status: "queued" });
    });

    it("a restore in doubt that the executor does not know stays stopped: the data may be half written", async () => {
      const { stackId, source } = await withBackup();
      const { operation: op } = await request(stackId, "stack.restore", source.id);
      before = (req) => {
        if (req.action === "stackRestore") throw new ControlPlaneError("OPERATION_AMBIGUOUS", "request lost");
      };

      expectParked(await apply(op));
      before = null;
      await transitionOperation(db(), op.id, "unknown");
      expect(await runtime().recover(await opOf(op.id))).toBe("settled");

      expect(sim.appStackJobs().filter((j) => j.action === "stackRestore")).toEqual([]);
      expect(await backupOf(source.id)).toMatchObject({ restoreStatus: "failed", restoreProblem: "interrupted" });
      expect(await opOf(op.id)).toMatchObject({ status: "failed", errorCode: "OPERATION_INTERRUPTED" });
      expect(await stepsOf(op.id)).toEqual({ ...done("stack.restore"), restore: FAILED, settle: SKIPPED });
      expect(await resumeOf(op.id)).toBeNull();
      expect((await stackOf(stackId)).status).toBe("stopped");
    });

    it.each(["succeeded", "failed"] as const)(
      "a lease renewal that fails while the restore job writes parks the restore until recovery reads the job's end (job %s)",
      async (outcome) => {
        const { stackId, source } = await withBackup();
        const { operation: op, backup: safety } = await request(stackId, "stack.restore", source.id);
        before = (req) => {
          if (req.action !== "stackRestore") return;
          sim.holdJobs();
          if (outcome === "failed") sim.failNext("no_space");
          lease.failures = 1;
        };

        expectParked(await apply(op));

        // The job may still be writing: the application stays stopped and nothing can start it.
        expect((await stackOf(stackId)).status).toBe("stopped");
        expect((await backupOf(source.id)).restoreStatus).toBe("running");
        expect(await resumeOf(op.id)).toBeNull();
        await expectLocked(stackId);

        before = null;
        await transitionOperation(db(), op.id, "unknown");
        expect(await runtime().recover(await opOf(op.id))).toBe("pending");
        await expectLocked(stackId);
        sim.finishHeld();
        expect(await runtime().recover(await opOf(op.id))).toBe("settled");

        expect(sim.appStackJobs().filter((j) => j.action === "stackRestore")).toHaveLength(1);
        expect((await backupOf(safety.id)).status).toBe("succeeded");
        if (outcome === "succeeded") {
          expect((await opOf(op.id)).status).toBe("succeeded");
          expect((await backupOf(source.id)).restoreStatus).toBe("succeeded");
          expect(await resumeOf(op.id)).toMatchObject({ kind: "stack.start", status: "queued" });
        } else {
          expect(await opOf(op.id)).toMatchObject({ status: "failed", errorCode: "OPERATION_INTERRUPTED" });
          expect(await backupOf(source.id)).toMatchObject({ restoreStatus: "failed", restoreProblem: "no_space" });
          expect(await resumeOf(op.id)).toBeNull();
          expect((await stackOf(stackId)).status).toBe("stopped");
        }
      },
    );

    it("a restore parked before anything was written back is closed as interrupted and the application starts again", async () => {
      const { stackId, source } = await withBackup();
      const { operation: op, backup: safety } = await request(stackId, "stack.restore", source.id);
      fake.failNext("stopAppStack", "ambiguous");

      expectParked(await apply(op));
      await transitionOperation(db(), op.id, "unknown");
      expect(await runtime().recover(await opOf(op.id))).toBe("settled");

      expect(sim.appStackJobs()).toHaveLength(1);
      expect(await backupOf(safety.id)).toMatchObject({ status: "failed", problem: "interrupted" });
      expect(await backupOf(source.id)).toMatchObject({ restoreStatus: "failed", restoreProblem: "interrupted" });
      expect(await opOf(op.id)).toMatchObject({ status: "failed", errorCode: "OPERATION_INTERRUPTED" });
      expect(await resumeOf(op.id)).toMatchObject({ kind: "stack.start", status: "queued" });
    });

    it("a restore parked at the stop, read while the executor still stops the components: recovery waits and closes nothing, a later read settles it", async () => {
      const { stackId, source } = await withBackup();
      const { operation: op, backup: safety } = await request(stackId, "stack.restore", source.id);
      fake.failNext("stopAppStack", "ambiguous");
      expectParked(await apply(op));
      await transitionOperation(db(), op.id, "unknown");
      fake.stack(stackId).components.get("web")!.state = "running";
      const state = statusReads();
      const parked = await snapshot(stackId, op.id);

      fake.calls.length = 0;
      expect(await runtime().recover(await opOf(op.id))).toBe("pending");
      expect(trace()).toEqual(["getAppStackStatus"]);
      expect(await snapshot(stackId, op.id)).toEqual(parked);
      expect((await backupOf(safety.id)).status).toBe("running");
      expect((await backupOf(source.id)).restoreStatus).toBe("running");
      expect(await resumeOf(op.id)).toBeNull();
      await expectLocked(stackId);

      fake.stack(stackId).components.get("web")!.state = "exited";
      state.changing = false;
      expect(await runtime().recover(await opOf(op.id))).toBe("settled");
      expect(await backupOf(safety.id)).toMatchObject({ status: "failed", problem: "interrupted" });
      expect(await backupOf(source.id)).toMatchObject({ restoreStatus: "failed", restoreProblem: "interrupted" });
      expect(await opOf(op.id)).toMatchObject({ status: "failed", errorCode: "OPERATION_INTERRUPTED" });
      expect(await resumeOf(op.id)).toMatchObject({ kind: "stack.start", status: "queued" });
    });
  });

  describe("a failed action whose close fails too (#65)", () => {
    /** The containers went down and the executor knows no route: what a read of the application finds. */
    function stopContainers(stackId: string) {
      const model = fake.stack(stackId);
      for (const component of model.components.values()) component.state = "exited";
      model.routes = [];
    }

    /** Throws when the lock is free: an action asked now is queued, as it is for a customer. */
    async function expectUnlocked(stackId: string) {
      n += 1;
      const queued = await enqueueAppStackOperationTransactional(db(), {
        organizationId: ORG,
        stackId,
        kind: "stack.start",
        requestedByUserId: null,
        idempotencyKey: `bk-${String(n)}`,
        requestHash: hex(`lifecycle ${String(n)}`),
        revision: null,
        destroyData: false,
      });
      expect(queued.operation).toMatchObject({ kind: "stack.start", status: "queued" });
    }

    /** The stop is refused for certain, then the write that closes the action throws: the application was `stopping`. */
    async function parked(kind: "stack.backup" | "stack.restore") {
      const { stackId, source } = kind === "stack.backup" ? { ...(await running()), source: null } : await withBackup();
      const { operation: op, backup } = await request(stackId, kind, source?.id ?? null);
      fake.failNext("stopAppStack", "definite");
      close.failures = 1;

      expectParked(await apply(op));

      expect(close.failures).toBe(0);
      expect((await stackOf(stackId)).status).toBe("unknown");
      expect((await opOf(op.id)).status).toBe("processing");
      await expectLocked(stackId);
      await transitionOperation(db(), op.id, "unknown");
      return { stackId, op, backup, source };
    }

    it("a backup: the application leaves stopping, and recovery reads the containers and starts no job", async () => {
      const { stackId, op, backup } = await parked("stack.backup");
      expect((await backupOf(backup.id)).status).toBe("running");
      stopContainers(stackId);
      fake.calls.length = 0;

      expect(await runtime().recover(await opOf(op.id))).toBe("settled");

      expect(trace()).toEqual(["getAppStackStatus"]);
      expect(sim.appStackJobs()).toEqual([]);
      expect(await backupOf(backup.id)).toMatchObject({ status: "failed", problem: "interrupted" });
      expect(await opOf(op.id)).toMatchObject({ status: "failed", errorCode: "OPERATION_INTERRUPTED" });
      expect(await stepsOf(op.id)).toEqual({ ...done("stack.backup"), stop: FAILED, copy: SKIPPED, settle: SKIPPED });
      // Stopped for certain: the application is started again by an operation of its own, as for any failed backup.
      expect(await resumeOf(op.id)).toMatchObject({ kind: "stack.start", status: "queued" });
      expect((await stackOf(stackId)).status).toBe("starting");
    });

    it("a restore: the safety backup and the restore row are closed, and nothing is sent", async () => {
      const { stackId, op, backup: safety, source } = await parked("stack.restore");
      expect(await backupOf(source!.id)).toMatchObject({ restoreStatus: "running" });
      stopContainers(stackId);
      fake.calls.length = 0;

      expect(await runtime().recover(await opOf(op.id))).toBe("settled");

      expect(trace()).toEqual(["getAppStackStatus"]);
      // Only the job that made the source backup: no copy and no restore of this action.
      expect(sim.appStackJobs().map((j) => j.action)).toEqual(["stackStart"]);
      expect(await backupOf(safety.id)).toMatchObject({ status: "failed", problem: "interrupted" });
      expect(await backupOf(source!.id)).toMatchObject({ restoreStatus: "failed", restoreProblem: "interrupted" });
      expect(await opOf(op.id)).toMatchObject({ status: "failed", errorCode: "OPERATION_INTERRUPTED" });
      expect(await resumeOf(op.id)).toMatchObject({ kind: "stack.start", status: "queued" });
      expect((await stackOf(stackId)).status).toBe("starting");
    });

    it("a restore that failed while writing: recovery reads the job, sends no second restore, and the application stays stopped", async () => {
      const { stackId, source } = await withBackup();
      const { operation: op, backup: safety } = await request(stackId, "stack.restore", source.id);
      before = (req) => {
        if (req.action === "stackRestore") sim.failNext("files_unreadable");
      };
      close.failures = 1;

      expectParked(await apply(op));

      // Stopped for certain before the write: parking leaves it as the stop step wrote it.
      expect((await stackOf(stackId)).status).toBe("stopped");
      expect(await backupOf(source.id)).toMatchObject({ restoreStatus: "running" });
      await transitionOperation(db(), op.id, "unknown");
      before = null;
      fake.calls.length = 0;

      expect(await runtime().recover(await opOf(op.id))).toBe("settled");

      expect(trace()).toEqual([]);
      expect(sim.appStackJobs().filter((j) => j.action === "stackRestore")).toHaveLength(1);
      expect(await backupOf(source.id)).toMatchObject({ restoreStatus: "failed", restoreProblem: "files_unreadable" });
      expect(await backupOf(safety.id)).toMatchObject({ status: "succeeded" });
      expect(await resumeOf(op.id)).toBeNull();
      expect((await stackOf(stackId)).status).toBe("stopped");
    });

    it.each(["stack.backup", "stack.restore"] as const)(
      "%s: with no executor to read, recovery closes it as interrupted instead of holding the lock for ever",
      async (kind) => {
        const { stackId, op, backup, source } = await parked(kind);
        fake.calls.length = 0;

        expect(await runtime(fake, { ...config, runtimeBackend: "local-simulator" }).recover(await opOf(op.id))).toBe("settled");

        expect(trace()).toEqual([]);
        expect(sim.appStackJobs().filter((j) => j.action !== "stackStart")).toEqual([]);
        expect(await opOf(op.id)).toMatchObject({ status: "failed", errorCode: "OPERATION_INTERRUPTED" });
        expect(await backupOf(backup.id)).toMatchObject({ status: "failed", problem: "interrupted" });
        if (source) expect(await backupOf(source.id)).toMatchObject({ restoreStatus: "failed", restoreProblem: "interrupted" });
        // Nothing was read, so nothing says what the containers do: to be checked, and no start is queued.
        expect(await resumeOf(op.id)).toBeNull();
        expect((await stackOf(stackId)).status).toBe("unknown");
        await expectUnlocked(stackId);
      },
    );
  });

  describe("a resume key another request took first (#354)", () => {
    /** What a request left behind that took the key `resume:<action>` before the key was reserved: another target of the organisation. */
    async function takeResumeKey(operationId: string): Promise<string> {
      const other = await running();
      n += 1;
      await enqueueAppStackOperationTransactional(db(), {
        organizationId: ORG,
        stackId: other.stackId,
        kind: "stack.stop",
        requestedByUserId: null,
        idempotencyKey: `resume:${operationId}`,
        requestHash: hex(`taken ${String(n)}`),
        revision: null,
        destroyData: false,
      });
      return other.stackId;
    }

    /** The starts and restarts the application was given: none, because the one the action would queue is refused. */
    const startsOf = async (stackId: string) =>
      (await db().select().from(operations).where(eq(operations.resourceId, stackId))).filter((o) => o.kind === "stack.start" || o.kind === "stack.restart");

    /** An action asked now is queued: the lock of the application is free. */
    async function expectFree(stackId: string) {
      n += 1;
      const queued = await enqueueAppStackOperationTransactional(db(), {
        organizationId: ORG,
        stackId,
        kind: "stack.start",
        requestedByUserId: null,
        idempotencyKey: `bk-${String(n)}`,
        requestHash: hex(`lifecycle ${String(n)}`),
        revision: null,
        destroyData: false,
      });
      expect(queued.operation).toMatchObject({ kind: "stack.start", status: "queued" });
    }

    async function warned<T>(work: () => Promise<T>): Promise<{ result: T; lines: string[] }> {
      const spy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      try {
        const result = await work();
        return { result, lines: spy.mock.calls.map((call) => call.map(String).join(" ")) };
      } finally {
        spy.mockRestore();
      }
    }

    function expectOneWarning(lines: string[], stackId: string, ...secrets: string[]) {
      expect(lines.map((line) => JSON.parse(line))).toEqual([{ event: "app_stack_resume_not_queued", code: "IDEMPOTENCY_CONFLICT", stackId }]);
      // The error's own message carries the key, and the key carries the operation's id.
      for (const secret of [...secrets, "resume:"]) expect(lines.join("\n")).not.toContain(secret);
    }

    it("a backup that succeeded still settles, releases the lock and leaves the application stopped", async () => {
      const { stackId } = await running();
      const { operation: op, backup } = await request(stackId);
      const taker = await takeResumeKey(op.id);

      const { result, lines } = await warned(() => apply(op));

      expect(result).toBeUndefined();
      expect(await opOf(op.id)).toMatchObject({ status: "succeeded", errorCode: null });
      expect(await stepsOf(op.id)).toEqual(done("stack.backup"));
      expect(await backupOf(backup.id)).toMatchObject({ status: "succeeded", problem: null });
      expect((await stackOf(stackId)).status).toBe("stopped");
      expect(await startsOf(stackId)).toEqual([]);
      // The key is still the other request's: nothing stored was touched.
      expect(await resumeOf(op.id)).toMatchObject({ kind: "stack.stop", resourceId: taker });
      expectOneWarning(lines, stackId, op.id);
      await expectFree(stackId);
    });

    it("a backup that failed still settles as failed and releases the lock", async () => {
      const { stackId } = await running();
      const { operation: op, backup } = await request(stackId);
      const taker = await takeResumeKey(op.id);
      sim.failNext("no_space");

      const { result, lines } = await warned(() => apply(op));

      expectFailed(result, "INTERNAL_ERROR", "stack.backup");
      expect(await opOf(op.id)).toMatchObject({ status: "failed" });
      expect(await backupOf(backup.id)).toMatchObject({ status: "failed", problem: "no_space" });
      expect((await stackOf(stackId)).status).toBe("stopped");
      expect(await startsOf(stackId)).toEqual([]);
      expect(await resumeOf(op.id)).toMatchObject({ kind: "stack.stop", resourceId: taker });
      expectOneWarning(lines, stackId, op.id);
      await expectFree(stackId);
    });

    it("a restore that succeeded still settles with its rows and releases the lock", async () => {
      const { stackId, source } = await withBackup();
      const { operation: op, backup: safety } = await request(stackId, "stack.restore", source.id);
      await takeResumeKey(op.id);

      const { result, lines } = await warned(() => apply(op));

      expect(result).toBeUndefined();
      expect(await opOf(op.id)).toMatchObject({ status: "succeeded" });
      expect(await backupOf(source.id)).toMatchObject({ status: "succeeded", restoreStatus: "succeeded", restoreProblem: null });
      expect((await backupOf(safety.id)).status).toBe("succeeded");
      expect((await stackOf(stackId)).status).toBe("stopped");
      expect((await startsOf(stackId)).filter((o) => o.idempotencyKey === `resume:${op.id}`)).toEqual([]);
      expectOneWarning(lines, stackId, op.id);
      await expectFree(stackId);
    });

    it("a resume nobody took is queued as before, with no warning", async () => {
      const { stackId } = await running();
      const { operation: op } = await request(stackId);

      const { result, lines } = await warned(() => apply(op));

      expect(result).toBeUndefined();
      expect(lines).toEqual([]);
      expect(await resumeOf(op.id)).toMatchObject({ kind: "stack.start", status: "queued", resourceId: stackId });
    });
  });

  describe("stack.prune", () => {
    it("the fourth manual backup lets the oldest go: its copy leaves the destination, then its rows; the application is not touched", async () => {
      const { stackId } = await stopped();
      const three = await backups(stackId, 3);
      expect(await listAppStackPruneCandidates(db(), new Date(START))).not.toContain(stackId);
      const [newest] = await backups(stackId, 1);
      const gone = (await copiesOf(three[0]!))[0]!.snapshotId;
      expect(await listAppStackPruneCandidates(db(), new Date(START))).toContain(stackId);

      const op = await prune(stackId);
      expect(op).toMatchObject({ organizationId: PLATFORM_OPS_ORG_ID, resourceType: "stack", lockKey: `stack:${stackId}` });
      expect(await apply(op)).toBeUndefined();

      expect(trace()).toEqual([]);
      expect(sim.appStackSnapshots(stackId)).toHaveLength(3);
      expect(sim.appStackSnapshots(stackId)).not.toContain(gone);
      expect((await listAppStackBackupsForRetention(db(), stackId)).map((b) => b.id).sort()).toEqual([three[1]!, three[2]!, newest!].sort());
      expect(await copiesOf(three[0]!)).toEqual([]);
      expect((await opOf(op.id)).status).toBe("succeeded");
      expect(await stepsOf(op.id)).toEqual(done("stack.prune"));
      expect((await stackOf(stackId)).status).toBe("stopped");
      expect(await listAppStackPruneCandidates(db(), new Date(START))).not.toContain(stackId);
    });

    it("restores that keep failing while writing never let the safety backup of the original data go", async () => {
      const { stackId, source } = await withBackup();
      // After the first failure the customer goes back to the safety backup of the original data.
      const safety = await failedRestores(stackId, source.id, 4);

      expect(await apply(await prune(stackId))).toBeUndefined();

      expect((await listAppStackBackupsForRetention(db(), stackId)).map((b) => b.id)).toEqual(expect.arrayContaining(safety));
      expect(sim.appStackSnapshots(stackId)).toHaveLength(5);
      // Only the first one copied whole data; every one of them left the data half written.
      expect(await backupOf(safety[0]!)).toMatchObject({ incompleteData: false, leftIncomplete: true });
      for (const id of safety.slice(1)) expect(await backupOf(id)).toMatchObject({ incompleteData: true, leftIncomplete: true });
      expect((await page(stackId)).goBackTo).toBe(safety[0]);

      // Going back succeeds: the data are whole again, and the rule lets the oldest safety backup go.
      const { operation: back, backup: last } = await request(stackId, "stack.restore", safety[0]!);
      expect(await apply(back)).toBeUndefined();
      expect(await backupOf(last.id)).toMatchObject({ incompleteData: true, leftIncomplete: false });
      expect((await page(stackId)).goBackTo).toBeNull();
      expect(await apply(await prune(stackId))).toBeUndefined();
      expect((await listAppStackBackupsForRetention(db(), stackId)).map((b) => b.id)).not.toContain(safety[0]);
    });

    it("a start after a restore that failed while writing takes the data as they are: weeks later nothing points back to before", async () => {
      const { stackId, source } = await withBackup();
      const safety = await failedRestores(stackId, source.id, 4);
      expect((await page(stackId)).goBackTo).toBe(safety[0]);

      // The customer starts the application with its data as they are, and it runs for weeks.
      await lifecycle(stackId, "stack.start");
      clock.advance(21 * DAY);
      expect((await page(stackId)).goBackTo).toBeNull();

      // The safety backup of the data before the failed restore counts like any other: the fourth newest goes.
      expect(await listAppStackPruneCandidates(db(), new Date(clock.now()))).toContain(stackId);
      expect(await apply(await prune(stackId))).toBeUndefined();
      const kept = (await listAppStackBackupsForRetention(db(), stackId)).map((b) => b.id);
      expect(kept).not.toContain(safety[0]);
      expect(kept).toEqual(expect.arrayContaining(safety.slice(1)));
    });

    it("a start that fails takes nothing: the page still points back, and the clean-up keeps the safety backup of whole data", async () => {
      const { stackId, source } = await withBackup();
      const safety = await failedRestores(stackId, source.id, 4);

      // The customer presses «Avvia»; the executor refuses it before any part runs, and the start fails.
      n += 1;
      const { operation: start } = await enqueueAppStackOperationTransactional(db(), {
        organizationId: ORG,
        stackId,
        kind: "stack.start",
        requestedByUserId: null,
        idempotencyKey: `bk-${String(n)}`,
        requestHash: hex(`lifecycle ${String(n)}`),
        revision: null,
        destroyData: false,
      });
      fake.failNext("startAppStackComponent", "definite", "STACK_BUSY");
      expect(await apply(start!)).toBeInstanceOf(ControlPlaneError);
      expect((await opOf(start!.id)).status).toBe("failed");

      expect((await page(stackId)).goBackTo).toBe(safety[0]);
      expect(await apply(await prune(stackId))).toBeUndefined();
      expect((await listAppStackBackupsForRetention(db(), stackId)).map((b) => b.id)).toContain(safety[0]);

      // The next restore copies the same half written data; failing too, the page still names the backup of whole data.
      const { operation: next, backup: nextSafety } = await request(stackId, "stack.restore", safety[0]!);
      expect(nextSafety.incompleteData).toBe(true);
      before = (req) => {
        if (req.action === "stackRestore") sim.failNext("no_space");
      };
      expectFailed(await apply(next), "INTERNAL_ERROR", "stack.restore");
      before = null;
      expect((await page(stackId)).goBackTo).toBe(safety[0]);
    });

    it("a backup made by hand while the data are half written is marked, and writing it back keeps the safety backup of whole data", async () => {
      const { stackId, source } = await withBackup();
      const safety = await failedRestores(stackId, source.id, 4);

      const { operation, backup: manual } = await request(stackId);
      expect(await apply(operation)).toBeUndefined();
      expect(await backupOf(manual.id)).toMatchObject({ kind: "manual", incompleteData: true });
      expect((await page(stackId)).backups.find((b) => b.id === manual.id)?.incompleteData).toBe(true);

      // Writing it back succeeds but brings the half written data back: the page points back, the clean-up keeps it.
      const { operation: back, backup: last } = await request(stackId, "stack.restore", manual.id);
      expect(await apply(back)).toBeUndefined();
      expect(await backupOf(last.id)).toMatchObject({ incompleteData: true, leftIncomplete: true });
      expect((await page(stackId)).goBackTo).toBe(safety[0]);
      expect(await apply(await prune(stackId))).toBeUndefined();
      expect((await listAppStackBackupsForRetention(db(), stackId)).map((b) => b.id)).toContain(safety[0]);
    });

    it("a restore that succeeds in writing back a copy of half written data keeps the safety backup of whole data", async () => {
      const { stackId, source } = await withBackup();
      const safety = await failedRestores(stackId, source.id, 4);

      // The customer writes back the newest safety backup, a copy of half written data, and it succeeds.
      const { operation: op, backup: last } = await request(stackId, "stack.restore", safety.at(-1)!);
      expect(await apply(op)).toBeUndefined();
      expect(await backupOf(last.id)).toMatchObject({ incompleteData: true, leftIncomplete: true });
      expect((await stackOf(stackId)).status).toBe("stopped");

      // The data are still half written: the page points back, and the fifth newest safety backup stays.
      expect((await page(stackId)).goBackTo).toBe(safety[0]);
      expect(await apply(await prune(stackId))).toBeUndefined();
      expect((await listAppStackBackupsForRetention(db(), stackId)).map((b) => b.id)).toContain(safety[0]);
    });

    it("data a failed restore left are whole again once the application ran, and stay half written after a restore refused before writing", async () => {
      const { stackId, source } = await withBackup();
      const { operation: first, backup: firstSafety } = await request(stackId, "stack.restore", source.id);
      before = (req) => {
        if (req.action === "stackRestore") sim.failNext("no_space");
      };
      expectFailed(await apply(first), "INTERNAL_ERROR", "stack.restore");
      before = null;
      // The customer starts it anyway and stops it: the data are taken as they are.
      await lifecycle(stackId, "stack.start");
      await lifecycle(stackId, "stack.stop");
      const { operation: second, backup: secondSafety } = await request(stackId, "stack.restore", firstSafety.id);
      expect(secondSafety.incompleteData).toBe(false);
      expect(await apply(second)).toBeUndefined();

      const { operation: third } = await request(stackId, "stack.restore", source.id);
      before = (req) => {
        if (req.action === "stackRestore") sim.failNext("no_space");
      };
      expectFailed(await apply(third), "INTERNAL_ERROR", "stack.restore");
      const { operation: fourth, backup: fourthSafety } = await request(stackId, "stack.restore", source.id);
      expect(fourthSafety.incompleteData).toBe(true);
      // Refused before anything was written: the data stay as the third restore left them.
      before = (req) => {
        if (req.action === "stackRestore") throw busy();
      };
      expectFailed(await apply(fourth), "INTERNAL_ERROR", "stack.restore");
      before = null;
      expect(await backupOf(fourthSafety.id)).toMatchObject({ incompleteData: true, leftIncomplete: true });
      const { backup: fifthSafety } = await request(stackId, "stack.restore", source.id);
      expect(fifthSafety.incompleteData).toBe(true);
    });

    it("a destination that fails keeps the rows: the clean-up fails and the next one finishes the work", async () => {
      const { stackId } = await stopped();
      await backups(stackId, 4);
      const op = await prune(stackId);
      sim.failNext("unreachable");

      expectFailed(await apply(op), "INTERNAL_ERROR", "stack.prune");

      expect(await listAppStackBackupsForRetention(db(), stackId)).toHaveLength(4);
      expect(sim.appStackSnapshots(stackId)).toHaveLength(4);
      expect(await opOf(op.id)).toMatchObject({ status: "failed", errorMessage: "Old backups could not be removed." });
      expect(await stepsOf(op.id)).toEqual({ ...done("stack.prune"), expire: FAILED, settle: SKIPPED });

      expect(await apply(await prune(stackId))).toBeUndefined();
      expect(await listAppStackBackupsForRetention(db(), stackId)).toHaveLength(3);
      expect(sim.appStackSnapshots(stackId)).toHaveLength(3);
    });

    describe("a copy that lost its snapshot id (#90)", () => {
      type Forget = Extract<BackupsIpcRequest, { action: "stackForget" }>;
      const forgets: Forget[] = [];
      const watching = () => {
        forgets.length = 0;
        before = (req) => {
          if (req.action === "stackForget") forgets.push(req);
        };
      };

      /**
       * A backup whose copy ran to the end in the repository, then the executor restarted and forgot the job: the
       * copy is closed as interrupted with no snapshot id. Aged past the retention period.
       */
      async function lostCopy(stackId: string): Promise<{ backupId: string; jobId: string }> {
        const { operation, backup } = await request(stackId);
        after = (req) => {
          if (req.action !== "stackStart") return;
          void sim.handle({ action: "status", jobId: req.jobId });
          sim.simulateRestart();
        };
        expectFailed(await apply(operation), "INTERNAL_ERROR", "stack.backup");
        after = null;
        const [copy] = await copiesOf(backup.id);
        expect(copy).toMatchObject({ status: "failed", problem: "interrupted", snapshotId: null });
        await db()
          .update(appStackBackups)
          .set({ startedAt: new Date(START - 30 * DAY) })
          .where(eq(appStackBackups.id, backup.id));
        return { backupId: backup.id, jobId: copy!.jobId! };
      }

      it("the snapshot it left is found by its job's tag and forgotten, then the rows go", async () => {
        const { stackId } = await stopped();
        const { backupId, jobId } = await lostCopy(stackId);
        expect(sim.appStackSnapshots(stackId)).toHaveLength(1);
        watching();

        expect(await listAppStackPruneCandidates(db(), new Date(START))).toContain(stackId);
        expect(await apply(await prune(stackId))).toBeUndefined();

        expect(forgets).toHaveLength(1);
        expect(forgets[0]).toMatchObject({ stackId, jobIds: [jobId] });
        expect(forgets[0]?.snapshotIds).toBeUndefined();
        expect(sim.appStackSnapshots(stackId)).toEqual([]);
        expect(await copiesOf(backupId)).toEqual([]);
        expect(await listAppStackBackupsForRetention(db(), stackId)).toEqual([]);
        expect(await listAppStackPruneCandidates(db(), new Date(START))).not.toContain(stackId);
      });

      it("a destination that fails keeps the rows: the next clean-up finds the snapshot again", async () => {
        const { stackId } = await stopped();
        const { backupId, jobId } = await lostCopy(stackId);
        const op = await prune(stackId);
        sim.failNext("unreachable");

        expectFailed(await apply(op), "INTERNAL_ERROR", "stack.prune");

        expect(sim.appStackSnapshots(stackId)).toHaveLength(1);
        expect(await copiesOf(backupId)).toHaveLength(1);
        expect(await listAppStackBackupsForRetention(db(), stackId)).toHaveLength(1);
        expect(await listAppStackPruneCandidates(db(), new Date(START))).toContain(stackId);

        watching();
        expect(await apply(await prune(stackId))).toBeUndefined();
        expect(forgets).toHaveLength(1);
        expect(forgets[0]).toMatchObject({ jobIds: [jobId] });
        expect(sim.appStackSnapshots(stackId)).toEqual([]);
        expect(await listAppStackBackupsForRetention(db(), stackId)).toEqual([]);
      });

      it("goes in the request of the snapshot ids of the same destination, and a copy with no job id is only a row", async () => {
        const { stackId } = await stopped();
        const four = await backups(stackId, 4);
        const excess = (await copiesOf(four[0]!))[0]!.snapshotId!;
        const { jobId } = await lostCopy(stackId);
        const { backupId: unnamed } = await lostCopy(stackId);
        await db().update(appStackBackupCopies).set({ jobId: null }).where(eq(appStackBackupCopies.backupId, unnamed));
        watching();

        expect(await apply(await prune(stackId))).toBeUndefined();

        expect(forgets).toHaveLength(1);
        expect(forgets[0]?.snapshotIds).toEqual([excess]);
        expect(forgets[0]?.jobIds).toEqual([jobId]);
        expect(await copiesOf(unnamed)).toEqual([]);
        expect((await listAppStackBackupsForRetention(db(), stackId)).map((b) => b.id).sort()).toEqual(four.slice(1).sort());
      });
    });

    it("a deleted application keeps its backups for the retention period, then every copy and row goes", async () => {
      const { stackId } = await stopped();
      await backups(stackId, 2);
      await db()
        .update(appStacks)
        .set({ status: "deleted", deletedAt: new Date(START) })
        .where(eq(appStacks.id, stackId));
      const { retentionDays } = await getPolicy(db(), "default_site");
      const later = (retentionDays ?? 14) * DAY + DAY;
      expect(await listAppStackPruneCandidates(db(), new Date(START))).not.toContain(stackId);
      expect(await listAppStackPruneCandidates(db(), new Date(START + later))).toContain(stackId);

      clock.advance(later);
      expect(await apply(await prune(stackId))).toBeUndefined();

      expect(await listAppStackBackupsForRetention(db(), stackId)).toEqual([]);
      expect(sim.appStackSnapshots(stackId)).toEqual([]);
      expect((await listAppStackBackupRetentionScopes(db())).map((s) => s.stackId)).not.toContain(stackId);
    });

    it("rows an interrupted action left open are closed, and the application is not moved", async () => {
      const { stackId } = await stopped();
      const [sourceId] = await backups(stackId, 1);
      const { operation: lost, backup: safety } = await request(stackId, "stack.restore", sourceId);
      // The worker's last resort: the operation ends without the handler's own settlement.
      await transitionOperation(db(), lost.id, "processing");
      await transitionOperation(db(), lost.id, "failed", { errorCode: "INTERNAL_ERROR", errorMessage: "lost" });
      expect(await listAppStackPruneCandidates(db(), new Date(START))).toContain(stackId);

      expect(await apply(await prune(stackId))).toBeUndefined();

      expect(await backupOf(safety.id)).toMatchObject({ status: "failed", problem: "interrupted" });
      expect(await backupOf(sourceId!)).toMatchObject({ status: "succeeded", restoreStatus: "failed", restoreProblem: "interrupted" });
      expect((await stackOf(stackId)).status).toBe("stopped");
      expect(await listAppStackPruneCandidates(db(), new Date(START))).not.toContain(stackId);
    });

    it("a key another request already took fails only that application's clean-up, with one line and no key (#354)", async () => {
      const first = await stopped();
      const second = await stopped();
      const key = `app-prune:${first.stackId}:2026-11-15`;
      expect(await enqueueAppStackPrune(db(), first.stackId, key)).toBe(true);
      const spy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      try {
        // The key names the clean-up of another application: the repository refuses it, and the night goes on.
        expect(await enqueueAppStackPrune(db(), second.stackId, key)).toBe(false);
        expect(spy.mock.calls.map((call) => JSON.parse(String(call[0])))).toEqual([
          { event: "app_stack_prune_not_queued", code: "IDEMPOTENCY_CONFLICT", stackId: second.stackId },
        ]);
        expect(spy.mock.calls.flat().join("\n")).not.toContain("app-prune:");
        // A replay of its own key is not a conflict: nothing new is queued and nothing is written.
        spy.mockClear();
        expect(await enqueueAppStackPrune(db(), first.stackId, key)).toBe(false);
        expect(spy).not.toHaveBeenCalled();
      } finally {
        spy.mockRestore();
      }
      const platformOps = () => db().select().from(operations).where(and(eq(operations.resourceId, second.stackId), eq(operations.organizationId, PLATFORM_OPS_ORG_ID)));
      expect(await platformOps()).toEqual([]);
      // Another night's key for the same application is free.
      expect(await enqueueAppStackPrune(db(), second.stackId, `app-prune:${second.stackId}:2026-11-16`)).toBe(true);
      expect(await platformOps()).toHaveLength(1);
    });

    it("is not queued while a backup holds the application, and an interrupted clean-up simply fails", async () => {
      const { stackId } = await stopped();
      const { operation: held } = await request(stackId);
      expect(await enqueueAppStackPrune(db(), stackId)).toBe(false);
      expect(await apply(held)).toBeUndefined();

      const op = await prune(stackId);
      await transitionOperation(db(), op.id, "processing");
      await transitionOperation(db(), op.id, "unknown");
      expect(await runtime().recover(await opOf(op.id))).toBe("settled");

      expect(await opOf(op.id)).toMatchObject({ status: "failed", errorCode: "OPERATION_INTERRUPTED" });
      expect(await stepsOf(op.id)).toEqual({ validate: SKIPPED, expire: SKIPPED, settle: SKIPPED });
      expect((await stackOf(stackId)).status).toBe("stopped");
    });
  });

  describe("stack.download (#61)", () => {
    /** The download request of a good backup, as the administrator's service queues it. */
    function ask(stackId: string, backupId: string, targetId = LOCAL) {
      n += 1;
      return enqueueAppStackDownloadTransactional(db(), {
        stackId,
        backupId,
        targetId,
        requestedByUserId: null,
        idempotencyKey: `bk-${String(n)}`,
        requestHash: hex(`download ${String(n)}`),
      });
    }

    /** A running application with one good backup and a download queued for it. */
    async function queued() {
      const { stackId, source } = await withBackup();
      const [copy] = await copiesOf(source.id);
      const { operation } = await ask(stackId, source.id);
      return { stackId, source, snapshotId: copy!.snapshotId!, op: operation };
    }

    /** A download parked while its job runs (held): unknown, the lock still held. */
    async function parked() {
      const made = await queued();
      before = (req) => {
        if (req.action !== "stackArchive") return;
        sim.holdJobs();
        lease.failures = 1;
      };
      expectParked(await apply(made.op));
      before = null;
      await transitionOperation(db(), made.op.id, "unknown");
      return made;
    }

    it("reads the snapshot in the repository and leaves the application as it is: nothing stops, nothing starts, no volume is read", async () => {
      const { stackId, source, snapshotId, op } = await queued();

      expect(await apply(op)).toBeUndefined();

      expect(trace()).toEqual([]);
      expect(sim.appStackArchives()).toEqual([{ jobId: op.id, stackId, snapshotId }]);
      expect(sim.appStackJobs().filter((j) => j.jobId === op.id)).toEqual([]);
      const row = await backupOf(source.id);
      expect(row).toMatchObject({ archiveOperationId: op.id, archiveStatus: "ready", archiveProblem: null, archiveTargetId: LOCAL });
      expect(row.archiveReadyUntil!.getTime()).toBeGreaterThan(Date.now());
      expect(await opOf(op.id)).toMatchObject({ status: "succeeded" });
      expect(await stepsOf(op.id)).toEqual(done("stack.download"));
      expect((await stackOf(stackId)).status).toBe("running");
      // The lock is free again, and no operation was queued to start the application.
      expect(await resumeOf(op.id)).toBeNull();
      expect((await db().select().from(operations).where(eq(operations.resourceId, stackId))).filter((o) => o.status === "queued")).toEqual([]);
    });

    describe("the clean-up that forgets only some copies of an expired backup (#61 review)", () => {
      /** An expired backup with a good copy on each destination, an archive made from the copy at `from`, and the forgets of `refused`. */
      async function archived(from: string, refused: "local" | "remote") {
        await setPolicyTargets(db(), policyId, [LOCAL, remote]);
        const { stackId } = await stopped();
        const [oldest] = await backups(stackId, 4);
        expect((await copiesOf(oldest!)).map((c) => c.targetId)).toEqual([LOCAL, remote]);
        const { operation } = await ask(stackId, oldest!, from);
        expect(await apply(operation)).toBeUndefined();
        expect(await backupOf(oldest!)).toMatchObject({ archiveOperationId: operation.id, archiveStatus: "ready", archiveTargetId: from });
        const discards: string[] = [];
        before = (req) => {
          if (req.action === "discardArchive") discards.push(req.jobId);
          // The destination that refuses keeps its copy, so the backup and its row stay for the next night.
          if (req.action === "stackForget" && ("kind" in req.target && req.target.kind === "local") === (refused === "local")) {
            sim.failNext("unreachable");
          }
        };
        expectFailed(await apply(await prune(stackId)), "INTERNAL_ERROR", "stack.prune");
        return { stackId, oldest: oldest!, operation, discards };
      }

      it("the copy the archive was made from is forgotten while the other stays: the archive is released and the row stops offering it", async () => {
        const { oldest, operation, discards } = await archived(LOCAL, "remote");

        expect((await copiesOf(oldest)).map((c) => c.targetId)).toEqual([remote]);
        expect(discards).toEqual([operation.id]);
        expect(await backupOf(oldest)).toMatchObject({
          archiveOperationId: null,
          archiveStatus: null,
          archiveProblem: null,
          archiveReadyUntil: null,
          archiveTargetId: null,
        });
      });

      it("the copy the archive was made from stays: so does the archive", async () => {
        const { oldest, operation, discards } = await archived(LOCAL, "local");

        expect((await copiesOf(oldest)).map((c) => c.targetId)).toEqual([LOCAL]);
        expect(discards).toEqual([]);
        expect(await backupOf(oldest)).toMatchObject({ archiveOperationId: operation.id, archiveStatus: "ready", archiveTargetId: LOCAL });
      });
    });

    it("a stopped application is downloaded as it is", async () => {
      const { stackId } = await stopped();
      const { operation, backup } = await request(stackId);
      expect(await apply(operation)).toBeUndefined();
      const [copy] = await copiesOf(backup.id);
      fake.calls.length = 0;
      const { operation: op } = await ask(stackId, backup.id);

      expect(await apply(op)).toBeUndefined();

      expect(trace()).toEqual([]);
      expect(sim.appStackArchives().map((a) => a.snapshotId)).toEqual([copy!.snapshotId]);
      expect((await stackOf(stackId)).status).toBe("stopped");
    });

    it("an archive that cannot be made fails with the executor's problem, and the application is untouched", async () => {
      const { stackId, source, op } = await queued();
      before = (req) => {
        if (req.action === "stackArchive") sim.failNext("no_space");
      };

      expectFailed(await apply(op), "INTERNAL_ERROR", "stack.download");

      expect(await backupOf(source.id)).toMatchObject({ archiveStatus: "failed", archiveProblem: "no_space", archiveReadyUntil: null });
      expect(await opOf(op.id)).toMatchObject({ status: "failed", errorCode: "INTERNAL_ERROR", errorMessage: APP_STACK_BACKUP_FAILED_TEXT["stack.download"] });
      expect(await stepsOf(op.id)).toEqual({ validate: ["succeeded", APP_STACK_BACKUP_STEP_DONE_TEXT.validate], prepare: FAILED, settle: SKIPPED });
      expect(trace()).toEqual([]);
      expect((await stackOf(stackId)).status).toBe("running");
      expect(await resumeOf(op.id)).toBeNull();
    });

    it("a request the executor refuses because the application's lane is busy fails as busy", async () => {
      const { stackId, source, op } = await queued();
      const release = sim.holdAppStackLane(stackId)!;

      expectFailed(await apply(op), "INTERNAL_ERROR", "stack.download");
      release();

      expect(await backupOf(source.id)).toMatchObject({ archiveStatus: "failed", archiveProblem: "site_busy" });
      expect(await stepsOf(op.id)).toEqual({ validate: ["succeeded", APP_STACK_BACKUP_STEP_DONE_TEXT.validate], prepare: FAILED, settle: SKIPPED });
    });

    it("where application backups cannot run, it fails before any request leaves", async () => {
      const { source, op } = await queued();

      expectFailed(await apply(op, runtime(fake, { ...config, runtimeBackend: "local-simulator" })), "NOT_SUPPORTED", "stack.download");

      expect(sim.appStackArchives()).toEqual([]);
      expect(await backupOf(source.id)).toMatchObject({ archiveStatus: "failed", archiveProblem: "tool_unavailable" });
      expect(await stepsOf(op.id)).toEqual({ validate: FAILED, prepare: SKIPPED, settle: SKIPPED });
    });

    it("an archive another request took the place of is not made", async () => {
      const { source, op } = await queued();
      // Another request replaced the mark (the application keeps one archive).
      await db().update(appStackBackups).set({ archiveOperationId: "op_other" }).where(eq(appStackBackups.id, source.id));

      expectFailed(await apply(op), "INTERNAL_ERROR", "stack.download");

      expect(sim.appStackArchives()).toEqual([]);
      expect(await backupOf(source.id)).toMatchObject({ archiveOperationId: "op_other", archiveStatus: "preparing" });
      expect(await stepsOf(op.id)).toEqual({ validate: FAILED, prepare: SKIPPED, settle: SKIPPED });
    });

    it("a copy that is no longer good fails the archive without a request", async () => {
      const { source, op } = await queued();
      await db().update(appStackBackupCopies).set({ status: "failed", problem: "other" }).where(eq(appStackBackupCopies.backupId, source.id));

      expectFailed(await apply(op), "INTERNAL_ERROR", "stack.download");

      expect(sim.appStackArchives()).toEqual([]);
      expect(await backupOf(source.id)).toMatchObject({ archiveStatus: "failed", archiveProblem: "backup_copy_missing" });
    });

    it("a lost answer parks the operation; recovery reads the job by its id, never sends it again, and settles the archive", async () => {
      const { stackId, source, op } = await queued();
      after = (req) => {
        if (req.action === "stackArchive") throw new ControlPlaneError("OPERATION_AMBIGUOUS", "answer lost");
      };

      expectParked(await apply(op));
      expect(await backupOf(source.id)).toMatchObject({ archiveStatus: "preparing" });
      await expectLocked(stackId);
      // In doubt about the download, not about the application: it was never touched.
      expect((await stackOf(stackId)).status).toBe("running");

      after = null;
      await transitionOperation(db(), op.id, "unknown");
      expect(await runtime().recover(await opOf(op.id))).toBe("settled");

      expect(sim.appStackArchives()).toHaveLength(1);
      expect(await backupOf(source.id)).toMatchObject({ archiveStatus: "ready", archiveProblem: null });
      expect(await opOf(op.id)).toMatchObject({ status: "succeeded" });
      expect(await stepsOf(op.id)).toEqual(done("stack.download"));
      expect(trace()).toEqual([]);
    });

    it("recovery waits for a job that still runs, and writes nothing meanwhile", async () => {
      const { source, op } = await parked();
      const waiting = await opOf(op.id);

      expect(await runtime().recover(await opOf(op.id))).toBe("pending");

      expect(await opOf(op.id)).toEqual(waiting);
      expect(await backupOf(source.id)).toMatchObject({ archiveStatus: "preparing" });
      sim.finishHeld();
      expect(await runtime().recover(await opOf(op.id))).toBe("settled");
      expect(await backupOf(source.id)).toMatchObject({ archiveStatus: "ready" });
    });

    it("a job the executor no longer knows (it restarted) fails the archive as interrupted", async () => {
      const { stackId, source, op } = await queued();
      before = (req) => {
        if (req.action === "stackArchive") throw new ControlPlaneError("OPERATION_AMBIGUOUS", "request lost");
      };
      expectParked(await apply(op));
      before = null;
      await transitionOperation(db(), op.id, "unknown");

      expect(await runtime().recover(await opOf(op.id))).toBe("settled");

      expect(sim.appStackArchives()).toEqual([]);
      expect(await backupOf(source.id)).toMatchObject({ archiveStatus: "failed", archiveProblem: "interrupted", archiveReadyUntil: null });
      expect(await opOf(op.id)).toMatchObject({ status: "failed", errorCode: "OPERATION_INTERRUPTED" });
      expect(await stepsOf(op.id)).toEqual({ validate: ["succeeded", APP_STACK_BACKUP_STEP_DONE_TEXT.validate], prepare: FAILED, settle: SKIPPED });
      expect(await getAppStackLockHolder(db(), stackId)).toBeNull();
    });

    it("a job that still runs past the time allowed fails the archive as a timeout", async () => {
      const { source, op } = await parked();
      await db()
        .update(operations)
        .set({ startedAt: new Date(clock.now() - APP_STACK_BACKUP_POLL_DEADLINE_MS - 1) })
        .where(eq(operations.id, op.id));

      expect(await runtime().recover(await opOf(op.id))).toBe("settled");

      expect(await backupOf(source.id)).toMatchObject({ archiveStatus: "failed", archiveProblem: "timeout" });
      expect(await opOf(op.id)).toMatchObject({ status: "failed" });
    });

    it("a job whose status cannot be read for the whole bound is closed as not confirmed, and the archive fails as interrupted", async () => {
      const { stackId, source, op } = await parked();
      const reads = new RecoveryReadBound(() => clock.now());
      before = (req) => {
        if (req.action === "status") throw Object.assign(new Error("down"), { code: "INTERNAL_ERROR" });
      };

      expect(await runtime().recover(await opOf(op.id), reads)).toBe("pending");
      clock.advance(RECOVERY_READ_GIVE_UP_MS);
      expect(await runtime().recover(await opOf(op.id), reads)).toBe("unconfirmed");

      expect(await opOf(op.id)).toMatchObject({ status: "failed", errorCode: "OPERATION_AMBIGUOUS", errorMessage: RECOVERY_UNCONFIRMED_TEXT });
      expect(await backupOf(source.id)).toMatchObject({ archiveStatus: "failed", archiveProblem: "interrupted", archiveReadyUntil: null });
      expect(await stepsOf(op.id)).toEqual({ validate: ["succeeded", APP_STACK_BACKUP_STEP_DONE_TEXT.validate], prepare: FAILED, settle: SKIPPED });
      expect((await stackOf(stackId)).status).toBe("running");
      expect(await resumeOf(op.id)).toBeNull();
    });

    it("the break-glass unlock closes it the same way: the archive fails as interrupted", async () => {
      const { stackId, source, op } = await parked();

      await unlockOperationBreakGlass(db(), { operationId: op.id, reason: "checked by hand" });

      expect(await opOf(op.id)).toMatchObject({ status: "failed" });
      expect(await backupOf(source.id)).toMatchObject({ archiveStatus: "failed", archiveProblem: "interrupted" });
      expect(await getAppStackLockHolder(db(), stackId)).toBeNull();
    });
  });

  describe("in the outbox worker", () => {
    it("a backup of one application that is still copying does not hold up a restart of another", async () => {
      const a = await stopped();
      const b = await running();
      // The tests above ran their operations by hand: their events are not this worker's.
      await db().update(outboxEvents).set({ status: "published" }).where(eq(outboxEvents.status, "pending"));
      const { operation: backup } = await request(a.stackId);
      n += 1;
      const { operation: restart } = await enqueueAppStackOperationTransactional(db(), {
        organizationId: ORG,
        stackId: b.stackId,
        kind: "stack.restart",
        requestedByUserId: null,
        idempotencyKey: `bk-${String(n)}`,
        requestHash: hex(`lifecycle ${String(n)}`),
        revision: null,
        destroyData: false,
      });
      sim.holdJobs();
      // The copy ends once the restart has ended, or after 100 reads of its state if the restart is still waiting.
      let released: "after the restart" | "restart still waiting" | null = null;
      let waits = 0;
      clock.sleep = async (ms) => {
        clock.advance(ms);
        await new Promise((resolve) => setTimeout(resolve, 2));
        if (released !== null) return;
        const restarted = (await opOf(restart!.id)).status === "succeeded";
        if (!restarted && ++waits < 100) return;
        released = restarted ? "after the restart" : "restart still waiting";
        sim.finishHeld();
      };
      const worker = new OutboxWorkerService(
        dbClient,
        fake,
        {} as unknown as HostAgentPort,
        config,
        {} as unknown as SiteProvisioner,
        {} as unknown as SiteDomainsApplier,
        {} as unknown as SiteFilesApplier,
        undefined,
        undefined,
        undefined,
        runtime(),
      );

      await worker.processPendingOnce();
      await worker.stop();

      expect(released).toBe("after the restart");
      expect((await opOf(restart!.id)).status).toBe("succeeded");
      expect((await stackOf(b.stackId)).status).toBe("running");
      expect((await opOf(backup.id)).status).toBe("succeeded");
      expect(sim.appStackSnapshots(a.stackId)).toHaveLength(1);
    });
  });

  describe("a recovery read that keeps failing (issue #183)", () => {
    const MINUTE = 60_000;
    const coded = (code: string) => Object.assign(new Error(`executor said ${code}`), { code });
    const schemaError = (): unknown => z.object({ state: z.literal("running") }).safeParse({ state: "lost" }).error;
    const bound = () => new RecoveryReadBound(() => clock.now());
    const unconfirmed = (operationId: string) =>
      db()
        .select()
        .from(auditEvents)
        .where(and(eq(auditEvents.targetId, operationId), eq(auditEvents.action, RECOVERY_UNCONFIRMED_AUDIT_ACTION)));
    /** Only reads: nothing the application or the backup jobs would act on. */
    const writes = (requests: readonly BackupsIpcRequest[]) => [
      ...trace().filter((m) => !m.startsWith("get")),
      ...requests.filter((r) => r.action !== "status").map((r) => r.action),
    ];

    /** Every status read of a job throws `fault.err` while it is not null; every backup request is recorded. */
    function faulty(fault: { err: unknown }): BackupsIpcRequest[] {
      const seen: BackupsIpcRequest[] = [];
      before = (req) => {
        seen.push(req);
        if (req.action === "status" && fault.err !== null) throw fault.err;
      };
      return seen;
    }

    /** A backup parked while its copy job runs (held): unknown, the application stopped and locked. */
    async function parkedCopy() {
      const { stackId } = await running();
      const { operation: op, backup } = await request(stackId);
      before = (req) => {
        if (req.action !== "stackStart") return;
        sim.holdJobs();
        lease.failures = 1;
      };
      expectParked(await apply(op));
      before = null;
      await transitionOperation(db(), op.id, "unknown");
      fake.calls.length = 0;
      return { stackId, op, backup };
    }

    function worker(): OutboxWorkerService {
      const w = new OutboxWorkerService(
        dbClient,
        fake,
        {} as unknown as HostAgentPort,
        config,
        {} as unknown as SiteProvisioner,
        {} as unknown as SiteDomainsApplier,
        {} as unknown as SiteFilesApplier,
        undefined,
        undefined,
        undefined,
        runtime(),
      );
      w.recoveryReads = bound();
      return w;
    }

    it("a copy whose job cannot be read for the whole bound is closed as not confirmed: copy interrupted, application left stopped, nothing sent", async () => {
      const { stackId, op, backup } = await parkedCopy();
      const fault: { err: unknown } = { err: coded("INTERNAL_ERROR") };
      const seen = faulty(fault);
      const w = worker();

      await w.recoverUnknownOperations();
      clock.advance(RECOVERY_READ_GIVE_UP_MS - 1);
      fault.err = new SyntaxError("Unexpected token < in JSON");
      await w.recoverUnknownOperations();
      expect((await opOf(op.id)).status).toBe("unknown");
      await expectLocked(stackId);

      clock.advance(1);
      await w.recoverUnknownOperations();

      expect(await opOf(op.id)).toMatchObject({ status: "failed", errorCode: "OPERATION_AMBIGUOUS", errorMessage: RECOVERY_UNCONFIRMED_TEXT });
      expect(await stepsOf(op.id)).toEqual({ ...done("stack.backup"), copy: FAILED, settle: SKIPPED });
      // The rows a job the executor no longer knows gets: interrupted. The job may still run: nothing starts the application.
      expect(await backupOf(backup.id)).toMatchObject({ status: "failed", problem: "interrupted" });
      expect((await copiesOf(backup.id)).map((c) => [c.status, c.problem])).toEqual([["failed", "interrupted"]]);
      expect((await stackOf(stackId)).status).toBe("stopped");
      expect(await resumeOf(op.id)).toBeNull();
      const audits = await unconfirmed(op.id);
      expect(audits).toHaveLength(1);
      expect(audits[0]!.details).toEqual({
        operationId: op.id,
        kind: "stack.backup",
        resourceType: "stack",
        resourceId: stackId,
        minutesWaited: 30,
        failure: "unexpected_error",
      });
      const events = await db().select().from(outboxEvents);
      expect(events.filter((e) => (e.payload as { operationId?: string }).operationId === op.id).map((e) => e.status)).toEqual(["failed"]);
      expect(seen.filter((r) => r.action === "status" && r.jobId === op.id)).toHaveLength(3);
      expect(writes(seen)).toEqual([]);
      expect(sim.appStackJobs()).toHaveLength(1);

      // A second pass finds nothing in doubt: no read, no row.
      const closed = await opOf(op.id);
      await w.recoverUnknownOperations();
      expect(seen.filter((r) => r.action === "status" && r.jobId === op.id)).toHaveLength(3);
      expect(await opOf(op.id)).toEqual(closed);
      expect(await unconfirmed(op.id)).toHaveLength(1);
      expect(w.recoveryReads.size).toBe(0);
      // The lock is free as after any failed operation; the executor refuses a start while the job is awake (STACK_BUSY).
      n += 1;
      const next = await enqueueAppStackOperationTransactional(db(), {
        organizationId: ORG,
        stackId,
        kind: "stack.start",
        requestedByUserId: null,
        idempotencyKey: `bk-${String(n)}`,
        requestHash: hex(`lifecycle ${String(n)}`),
        revision: null,
        destroyData: false,
      });
      expect(next.operation).toMatchObject({ kind: "stack.start", status: "queued" });
    });

    it("an executor that cannot be reached never closes it, however long; the job's end read later settles it", async () => {
      const { stackId, op, backup } = await parkedCopy();
      const honest = [coded("DOCKER_ENGINE_UNAVAILABLE"), Object.assign(coded("OPERATION_AMBIGUOUS"), { ambiguousOutcome: true }), busy()];
      const fault: { err: unknown } = { err: honest[0] };
      const seen = faulty(fault);
      const reads = bound();

      for (let pass = 0; pass < 48; pass += 1) {
        fault.err = honest[pass % honest.length];
        expect(await runtime().recover(await opOf(op.id), reads)).toBe("pending");
        clock.advance(30 * MINUTE);
      }
      expect((await opOf(op.id)).status).toBe("unknown");
      await expectLocked(stackId);
      expect(reads.size).toBe(0);

      fault.err = null;
      sim.finishHeld();
      expect(await runtime().recover(await opOf(op.id), reads)).toBe("settled");
      expect((await opOf(op.id)).status).toBe("succeeded");
      expect((await backupOf(backup.id)).status).toBe("succeeded");
      expect(await unconfirmed(op.id)).toHaveLength(0);
      expect(writes(seen)).toEqual([]);
    });

    it("a readable answer that the job still runs starts the count again", async () => {
      const { op } = await parkedCopy();
      const fault: { err: unknown } = { err: coded("INTERNAL_ERROR") };
      faulty(fault);
      const reads = bound();
      const pass = async () => runtime().recover(await opOf(op.id), reads);

      expect(await pass()).toBe("pending");
      clock.advance(20 * MINUTE);
      fault.err = null; // the job reads as running
      expect(await pass()).toBe("pending");
      clock.advance(20 * MINUTE);
      fault.err = coded("NOT_FOUND");
      expect(await pass()).toBe("pending");
      clock.advance(29 * MINUTE);
      expect(await pass()).toBe("pending");
      expect((await opOf(op.id)).status).toBe("unknown");
      clock.advance(MINUTE);
      expect(await pass()).toBe("unconfirmed");

      expect(await opOf(op.id)).toMatchObject({ status: "failed", errorCode: "OPERATION_AMBIGUOUS" });
      expect((await unconfirmed(op.id))[0]!.details).toMatchObject({ minutesWaited: 30, failure: "error_code" });
    });

    it("a readable answer that a job ended starts the count again, even when the next read of the pass fails", async () => {
      // Two destinations: the first copy's job is held, the second's was never sent.
      await setPolicyTargets(db(), policyId, [LOCAL, remote]);
      const { op, backup } = await parkedCopy();
      const failing = new Set([op.id, `${op.id}-t2`]);
      before = (req) => {
        if (req.action === "status" && failing.has(req.jobId)) throw coded("INTERNAL_ERROR");
      };
      const reads = bound();
      const pass = async () => runtime().recover(await opOf(op.id), reads);

      expect(await pass()).toBe("pending");
      clock.advance(20 * MINUTE);
      failing.delete(op.id);
      sim.finishHeld();
      expect(await pass()).toBe("pending");
      expect((await copiesOf(backup.id)).map((c) => c.status)).toEqual(["succeeded", "running"]);
      clock.advance(15 * MINUTE);
      expect(await pass()).toBe("pending");
      expect((await opOf(op.id)).status).toBe("unknown");
      expect(await unconfirmed(op.id)).toHaveLength(0);

      clock.advance(15 * MINUTE);
      expect(await pass()).toBe("unconfirmed");
      expect((await unconfirmed(op.id))[0]!.details).toMatchObject({ minutesWaited: 30 });
      // The copy saved before stays saved.
      expect((await copiesOf(backup.id)).map((c) => [c.status, c.problem])).toEqual([
        ["succeeded", null],
        ["failed", "interrupted"],
      ]);
    });

    it("a restore whose job cannot be read once sent is closed as not confirmed: the data may be half written, nothing starts, nothing is sent again", async () => {
      const { stackId, source } = await withBackup();
      const { operation: op, backup: safety } = await request(stackId, "stack.restore", source.id);
      before = (req) => {
        if (req.action !== "stackRestore") return;
        sim.holdJobs();
        lease.failures = 1;
      };
      expectParked(await apply(op));
      before = null;
      await transitionOperation(db(), op.id, "unknown");
      fake.calls.length = 0;
      const seen = faulty({ err: schemaError() });
      const reads = bound();

      expect(await runtime().recover(await opOf(op.id), reads)).toBe("pending");
      clock.advance(RECOVERY_READ_GIVE_UP_MS);
      expect(await runtime().recover(await opOf(op.id), reads)).toBe("unconfirmed");

      expect(await opOf(op.id)).toMatchObject({ status: "failed", errorCode: "OPERATION_AMBIGUOUS", errorMessage: RECOVERY_UNCONFIRMED_TEXT });
      expect(await stepsOf(op.id)).toEqual({ ...done("stack.restore"), restore: FAILED, settle: SKIPPED });
      expect(await backupOf(source.id)).toMatchObject({ restoreStatus: "failed", restoreProblem: "interrupted" });
      // The job was sent: the safety backup says the data may be half written, and the application stays stopped.
      expect(await backupOf(safety.id)).toMatchObject({ status: "succeeded", leftIncomplete: true });
      expect((await stackOf(stackId)).status).toBe("stopped");
      expect(await resumeOf(op.id)).toBeNull();
      expect(sim.appStackJobs().filter((j) => j.action === "stackRestore")).toHaveLength(1);
      expect(writes(seen)).toEqual([]);
      expect((await unconfirmed(op.id))[0]!.details).toMatchObject({ kind: "stack.restore", minutesWaited: 30, failure: "unreadable_answer" });
    });

    it("an application whose state cannot be read after its stop was lost is closed and left to be checked", async () => {
      const { stackId } = await running();
      const { operation: op, backup } = await request(stackId);
      fake.failNext("stopAppStack", "ambiguous");
      expectParked(await apply(op));
      await transitionOperation(db(), op.id, "unknown");
      fake.calls.length = 0;
      Object.assign(fake, {
        getAppStackStatus: async () => {
          fake.calls.push({ method: "getAppStackStatus", request: { organizationId: ORG, stackId } });
          throw coded("HOST_POLICY_DENIED");
        },
      });
      const seen = faulty({ err: null });
      const reads = bound();

      expect(await runtime().recover(await opOf(op.id), reads)).toBe("pending");
      clock.advance(RECOVERY_READ_GIVE_UP_MS);
      expect(await runtime().recover(await opOf(op.id), reads)).toBe("unconfirmed");

      expect(await opOf(op.id)).toMatchObject({ status: "failed", errorCode: "OPERATION_AMBIGUOUS", errorMessage: RECOVERY_UNCONFIRMED_TEXT });
      // Neither running nor stopped for certain: the state the page shows as to be checked.
      expect((await stackOf(stackId)).status).toBe("unknown");
      expect(await backupOf(backup.id)).toMatchObject({ status: "failed", problem: "interrupted" });
      expect(await resumeOf(op.id)).toBeNull();
      expect(trace()).toEqual(["getAppStackStatus", "getAppStackStatus"]);
      expect(writes(seen)).toEqual([]);
      expect((await unconfirmed(op.id))[0]!.details).toMatchObject({ kind: "stack.backup", failure: "error_code" });
    });

    it("an application the executor keeps answering as being changed is waited for, however long: the answer ends the count of failed reads", async () => {
      const { stackId } = await running();
      const { operation: op, backup } = await request(stackId);
      fake.failNext("stopAppStack", "ambiguous");
      expectParked(await apply(op));
      await transitionOperation(db(), op.id, "unknown");
      fake.stack(stackId).components.get("web")!.state = "running";
      const state = statusReads();
      state.fault = coded("INTERNAL_ERROR");
      const reads = bound();

      // A read that failed 20 minutes ago counts towards the bound; an answer, whatever it says, ends that count.
      expect(await runtime().recover(await opOf(op.id), reads)).toBe("pending");
      expect(reads.size).toBe(1);
      clock.advance(20 * MINUTE);
      state.fault = null;
      const parked = await snapshot(stackId, op.id);

      for (let minute = 0; minute <= 31; minute += 1) {
        expect(await runtime().recover(await opOf(op.id), reads), `minute ${String(minute)}`).toBe("pending");
        clock.advance(MINUTE);
      }

      expect(reads.size).toBe(0);
      expect(await snapshot(stackId, op.id)).toEqual(parked);
      expect(await unconfirmed(op.id)).toHaveLength(0);
      // The count started again: one failed read right after is not 30 minutes of failures.
      state.fault = coded("INTERNAL_ERROR");
      expect(await runtime().recover(await opOf(op.id), reads)).toBe("pending");
      expect((await opOf(op.id)).status).toBe("unknown");
      expect(await unconfirmed(op.id)).toHaveLength(0);

      state.fault = null;
      state.changing = false;
      fake.stack(stackId).components.get("web")!.state = "exited";
      expect(await runtime().recover(await opOf(op.id), reads)).toBe("settled");
      expect(reads.size).toBe(0);
      expect(await opOf(op.id)).toMatchObject({ status: "failed", errorCode: "OPERATION_INTERRUPTED" });
      expect(await backupOf(backup.id)).toMatchObject({ status: "failed", problem: "interrupted" });
      expect(await unconfirmed(op.id)).toHaveLength(0);
    });

    it("an operation unlocked by hand between the last failed read and the closing is closed once: the unlock settled its rows, the closing writes none", async () => {
      const { op, backup } = await parkedCopy();
      let unlockNow = false;
      Object.assign(fake, {
        backups: async (req: BackupsIpcRequest) => {
          if (req.action !== "status") return sim.handle(req);
          if (unlockNow) await unlockOperationBreakGlass(db(), { operationId: op.id, reason: "checked by hand" });
          throw coded("INTERNAL_ERROR");
        },
      });
      const reads = bound();

      expect(await runtime().recover(await opOf(op.id), reads)).toBe("pending");
      clock.advance(RECOVERY_READ_GIVE_UP_MS);
      unlockNow = true;
      expect(await runtime().recover(await opOf(op.id), reads)).toBe("pending");

      expect(await opOf(op.id)).toMatchObject({ status: "failed", errorCode: "OPERATION_AMBIGUOUS", errorMessage: BREAK_GLASS_UNLOCK_TEXT });
      expect(await unconfirmed(op.id)).toHaveLength(0);
      // The unlock settled the copies as the closing does (issue #201); the closing that found it ended wrote none.
      expect(await backupOf(backup.id)).toMatchObject({ status: "failed", problem: "interrupted" });
      expect((await copiesOf(backup.id)).map((c) => c.status)).toEqual(["failed"]);
    });
  });
});
