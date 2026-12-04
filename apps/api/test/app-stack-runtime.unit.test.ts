import { createHash, randomBytes } from "node:crypto";
import {
  APP_STACK_STEPS_BY_KIND,
  ApprovedStackPlanSchema,
  StoredStackPlanSchema,
  type AppStackOperationKind,
  type AppStackPlanComponentV1,
  type AppStackPlanComponentV2,
  type AppStackRouteWire,
  type ApprovedStackPlan,
} from "@hosting-panel/contracts";
import {
  addAppStackDomainsTransactional,
  appStackComponents,
  appStackDeployments,
  appStackDomains,
  appStackRevisions,
  appStacks,
  appStackSecrets,
  appStackVolumes,
  createAppStackTransactional,
  createAppTemplate,
  createDatabaseClient,
  enqueueAppStackOperationTransactional,
  enqueueAppStackResumeTransactional,
  eq,
  hostAllocations,
  hosts,
  listLargeAppStackWritableLayers,
  newAppEntityId,
  operations,
  operationSteps,
  organizations,
  platformInstallations,
  recordAppStackComponentHealthTransactional,
  repairOrphanedAppStackStatusesTransactional,
  setAppStackSecretTransactional,
  sql,
  transitionOperation,
  updateAppTemplate,
  type AppStackWriteResult,
  type DatabaseClient,
  type NewAppStackRevision,
} from "@hosting-panel/database";
import { Phase1DisabledDockerExecutor, type DockerExecutorPort } from "@hosting-panel/executor-contracts";
import { computeAppStackComponentHash, computeAppStackPlanHash } from "@hosting-panel/hosting-domain";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { readAppStackAlerts } from "../src/app-stacks/app-stack-alerts.js";
import type { AppStackLinksApplier } from "../src/app-stacks/app-stack-links-applier.js";
import { AppStackRuntime } from "../src/app-stacks/app-stack-runtime.js";
import {
  APP_STACK_FAILURE,
  APP_STACK_HEALTH_BUDGET_MS,
  APP_STACK_HEALTH_POLL_MS,
  APP_STACK_NO_ADDRESS_TEXT,
  APP_STACK_ROUTES_KEY_PREFIX,
  APP_STACK_STEP_DONE_TEXT,
  APP_STACK_STEP_FAILED_TEXT,
  APP_STACK_STEP_NOT_NEEDED_TEXT,
  APP_STACK_STEP_SKIPPED_TEXT,
  APP_STACK_START_INCOMPLETE_TEXT,
  APP_STACK_UNCERTAIN_TEXT,
  appStackFailureOf,
  appStackRoutesHash,
} from "../src/app-stacks/app-stack-runtime-policy.js";
import { ControlPlaneError } from "../src/common/control-plane.error.js";
import type { ControlPlaneRuntimeConfig } from "../src/tokens.js";
import { FakeStackExecutor } from "./support/fake-stack-executor.js";

// RT3: AppStackRuntime called directly (no worker) on PGlite with the scripted fake executor and a fake clock whose
// sleep advances time, so a 10-minute readiness budget elapses in microseconds.

const ORG = "org_rt3";
const ALLOC = "alloc_rt3";
const NGINX = `nginxinc/nginx-unprivileged@sha256:${"a".repeat(64)}`;
const MEMCACHED = `memcached@sha256:${"b".repeat(64)}`;
const START = Date.UTC(2026, 10, 22, 12);
const hex = (seed: string) => createHash("sha256").update(seed).digest("hex");
type Json = Record<string, unknown>;

function component(key: string, patch: Partial<AppStackPlanComponentV1> = {}): AppStackPlanComponentV1 {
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
    ...patch,
  };
}
const CACHE = component("cache", {
  image: MEMCACHED,
  expose: [11211],
  healthcheck: { kind: "tcp", port: 11211, intervalSeconds: 10, timeoutSeconds: 3 },
});
const WEB = component("web", { dependsOn: ["cache"], volumes: [{ volumeKey: "data", containerPath: "/app/data", readOnly: false }] });
const INGRESS = [{ componentKey: "web", port: 8080 }];

describe("AppStackRuntime (RT3)", () => {
  let dbClient: DatabaseClient;
  let versionId = "";
  let n = 0;
  let fake: ReturnType<typeof FakeStackExecutor.create>;
  let clock: { now(): number; sleep(ms: number): Promise<void>; elapsed(): number };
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
  const runtime = (executor: DockerExecutorPort = fake, cfg: ControlPlaneRuntimeConfig = config) =>
    new AppStackRuntime(dbClient, executor, cfg, clock);

  function revision(stackId: string, components: AppStackPlanComponentV1[], ingress = INGRESS): NewAppStackRevision {
    const revisionId = newAppEntityId("srev");
    const volumes = [...new Set(components.flatMap((c) => c.volumes.map((v) => v.volumeKey)))].sort().map((key) => ({ key }));
    const base = { schemaVersion: 1 as const, stackId, organizationId: ORG, hostAllocationId: ALLOC, templateVersionId: versionId, revisionId, components, volumes, ingress };
    const plan: ApprovedStackPlan = { ...base, planHash: computeAppStackPlanHash(base) };
    expect(ApprovedStackPlanSchema.safeParse(plan).success).toBe(true);
    return {
      revisionId,
      templateVersionId: versionId,
      plan,
      planHash: plan.planHash,
      componentKeys: components.map((c) => c.key),
      volumeKeys: volumes.map((v) => v.key),
      cpuMilli: 250 * components.length,
      memoryBytes: 134217728 * components.length,
      parameters: [],
    };
  }

  async function create(components: AppStackPlanComponentV1[], ingress = INGRESS, make = revision) {
    n += 1;
    const stackId = newAppEntityId("stk");
    const rev = make(stackId, components, ingress);
    const write = await createAppStackTransactional(db(), {
      stackId,
      organizationId: ORG,
      hostAllocationId: ALLOC,
      templateVersionId: versionId,
      name: `Stack ${String(n)}`,
      createdBy: null,
      idempotencyKey: `rt3-${String(n)}`,
      requestHash: hex(`create ${String(n)}`),
      deploy: rev,
    });
    return { stackId, rev, write };
  }

  function enqueue(stackId: string, kind: AppStackOperationKind, rev: NewAppStackRevision | null = null, destroyData = false, componentKey?: string) {
    n += 1;
    return enqueueAppStackOperationTransactional(db(), {
      organizationId: ORG,
      stackId,
      kind,
      requestedByUserId: null,
      idempotencyKey: `rt3-${String(n)}`,
      requestHash: hex(`enqueue ${String(n)}`),
      revision: rev,
      destroyData,
      ...(componentKey === undefined ? {} : { componentKey }),
    });
  }

  /** What the worker does around apply: processing first, then the handler; returns what it threw. */
  async function run(write: AppStackWriteResult, rt = runtime(), payload?: Json): Promise<unknown> {
    const op = write.operation!;
    await transitionOperation(db(), op.id, "processing");
    try {
      await rt.apply(op, payload ?? { operationId: op.id, stackId: write.stack.id, deploymentId: write.deployment!.id, revisionId: write.deployment!.revisionId });
      return undefined;
    } catch (err) {
      return err;
    }
  }

  const trace = () => fake.calls.map((c) => (c.componentKey ? `${c.method}:${c.componentKey}` : c.method));
  const stackOf = async (id: string) => (await db().select().from(appStacks).where(eq(appStacks.id, id)))[0]!;
  const opOf = async (id: string) => (await db().select().from(operations).where(eq(operations.id, id)))[0]!;
  const deploymentOf = async (write: AppStackWriteResult) =>
    (await db().select().from(appStackDeployments).where(eq(appStackDeployments.id, write.deployment!.id)))[0]!;
  const stepsOf = async (write: AppStackWriteResult) =>
    Object.fromEntries(
      (await db().select().from(operationSteps).where(eq(operationSteps.operationId, write.operation!.id))).map((s) => [s.key, [s.status, s.message]]),
    );
  const healthOf = async (stackId: string) =>
    Object.fromEntries(
      (await db().select().from(appStackComponents).where(eq(appStackComponents.stackId, stackId))).map((c) => [c.componentKey, c.health]),
    );
  const bodiesOf = async (stackId: string) =>
    Object.fromEntries(
      (await db().select().from(appStackComponents).where(eq(appStackComponents.stackId, stackId))).map((c) => [c.componentKey, c.bodyCurrent]),
    );
  const LAYER = 3_000_000_000;
  const sizesOf = async (stackId: string) =>
    Object.fromEntries(
      (await db().select().from(appStackComponents).where(eq(appStackComponents.stackId, stackId))).map((c) => [c.componentKey, c.writableBytes === null ? null : Number(c.writableBytes)]),
    );
  /** A running application whose components all have a measured writable layer, as the observer left them (#47). */
  async function measured(components = [CACHE, WEB]) {
    const created = await running(components);
    await db()
      .update(appStackComponents)
      .set({ writableBytes: LAYER, writableObservedAt: new Date(START - 3_600_000) })
      .where(eq(appStackComponents.stackId, created.stackId));
    return created;
  }
  const volumesOf = async (stackId: string) =>
    Object.fromEntries((await db().select().from(appStackVolumes).where(eq(appStackVolumes.stackId, stackId))).map((v) => [v.volumeKey, v.status]));
  const addDomain = (stackId: string, componentKey = "web") =>
    addAppStackDomainsTransactional(db(), {
      organizationId: ORG,
      stackId,
      entries: [{ hostname: `app${String(n)}.example.test`, componentKey, internalPort: 8080 }],
    });
  const done = (kind: AppStackOperationKind) => Object.fromEntries(APP_STACK_STEPS_BY_KIND[kind].map((k) => [k, ["succeeded", APP_STACK_STEP_DONE_TEXT[k]]]));
  const expectFailure = (err: unknown, problem: keyof typeof APP_STACK_FAILURE) => {
    expect(err).toBeInstanceOf(ControlPlaneError);
    expect((err as ControlPlaneError).code).toBe(APP_STACK_FAILURE[problem].code);
    expect((err as ControlPlaneError).message).toBe(APP_STACK_FAILURE[problem].text);
  };
  /**
   * A delete refused at its removal has withdrawn the addresses and stopped the application, and the engine takes the
   * containers before it looks at a network: it says the delete did not finish, never "this action was not done" (#325).
   */
  const expectDeleteUnfinished = (err: unknown, problem: keyof typeof APP_STACK_FAILURE) => {
    const { code, text } = appStackFailureOf(problem, "stack.delete", "remove");
    expect(err).toBeInstanceOf(ControlPlaneError);
    expect((err as ControlPlaneError).code).toBe(code);
    expect((err as ControlPlaneError).message).toBe(text);
    expect(text).toMatch(/already be stopped or unreachable/i);
    expect(text).toMatch(/asking for the delete again finishes it/i);
    expect(text).not.toMatch(/this action was not done/i);
    return text;
  };

  /** A first deploy brought to running (with a web address on `web`), the fake's trace cleared afterwards. */
  async function running(components = [CACHE, WEB], domain = true) {
    const created = await create(components);
    if (domain) await addDomain(created.stackId);
    expect(await run(created.write)).toBeUndefined();
    expect((await stackOf(created.stackId)).status).toBe("running");
    fake.calls.length = 0;
    return created;
  }

  beforeAll(async () => {
    dbClient = createDatabaseClient({ mode: "pglite" });
    await dbClient.migrate();
    await db().insert(platformInstallations).values({ id: "pin_rt3", name: "Platform" });
    await db().insert(hosts).values({
      id: "hst_rt3",
      platformInstallationId: "pin_rt3",
      name: "rt3-host",
      hostname: "panel.rt3.example",
      ipv4Address: "10.0.0.63",
      totalCpuMilli: 4000,
      totalMemoryBytes: "4000000000",
      totalStorageBytes: "100000000000",
    });
    await db().insert(organizations).values({ id: ORG, platformInstallationId: "pin_rt3", name: ORG, slug: "org-rt3" });
    await db().insert(hostAllocations).values({ id: ALLOC, hostId: "hst_rt3", organizationId: ORG, status: "active" });
    const template = await createAppTemplate(db(), {
      slug: "rt3-demo",
      name: "rt3-demo",
      description: null,
      category: "web",
      createdBy: null,
      firstVersion: { source: "source rt3", specVersion: 1, compiledSchema: {}, specHash: hex("rt3") },
    });
    await updateAppTemplate(db(), { templateId: template.template.id, enabled: true });
    versionId = template.version.id;
  }, 120_000);

  afterAll(async () => {
    await dbClient.close();
  });

  beforeEach(() => {
    fake = FakeStackExecutor.create();
    let t = START;
    clock = { now: () => t, sleep: async (ms) => {
      t += ms;
    }, elapsed: () => t - START };
  });

  describe("stack.deploy", () => {
    it("(1) A14: two components in dependency order, readiness polled, routes published once after health", async () => {
      const { stackId, rev, write } = await create([CACHE, WEB]);
      await addDomain(stackId);
      fake.holdUnhealthy("cache", 2);

      expect(await run(write)).toBeUndefined();

      expect(trace()).toEqual([
        "pullAppStackImage",
        "pullAppStackImage",
        "prepareAppStack",
        "createAppStackComponents",
        "startAppStackComponent:cache",
        "getAppStackStatus",
        "getAppStackStatus",
        "getAppStackStatus",
        "startAppStackComponent:web",
        "getAppStackStatus",
        "getAppStackStatus",
        "publishAppStackRoutes",
      ]);
      expect(fake.calls.slice(0, 2).map((c) => (c.request as { image: string }).image)).toEqual([MEMCACHED, NGINX]);
      expect(clock.elapsed()).toBe(10_000);
      const routes: AppStackRouteWire[] = [
        { componentKey: "web", internalPort: 8080, hosts: [{ hostname: `app${String(n)}.example.test`, tls: false, httpsRedirect: false, redirectTo: null }] },
      ];
      expect(fake.stack(stackId).routes).toEqual(routes);

      const stack = await stackOf(stackId);
      expect(stack.status).toBe("running");
      expect(stack.appliedRevisionId).toBe(rev.revisionId);
      expect(stack.appliedRoutesHash).toBe(appStackRoutesHash(routes));
      expect(await deploymentOf(write)).toMatchObject({ status: "succeeded", problem: null });
      expect((await deploymentOf(write)).endedAt).not.toBeNull();
      expect((await opOf(write.operation!.id)).status).toBe("succeeded");
      expect(await stepsOf(write)).toEqual(done("stack.deploy"));
      expect(await healthOf(stackId)).toEqual({ cache: "healthy", web: "healthy" });
      expect(await volumesOf(stackId)).toEqual({ data: "present" });
      const [domain] = await db().select().from(appStackDomains).where(eq(appStackDomains.stackId, stackId));
      expect(domain!.status).toBe("active");
    });

    it("(2) no web address: the publish step says so and no route call is made", async () => {
      const { stackId, write } = await create([CACHE, WEB]);
      expect(await run(write)).toBeUndefined();
      expect(trace()).not.toContain("publishAppStackRoutes");
      expect(trace()).not.toContain("unpublishAppStackRoutes");
      expect((await stepsOf(write))["publish"]).toEqual(["succeeded", APP_STACK_NO_ADDRESS_TEXT]);
      const stack = await stackOf(stackId);
      expect(stack.status).toBe("running");
      expect(stack.appliedRoutesHash).toBeNull();
    });

    it("(3) A15: a dependency that never becomes healthy keeps its dependents stopped; the budget ends the deploy", async () => {
      const { stackId, rev, write } = await create([CACHE, WEB]);
      await addDomain(stackId);
      fake.holdUnhealthy("cache");

      expectFailure(await run(write), "STACK_HEALTH_TIMEOUT");

      expect(trace()).not.toContain("startAppStackComponent:web");
      expect(trace()).not.toContain("publishAppStackRoutes");
      expect(trace()).not.toContain("removeAppStackComponents");
      expect(clock.elapsed()).toBeGreaterThanOrEqual(APP_STACK_HEALTH_BUDGET_MS);
      expect(clock.elapsed()).toBeLessThan(APP_STACK_HEALTH_BUDGET_MS + 10_000);
      const stack = await stackOf(stackId);
      expect(stack.status).toBe("failed");
      expect(stack.appliedRevisionId).toBe(rev.revisionId);
      expect(await deploymentOf(write)).toMatchObject({ status: "failed", problem: "STACK_HEALTH_TIMEOUT" });
      expect(await opOf(write.operation!.id)).toMatchObject({
        status: "failed",
        errorCode: "DOCKER_ENGINE_UNAVAILABLE",
        errorMessage: APP_STACK_FAILURE.STACK_HEALTH_TIMEOUT.text,
      });
      const steps = await stepsOf(write);
      expect(steps["start"]).toEqual(["succeeded", APP_STACK_START_INCOMPLETE_TEXT]);
      expect(steps["health"]).toEqual(["failed", APP_STACK_STEP_FAILED_TEXT]);
      expect(steps["publish"]).toEqual(["skipped", APP_STACK_STEP_SKIPPED_TEXT]);
      expect(steps["settle"]).toEqual(["skipped", APP_STACK_STEP_SKIPPED_TEXT]);
      expect(await healthOf(stackId)).toEqual({ cache: "unhealthy", web: "stopped" });
      // First deploy: everything is kept so the logs stay readable.
      expect([...fake.stack(stackId).components.keys()]).toEqual(["cache", "web"]);
      expect(fake.stack(stackId).volumes.has("data")).toBe(true);
    });

    it("(4) an unhealthy accessory: degraded, the operation succeeds, the healthy ingress target is published", async () => {
      const { stackId, write } = await create([CACHE, component("web")]);
      await addDomain(stackId);
      fake.setHealth("cache", "unhealthy");

      expect(await run(write)).toBeUndefined();

      expect(trace().filter((c) => c === "publishAppStackRoutes")).toHaveLength(1);
      expect(fake.stack(stackId).routes.map((r) => r.componentKey)).toEqual(["web"]);
      const stack = await stackOf(stackId);
      expect(stack.status).toBe("degraded");
      expect(stack.appliedRoutesHash).not.toBeNull();
      expect(await deploymentOf(write)).toMatchObject({ status: "succeeded", problem: "STACK_HEALTH_TIMEOUT" });
      expect((await opOf(write.operation!.id)).status).toBe("succeeded");
      expect(await healthOf(stackId)).toEqual({ cache: "unhealthy", web: "healthy" });
    });

    it("(5) an image the executor refuses: nothing after the pull, HOST_POLICY_DENIED", async () => {
      const { stackId, write } = await create([CACHE, WEB]);
      fake.failNext("pullAppStackImage", "definite", "STACK_IMAGE_NOT_ALLOWED");

      expectFailure(await run(write), "STACK_IMAGE_NOT_ALLOWED");

      expect(trace()).toEqual(["pullAppStackImage"]);
      expect((await stackOf(stackId)).status).toBe("failed");
      expect((await stackOf(stackId)).appliedRevisionId).toBeNull();
      expect(await deploymentOf(write)).toMatchObject({ status: "failed", problem: "STACK_IMAGE_NOT_ALLOWED" });
      expect((await opOf(write.operation!.id)).errorCode).toBe("HOST_POLICY_DENIED");
      const steps = await stepsOf(write);
      expect(steps["reserve"]![0]).toBe("succeeded");
      expect(steps["pull"]).toEqual(["failed", APP_STACK_STEP_FAILED_TEXT]);
      expect(steps["prepare"]![0]).toBe("skipped");
    });

    it("(6) a missing secret fails at validate with zero executor calls", async () => {
      const web = component("web", { secretFiles: [{ envName: "APP_SECRET_FILE", parameterKey: "app_secret", version: 1 }] });
      const { stackId, write } = await create([web]);

      expectFailure(await run(write), "STACK_SECRET_MISSING");

      expect(fake.calls).toEqual([]);
      expect((await stackOf(stackId)).status).toBe("failed");
      expect(await deploymentOf(write)).toMatchObject({ status: "failed", problem: "STACK_SECRET_MISSING" });
      expect((await stepsOf(write))["validate"]).toEqual(["failed", APP_STACK_STEP_FAILED_TEXT]);
    });

    it("(7) runtime disabled or a Phase 1 executor: NOT_SUPPORTED, zero executor calls", async () => {
      const disabled = await create([CACHE, WEB]);
      expectFailure(await run(disabled.write, runtime(fake, { ...config, runtimeBackend: "disabled" })), "STACK_UNSUPPORTED_FEATURE");
      expect(fake.calls).toEqual([]);
      expect((await stackOf(disabled.stackId)).status).toBe("failed");

      const phase1 = await create([CACHE, WEB]);
      expectFailure(await run(phase1.write, runtime(new Phase1DisabledDockerExecutor())), "STACK_UNSUPPORTED_FEATURE");
      expect(await deploymentOf(phase1.write)).toMatchObject({ status: "failed", problem: "STACK_UNSUPPORTED_FEATURE" });
      expect((await opOf(phase1.write.operation!.id)).errorCode).toBe("NOT_SUPPORTED");
    });

    it("(8) an ambiguous create parks the deployment and the stack unknown and throws OPERATION_AMBIGUOUS", async () => {
      const { stackId, write } = await create([CACHE, WEB]);
      fake.failNext("createAppStackComponents", "ambiguous");

      const err = await run(write);

      expect(err).toBeInstanceOf(ControlPlaneError);
      expect((err as ControlPlaneError).code).toBe("OPERATION_AMBIGUOUS");
      expect((err as ControlPlaneError).message).toBe(APP_STACK_UNCERTAIN_TEXT);
      expect(trace().at(-1)).toBe("createAppStackComponents");
      expect((await stackOf(stackId)).status).toBe("unknown");
      expect(await deploymentOf(write)).toMatchObject({ status: "unknown", problem: "OPERATION_AMBIGUOUS" });
      // Not settled here: the worker parks the operation unknown with its lock.
      expect((await opOf(write.operation!.id)).status).toBe("processing");
    });

    it("(9) B5: a network failure at prepare is a pre-flight failure", async () => {
      const { stackId, write } = await create([CACHE, WEB]);
      fake.failNext("prepareAppStack", "definite");

      expectFailure(await run(write), "DOCKER_ENGINE_UNAVAILABLE");

      expect(trace()).toEqual(["pullAppStackImage", "pullAppStackImage", "prepareAppStack"]);
      expect((await stackOf(stackId)).status).toBe("failed");
      expect((await stackOf(stackId)).appliedRevisionId).toBeNull();
      expect(await deploymentOf(write)).toMatchObject({ status: "failed", problem: "DOCKER_ENGINE_UNAVAILABLE" });
      expect((await stepsOf(write))["prepare"]).toEqual(["failed", APP_STACK_STEP_FAILED_TEXT]);
      expect((await stepsOf(write))["create"]![0]).toBe("skipped");
    });

    it("(12) a definite route publication failure: degraded, revision applied, routes hash unchanged", async () => {
      const { stackId, rev, write } = await create([CACHE, WEB]);
      await addDomain(stackId);
      fake.failNext("publishAppStackRoutes", "definite");

      expectFailure(await run(write), "DOCKER_ENGINE_UNAVAILABLE");

      const stack = await stackOf(stackId);
      expect(stack.status).toBe("degraded");
      expect(stack.appliedRevisionId).toBe(rev.revisionId);
      expect(stack.appliedRoutesHash).toBeNull();
      expect((await stepsOf(write))["publish"]).toEqual(["failed", APP_STACK_STEP_FAILED_TEXT]);
      expect(await healthOf(stackId)).toEqual({ cache: "healthy", web: "healthy" });
      // No route was written, so the address is not live.
      const [domain] = await db().select().from(appStackDomains).where(eq(appStackDomains.stackId, stackId));
      expect(domain!.status).toBe("pending");
    });

    it("a corrupt payload closes the deployment and fails the stack", async () => {
      const { stackId, write } = await create([CACHE, WEB]);

      expectFailure(await run(write, runtime(), { operationId: write.operation!.id, stackId: "stk_other" }), "STACK_TEMPLATE_INVALID");

      expect(fake.calls).toEqual([]);
      expect((await stackOf(stackId)).status).toBe("failed");
      expect(await deploymentOf(write)).toMatchObject({ status: "failed", problem: "STACK_TEMPLATE_INVALID" });
      expect((await opOf(write.operation!.id)).status).toBe("failed");
    });
  });

  describe("stack.upgrade and stack.rollback", () => {
    const WORKER = component("worker", { dependsOn: ["web"] });
    const WEB_V2 = { ...WEB, environment: [{ name: "CACHE_HOST", value: "cache" }] };

    it("(10) only the changed component is replaced, its dependents restarted, volumes untouched", async () => {
      const { stackId } = await running([CACHE, WEB, WORKER]);
      const volumesBefore = [...fake.stack(stackId).volumes];
      const v2 = revision(stackId, [CACHE, WEB_V2, WORKER]);
      const upgrade = await enqueue(stackId, "stack.upgrade", v2);

      expect(await run(upgrade)).toBeUndefined();

      const create = fake.calls.find((c) => c.method === "createAppStackComponents");
      expect(create).toBeDefined();
      expect(trace().filter((c) => /^(start|restart)AppStackComponent/.test(c))).toEqual([
        "startAppStackComponent:cache",
        "startAppStackComponent:web",
        "restartAppStackComponent:worker",
      ]);
      expect(trace()).not.toContain("removeAppStack");
      expect(trace()).not.toContain("removeAppStackComponents");
      expect([...fake.stack(stackId).volumes]).toEqual(volumesBefore);
      expect(fake.stack(stackId).components.get("web")!.componentHash).toBe(computeAppStackComponentHash(v2.plan as ApprovedStackPlan, "web"));
      const stack = await stackOf(stackId);
      expect(stack.status).toBe("running");
      expect(stack.appliedRevisionId).toBe(v2.revisionId);
      expect(stack.desiredRevisionId).toBe(v2.revisionId);
      expect(await volumesOf(stackId)).toEqual({ data: "present" });
    });

    it("an upgrade forgets the writable layer of the containers it replaced and keeps the others' (#357)", async () => {
      const { stackId } = await measured([CACHE, WEB, WORKER]);
      const upgrade = await enqueue(stackId, "stack.upgrade", revision(stackId, [CACHE, WEB_V2, WORKER]));

      expect(await run(upgrade)).toBeUndefined();

      // `web` is the one replaced; `cache` and `worker` kept their containers, so what was measured in them still holds.
      expect(await sizesOf(stackId)).toEqual({ cache: LAYER, web: null, worker: LAYER });
      // At the settle, so a read that began before it cannot write the old size back; the next measure follows by cadence.
      const web = (await db().select().from(appStackComponents).where(eq(appStackComponents.stackId, stackId))).find((c) => c.componentKey === "web");
      expect(web?.writableObservedAt?.getTime()).toBeGreaterThanOrEqual(START);
      // The administrators' alert no longer lists it.
      const large = await listLargeAppStackWritableLayers(db(), { aboveBytes: LAYER - 1 });
      expect(large.filter((row) => row.stackId === stackId).map((row) => row.componentKey).sort()).toEqual(["cache", "worker"]);
    });

    it("a rollback forgets the layer of the container it replaced (#357)", async () => {
      const { stackId, rev } = await running([CACHE, WEB]);
      expect(await run(await enqueue(stackId, "stack.upgrade", revision(stackId, [CACHE, WEB_V2])))).toBeUndefined();
      await db()
        .update(appStackComponents)
        .set({ writableBytes: LAYER, writableObservedAt: new Date(START - 3_600_000) })
        .where(eq(appStackComponents.stackId, stackId));

      expect(await run(await enqueue(stackId, "stack.rollback", revision(stackId, rev.plan.components as AppStackPlanComponentV1[])))).toBeUndefined();

      expect(await sizesOf(stackId)).toEqual({ cache: LAYER, web: null });
    });

    it("an upgrade that fails after the create forgets the layer of the container it replaced, removed or not (#357)", async () => {
      const { stackId } = await measured([CACHE, WEB]);
      fake.failNext("startAppStackComponent", "definite");

      expectFailure(await run(await enqueue(stackId, "stack.upgrade", revision(stackId, [CACHE, WEB_V2]))), "DOCKER_ENGINE_UNAVAILABLE");

      expect(await sizesOf(stackId)).toEqual({ cache: LAYER, web: null });
    });

    it("an upgrade refused before the create, and a start or a restart, keep every measured layer (#357)", async () => {
      const { stackId } = await measured([CACHE, WEB]);
      fake.failNext("createAppStackComponents", "definite", "STACK_IMAGE_NOT_ALLOWED", { beforeChange: true });
      expectFailure(await run(await enqueue(stackId, "stack.upgrade", revision(stackId, [CACHE, WEB_V2]))), "STACK_IMAGE_NOT_ALLOWED");
      expect(await sizesOf(stackId)).toEqual({ cache: LAYER, web: LAYER });

      expect(await run(await enqueue(stackId, "stack.restart"))).toBeUndefined();
      expect(await sizesOf(stackId)).toEqual({ cache: LAYER, web: LAYER });
    });

    it("(11) a failure after create removes only the replaced component; the previous revision stays applied", async () => {
      const webFirst = component("web");
      const { stackId, rev } = await running([webFirst, CACHE]);
      const v2 = revision(stackId, [{ ...webFirst, environment: [{ name: "CACHE_HOST", value: "cache" }] }, CACHE]);
      const upgrade = await enqueue(stackId, "stack.upgrade", v2);
      fake.failNext("startAppStackComponent", "definite");

      expectFailure(await run(upgrade), "DOCKER_ENGINE_UNAVAILABLE");

      const removal = fake.calls.filter((c) => c.method === "removeAppStackComponents");
      expect(removal.map((c) => (c.request as { componentKeys: string[] }).componentKeys)).toEqual([["web"]]);
      expect([...fake.stack(stackId).components.keys()]).toEqual(["cache"]);
      expect(fake.stack(stackId).volumes.size).toBe(0);
      const stack = await stackOf(stackId);
      expect(stack.status).toBe("failed");
      expect(stack.appliedRevisionId).toBe(rev.revisionId);
      expect(await healthOf(stackId)).toEqual({ cache: "healthy", web: "missing" });
      expect(await deploymentOf(upgrade)).toMatchObject({ status: "failed", problem: "DOCKER_ENGINE_UNAVAILABLE" });
    });

    /**
     * The plan an application runs on, in the state a release before the rule of issue #135 left it in: the mark of a
     * platform feature in an environment value of `web`, the plan hash made again from it. A stored revision never
     * changes, so the trigger that keeps it so is off for that one write only.
     */
    async function withMark(revisionId: string): Promise<void> {
      const [row] = await db().select().from(appStackRevisions).where(eq(appStackRevisions.id, revisionId));
      const plan = structuredClone(row!.plan) as Json & { components: { key: string; environment: { name: string; value: string }[] }[]; planHash: string };
      plan.components.find((c) => c.key === "web")!.environment.push({ name: "NOTE", value: "kept HP_TASK_RUN=srun_1" });
      plan.planHash = computeAppStackPlanHash(plan as never);
      expect(ApprovedStackPlanSchema.safeParse(plan).success).toBe(false);
      expect(StoredStackPlanSchema.safeParse(plan).success).toBe(true);
      await db().execute(sql`ALTER TABLE app_stack_revisions DISABLE TRIGGER trg_prevent_app_stack_revisions_mutation`);
      try {
        await db().update(appStackRevisions).set({ plan, planHash: plan.planHash }).where(eq(appStackRevisions.id, revisionId));
      } finally {
        await db().execute(sql`ALTER TABLE app_stack_revisions ENABLE TRIGGER trg_prevent_app_stack_revisions_mutation`);
      }
    }

    // Issue #248: the plan that runs is only compared with the new one (the components to replace, the dependents to
    // restart, the health to show); nothing sends it to the executor, so a deploy reads it as stored, whatever it holds.
    describe("the plan that runs holds the mark of a platform feature (#248)", () => {
      it("a dependent of the replaced component is restarted, as when the plan that runs is clean", async () => {
        const { stackId, rev } = await running([CACHE, WEB, WORKER]);
        await withMark(rev.revisionId);
        const v2 = revision(stackId, [CACHE, WEB_V2, WORKER]);

        expect(await run(await enqueue(stackId, "stack.upgrade", v2))).toBeUndefined();

        expect(trace().filter((c) => /^(start|restart)AppStackComponent/.test(c))).toEqual([
          "startAppStackComponent:cache",
          "startAppStackComponent:web",
          "restartAppStackComponent:worker",
        ]);
        expect(await stackOf(stackId)).toMatchObject({ status: "running", appliedRevisionId: v2.revisionId, desiredRevisionId: v2.revisionId });
      });

      it("a refusal before create keeps the status that the observed state shows, and takes the target back", async () => {
        const { stackId, rev } = await running([CACHE, WEB]);
        await withMark(rev.revisionId);
        const upgrade = await enqueue(stackId, "stack.upgrade", revision(stackId, [CACHE, WEB_V2]));
        fake.failNext("pullAppStackImage", "definite", "STACK_IMAGE_PULL_FAILED");

        expectFailure(await run(upgrade), "DOCKER_ENGINE_UNAVAILABLE");

        expect(trace()).toEqual(["pullAppStackImage", "getAppStackStatus"]);
        expect(await stackOf(stackId)).toMatchObject({ status: "running", appliedRevisionId: rev.revisionId, desiredRevisionId: rev.revisionId });
      });

      it("a failure after create removes only the replaced component, and the revision that ran stays applied", async () => {
        const webFirst = component("web");
        const { stackId, rev } = await running([webFirst, CACHE]);
        await withMark(rev.revisionId);
        const upgrade = await enqueue(stackId, "stack.upgrade", revision(stackId, [{ ...webFirst, environment: [{ name: "CACHE_HOST", value: "cache" }] }, CACHE]));
        fake.failNext("startAppStackComponent", "definite");

        expectFailure(await run(upgrade), "DOCKER_ENGINE_UNAVAILABLE");

        const removal = fake.calls.filter((c) => c.method === "removeAppStackComponents");
        expect(removal.map((c) => (c.request as { componentKeys: string[] }).componentKeys)).toEqual([["web"]]);
        expect([...fake.stack(stackId).components.keys()]).toEqual(["cache"]);
        expect(await stackOf(stackId)).toMatchObject({ status: "failed", appliedRevisionId: rev.revisionId });
        expect(await healthOf(stackId)).toEqual({ cache: "healthy", web: "missing" });
      });
    });

    it("a start in doubt inside an upgrade removes nothing: the recovery settles from what runs", async () => {
      const webFirst = component("web");
      const { stackId } = await running([webFirst, CACHE]);
      const v2 = revision(stackId, [{ ...webFirst, environment: [{ name: "CACHE_HOST", value: "cache" }] }, CACHE]);
      const upgrade = await enqueue(stackId, "stack.upgrade", v2);
      // The executor started the new container; its answer could not be read.
      fake.failNext("startAppStackComponent", "ambiguous");

      expect(((await run(upgrade)) as ControlPlaneError).code).toBe("OPERATION_AMBIGUOUS");

      expect(trace()).not.toContain("removeAppStackComponents");
      expect((await stackOf(stackId)).status).toBe("unknown");
      await transitionOperation(db(), upgrade.operation!.id, "unknown");
      fake.calls.length = 0;
      expect(await runtime().recover(await opOf(upgrade.operation!.id))).toBe("settled");
      expect(trace()).toEqual(["getAppStackStatus"]);
      expect([...fake.stack(stackId).components.keys()].sort()).toEqual(["cache", "web"]);
      expect(fake.stack(stackId).components.get("web")!.componentHash).toBe(computeAppStackComponentHash(v2.plan as ApprovedStackPlan, "web"));
      expect(await stackOf(stackId)).toMatchObject({ status: "running", appliedRevisionId: v2.revisionId });
    });

    it("a cleanup that fails for sure records the component as observed, not missing", async () => {
      const webFirst = component("web");
      const { stackId } = await running([webFirst, CACHE]);
      const upgrade = await enqueue(stackId, "stack.upgrade", revision(stackId, [{ ...webFirst, environment: [{ name: "CACHE_HOST", value: "cache" }] }, CACHE]));
      fake.failNext("startAppStackComponent", "definite");
      fake.failNext("removeAppStackComponents", "definite");

      expectFailure(await run(upgrade), "DOCKER_ENGINE_UNAVAILABLE");

      expect(trace()).toContain("removeAppStackComponents");
      expect([...fake.stack(stackId).components.keys()].sort()).toEqual(["cache", "web"]);
      expect((await stackOf(stackId)).status).toBe("failed");
      expect(await healthOf(stackId)).toEqual({ cache: "healthy", web: "stopped" });
    });

    it("a pre-flight failure of an upgrade touches no component, keeps the observed status and takes its target back", async () => {
      const { stackId, rev } = await running([CACHE, WEB]);
      const v2 = revision(stackId, [CACHE, WEB_V2]);
      const upgrade = await enqueue(stackId, "stack.upgrade", v2);
      fake.failNext("pullAppStackImage", "definite", "STACK_IMAGE_PULL_FAILED");

      expectFailure(await run(upgrade), "DOCKER_ENGINE_UNAVAILABLE");

      expect(trace()).toEqual(["pullAppStackImage", "getAppStackStatus"]);
      const stack = await stackOf(stackId);
      expect(stack.status).toBe("running");
      expect(stack.appliedRevisionId).toBe(rev.revisionId);
      expect(stack.desiredRevisionId).toBe(rev.revisionId);
      // The history keeps what was tried.
      expect(await deploymentOf(upgrade)).toMatchObject({ status: "failed", revisionId: v2.revisionId });
      expect((await opOf(upgrade.operation!.id)).status).toBe("failed");
    });

    it("a rollback that fails at prepare goes back to the revision that runs, not to the one it asked for", async () => {
      const { stackId, rev } = await running([CACHE, WEB]);
      const v2 = revision(stackId, [CACHE, WEB_V2]);
      expect(await run(await enqueue(stackId, "stack.upgrade", v2))).toBeUndefined();
      const rollback = await enqueue(stackId, "stack.rollback", revision(stackId, rev.plan.components as AppStackPlanComponentV1[]));
      fake.failNext("prepareAppStack", "definite");

      expectFailure(await run(rollback), "DOCKER_ENGINE_UNAVAILABLE");

      expect(await stackOf(stackId)).toMatchObject({ status: "running", appliedRevisionId: v2.revisionId, desiredRevisionId: v2.revisionId });
      expect(fake.stack(stackId).components.get("web")!.componentHash).toBe(computeAppStackComponentHash(v2.plan as ApprovedStackPlan, "web"));
    });

    it("a failure at create keeps the target: the executor may have replaced a component", async () => {
      const { stackId, rev } = await running([CACHE, WEB]);
      const v2 = revision(stackId, [CACHE, WEB_V2]);
      const upgrade = await enqueue(stackId, "stack.upgrade", v2);
      fake.failNext("createAppStackComponents", "definite");

      expectFailure(await run(upgrade), "DOCKER_ENGINE_UNAVAILABLE");

      expect(await stackOf(stackId)).toMatchObject({ status: "failed", appliedRevisionId: rev.revisionId, desiredRevisionId: v2.revisionId });
    });

    it("a rollback runs the deploy path and re-applies the older plan", async () => {
      const { stackId, rev } = await running([CACHE, WEB]);
      const v2 = revision(stackId, [CACHE, WEB_V2]);
      expect(await run(await enqueue(stackId, "stack.upgrade", v2))).toBeUndefined();
      fake.calls.length = 0;
      const back = revision(stackId, rev.plan.components as AppStackPlanComponentV1[]);
      const rollback = await enqueue(stackId, "stack.rollback", back);

      expect(await run(rollback)).toBeUndefined();

      expect(trace().filter((c) => /^(start|restart)AppStackComponent/.test(c))).toEqual(["startAppStackComponent:cache", "startAppStackComponent:web"]);
      expect(fake.stack(stackId).components.get("web")!.componentHash).toBe(computeAppStackComponentHash(rev.plan as ApprovedStackPlan, "web"));
      expect(await stepsOf(rollback)).toEqual(done("stack.rollback"));
      expect((await stackOf(stackId)).appliedRevisionId).toBe(back.revisionId);
    });
  });

  describe("the settings of a container (#172)", () => {
    it("a deploy writes that every container has the settings of this release, and a redeploy replaces one that has not", async () => {
      const { stackId } = await running([CACHE, WEB]);
      expect(await bodiesOf(stackId)).toEqual({ cache: true, web: true });

      // An update of the panel after this application was installed: its web container was built by the release before.
      fake.olderSettings(stackId, "web");
      await db().update(appStackComponents).set({ bodyCurrent: false }).where(eq(appStackComponents.stackId, stackId));
      expect(await bodiesOf(stackId)).toEqual({ cache: false, web: false });

      const redeploy = await enqueue(stackId, "stack.deploy");
      expect(await run(redeploy)).toBeUndefined();

      const created = fake.calls.find((c) => c.method === "createAppStackComponents");
      expect(created).toBeDefined();
      expect(fake.stack(stackId).components.get("web")!.bodyCurrent).toBe(true);
      expect(await bodiesOf(stackId)).toEqual({ cache: true, web: true });
    });

    it("a failed upgrade that took a container away stores no settings for it, and what the read found for the others", async () => {
      const webFirst = component("web");
      const { stackId } = await running([webFirst, CACHE]);
      await db().update(appStackComponents).set({ bodyCurrent: false }).where(eq(appStackComponents.stackId, stackId));
      const v2 = revision(stackId, [{ ...webFirst, environment: [{ name: "CACHE_HOST", value: "cache" }] }, CACHE]);
      fake.failNext("startAppStackComponent", "definite");

      expectFailure(await run(await enqueue(stackId, "stack.upgrade", v2)), "DOCKER_ENGINE_UNAVAILABLE");

      expect(await healthOf(stackId)).toEqual({ cache: "healthy", web: "missing" });
      expect(await bodiesOf(stackId)).toEqual({ cache: true, web: null });
    });
  });

  // A trigger makes every move of an operation to failed throw a plain error, as a database that drops between the
  // refusal and its record does; `allowSettle` is the database coming back.
  async function refuseSettle(): Promise<void> {
    await db().execute(sql`CREATE FUNCTION rt3_refuse_failed_settle() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'refused'; END $$`);
    await db().execute(
      sql`CREATE TRIGGER rt3_refuse_failed_settle BEFORE UPDATE ON operations FOR EACH ROW WHEN (NEW.status = 'failed') EXECUTE FUNCTION rt3_refuse_failed_settle()`,
    );
  }
  async function allowSettle(): Promise<void> {
    await db().execute(sql`DROP TRIGGER IF EXISTS rt3_refuse_failed_settle ON operations`);
    await db().execute(sql`DROP FUNCTION IF EXISTS rt3_refuse_failed_settle()`);
  }

  describe("a failed upgrade that removed a component has the links read again (#154, ADR-0039)", () => {
    const WEB_V2 = { ...WEB, environment: [{ name: "CACHE_HOST", value: "cache" }] };

    /** A runtime with a links applier that only records, and what was true at each `apply` call. */
    function withLinks(write: AppStackWriteResult) {
      const atCall: { providerStackId: string; deployment: string; operation: string; stack: string; removed: boolean }[] = [];
      const links = {
        rollout: vi.fn(async () => undefined),
        unsettle: vi.fn(async () => undefined),
        apply: vi.fn(async (providerStackId: string) => {
          atCall.push({
            providerStackId,
            deployment: (await deploymentOf(write)).status,
            operation: (await opOf(write.operation!.id)).status,
            stack: (await stackOf(write.stack.id)).status,
            removed: trace().includes("removeAppStackComponents"),
          });
        }),
      };
      return { links, atCall, rt: new AppStackRuntime(dbClient, fake, config, clock, links as unknown as AppStackLinksApplier) };
    }

    it("an upgrade that fails after create and removes the new component calls apply for that application once, after the deployment has failed", async () => {
      const { stackId } = await running([CACHE, WEB]);
      const upgrade = await enqueue(stackId, "stack.upgrade", revision(stackId, [CACHE, WEB_V2]));
      const { links, atCall, rt } = withLinks(upgrade);
      fake.failNext("startAppStackComponent", "definite");

      expectFailure(await run(upgrade, rt), "DOCKER_ENGINE_UNAVAILABLE");

      expect(trace().filter((c) => c === "removeAppStackComponents")).toHaveLength(1);
      // The rollout of the start step is the applier's own; the call this fix adds is the one for the stack.
      expect(links.rollout).toHaveBeenCalledTimes(1);
      expect(links.apply).toHaveBeenCalledTimes(1);
      expect(atCall).toEqual([{ providerStackId: stackId, deployment: "failed", operation: "failed", stack: "failed", removed: true }]);
    });

    it("a clean-up whose removal the executor refuses still has the links read again: the answer says what is on the server", async () => {
      const { stackId } = await running([CACHE, WEB]);
      const upgrade = await enqueue(stackId, "stack.upgrade", revision(stackId, [CACHE, WEB_V2]));
      const { links, atCall, rt } = withLinks(upgrade);
      fake.failNext("startAppStackComponent", "definite");
      fake.failNext("removeAppStackComponents", "definite");

      expectFailure(await run(upgrade, rt), "DOCKER_ENGINE_UNAVAILABLE");

      expect([...fake.stack(stackId).components.keys()].sort()).toEqual(["cache", "web"]);
      expect(links.apply).toHaveBeenCalledTimes(1);
      expect(atCall).toEqual([{ providerStackId: stackId, deployment: "failed", operation: "failed", stack: "failed", removed: true }]);
    });

    it("a clean-up whose removal gets no answer puts the links back to pending, and does not call apply while the operation is open (#252)", async () => {
      const { stackId } = await running([CACHE, WEB]);
      const upgrade = await enqueue(stackId, "stack.upgrade", revision(stackId, [CACHE, WEB_V2]));
      const { links, rt } = withLinks(upgrade);
      fake.failNext("startAppStackComponent", "definite");
      fake.failNext("removeAppStackComponents", "ambiguous");

      const err = await run(upgrade, rt);

      // The refusal the customer reads is still the uncertain one, and the operation and the deployment are parked.
      expect(err).toBeInstanceOf(ControlPlaneError);
      expect((err as ControlPlaneError).code).toBe("OPERATION_AMBIGUOUS");
      expect(await deploymentOf(upgrade)).toMatchObject({ status: "unknown", problem: "OPERATION_AMBIGUOUS" });
      // The start step attached the new container to its links; the removal may or may not have taken it away.
      expect(links.unsettle).toHaveBeenCalledTimes(1);
      expect(links.unsettle).toHaveBeenCalledWith(stackId);
      // The applier asks the server, and the operation is still open: it would hold the lease and the lock (ADR-0039).
      expect(links.apply).not.toHaveBeenCalled();
    });

    it("a clean-up whose removal the executor refuses for sure does not unsettle the links: apply reads them after the close", async () => {
      const { stackId } = await running([CACHE, WEB]);
      const upgrade = await enqueue(stackId, "stack.upgrade", revision(stackId, [CACHE, WEB_V2]));
      const { links, rt } = withLinks(upgrade);
      fake.failNext("startAppStackComponent", "definite");
      fake.failNext("removeAppStackComponents", "definite");

      expectFailure(await run(upgrade, rt), "DOCKER_ENGINE_UNAVAILABLE");

      expect(links.unsettle).not.toHaveBeenCalled();
      expect(links.apply).toHaveBeenCalledTimes(1);
    });

    it("a clean-up whose removal worked and whose close cannot be written puts the links back to pending: apply never runs (#263)", async () => {
      const { stackId } = await running([CACHE, WEB]);
      const upgrade = await enqueue(stackId, "stack.upgrade", revision(stackId, [CACHE, WEB_V2]));
      const { links, rt } = withLinks(upgrade);
      fake.failNext("startAppStackComponent", "definite");

      await refuseSettle();
      let err: unknown;
      try {
        err = await run(upgrade, rt);
      } finally {
        await allowSettle();
      }

      // The new container is gone, and the start step had attached it to its links (`active`): nothing else would read them.
      expect(trace().filter((c) => c === "removeAppStackComponents")).toHaveLength(1);
      expect([...fake.stack(stackId).components.keys()]).toEqual(["cache"]);
      expect(links.unsettle).toHaveBeenCalledTimes(1);
      expect(links.unsettle).toHaveBeenCalledWith(stackId);
      expect(links.apply).not.toHaveBeenCalled();
      // The run ends as it did: the close that failed parks the operation, and the customer reads the uncertain answer.
      expect(err).toBeInstanceOf(ControlPlaneError);
      expect((err as ControlPlaneError).code).toBe("OPERATION_AMBIGUOUS");
      expect(await deploymentOf(upgrade)).toMatchObject({ status: "unknown", problem: "OPERATION_AMBIGUOUS" });
    });

    it("a close that cannot be written, with nothing cleaned up, does not touch the links", async () => {
      const created = await create([CACHE, WEB]);
      const { links, rt } = withLinks(created.write);
      fake.failNext("startAppStackComponent", "definite");

      await refuseSettle();
      let err: unknown;
      try {
        err = await run(created.write, rt);
      } finally {
        await allowSettle();
      }

      expect(trace()).not.toContain("removeAppStackComponents");
      expect((err as ControlPlaneError).code).toBe("OPERATION_AMBIGUOUS");
      expect(links.unsettle).not.toHaveBeenCalled();
      expect(links.apply).not.toHaveBeenCalled();
    });

    it("a first deploy that fails keeps its containers and does not read the links again", async () => {
      const created = await create([CACHE, WEB]);
      const { links, rt } = withLinks(created.write);
      fake.failNext("startAppStackComponent", "definite");

      expectFailure(await run(created.write, rt), "DOCKER_ENGINE_UNAVAILABLE");

      expect(trace()).not.toContain("removeAppStackComponents");
      expect((await stackOf(created.stackId)).status).toBe("failed");
      expect(links.apply).not.toHaveBeenCalled();
    });

    it("an upgrade that fails before create touched nothing and does not read the links again", async () => {
      const { stackId } = await running([CACHE, WEB]);
      const upgrade = await enqueue(stackId, "stack.upgrade", revision(stackId, [CACHE, WEB_V2]));
      const { links, rt } = withLinks(upgrade);
      fake.failNext("pullAppStackImage", "definite", "STACK_IMAGE_PULL_FAILED");

      expectFailure(await run(upgrade, rt), "DOCKER_ENGINE_UNAVAILABLE");

      expect(trace()).not.toContain("removeAppStackComponents");
      expect(links.apply).not.toHaveBeenCalled();
    });
  });

  describe("a stopped application whose deploy, upgrade or rollback is refused before create (#129)", () => {
    // A further variable makes this plan different from the one that runs.
    const WEB_V2 = { ...WEB, environment: [{ name: "CACHE_HOST", value: "cache" }] };
    const STOPPED = { cache: "stopped", web: "stopped" };
    const touched = () => trace().filter((c) => /^(create|start|restart|remove)AppStack|^publishAppStackRoutes/.test(c));

    /** A running application its owner stopped, the fake's trace cleared. */
    async function stopped(components = [CACHE, WEB]) {
      const created = await running(components);
      expect(await run(await enqueue(created.stackId, "stack.stop"))).toBeUndefined();
      expect((await stackOf(created.stackId)).status).toBe("stopped");
      fake.calls.length = 0;
      return created;
    }

    it("an upgrade refused at pull leaves it stopped and takes its target back; the operation fails with its reason", async () => {
      const { stackId, rev } = await stopped();
      const v2 = revision(stackId, [CACHE, WEB_V2]);
      const upgrade = await enqueue(stackId, "stack.upgrade", v2);
      fake.failNext("pullAppStackImage", "definite", "STACK_IMAGE_PULL_FAILED");

      expectFailure(await run(upgrade), "DOCKER_ENGINE_UNAVAILABLE");

      expect(trace()).toEqual(["pullAppStackImage", "getAppStackStatus"]);
      expect(await stackOf(stackId)).toMatchObject({ status: "stopped", appliedRevisionId: rev.revisionId, desiredRevisionId: rev.revisionId, appliedRoutesHash: null });
      expect(await healthOf(stackId)).toEqual(STOPPED);
      expect(await deploymentOf(upgrade)).toMatchObject({ status: "failed", revisionId: v2.revisionId, replacedStatus: "stopped" });
      expect((await opOf(upgrade.operation!.id)).status).toBe("failed");
      expect((await stepsOf(upgrade))["pull"]).toEqual(["failed", APP_STACK_STEP_FAILED_TEXT]);
      expect(fake.stack(stackId).routes).toEqual([]);
    });

    it("an upgrade that is not taken back (an address now points at a part only the new version has) leaves it stopped too", async () => {
      const { stackId, rev } = await stopped();
      const v2 = revision(stackId, [CACHE, WEB, component("extra")], [{ componentKey: "extra", port: 8080 }, ...INGRESS]);
      const upgrade = await enqueue(stackId, "stack.upgrade", v2);
      await addDomain(stackId, "extra");
      fake.failNext("pullAppStackImage", "definite");

      expectFailure(await run(upgrade), "DOCKER_ENGINE_UNAVAILABLE");

      expect(touched()).toEqual([]);
      // The new version stays the one asked for, as after a deploy with new settings; nothing was started.
      expect(await stackOf(stackId)).toMatchObject({ status: "stopped", appliedRevisionId: rev.revisionId, desiredRevisionId: v2.revisionId });
      expect(await deploymentOf(upgrade)).toMatchObject({ status: "failed" });
    });

    it("a rollback refused at prepare leaves it stopped on the revision that runs", async () => {
      const { stackId, rev } = await running();
      const v2 = revision(stackId, [CACHE, WEB_V2]);
      expect(await run(await enqueue(stackId, "stack.upgrade", v2))).toBeUndefined();
      expect(await run(await enqueue(stackId, "stack.stop"))).toBeUndefined();
      fake.calls.length = 0;
      const rollback = await enqueue(stackId, "stack.rollback", revision(stackId, rev.plan.components as AppStackPlanComponentV1[]));
      fake.failNext("prepareAppStack", "definite");

      expectFailure(await run(rollback), "DOCKER_ENGINE_UNAVAILABLE");

      expect(touched()).toEqual([]);
      expect(await stackOf(stackId)).toMatchObject({ status: "stopped", appliedRevisionId: v2.revisionId, desiredRevisionId: v2.revisionId });
      expect(await healthOf(stackId)).toEqual(STOPPED);
      expect(await deploymentOf(rollback)).toMatchObject({ status: "failed", problem: "DOCKER_ENGINE_UNAVAILABLE" });
      expect((await opOf(rollback.operation!.id)).status).toBe("failed");
    });

    it("a deploy with new settings refused at pull leaves it stopped; the target stays, a deploy is not taken back", async () => {
      const { stackId, rev } = await stopped();
      const v2 = revision(stackId, [CACHE, WEB_V2]);
      const deploy = await enqueue(stackId, "stack.deploy", v2);
      fake.failNext("pullAppStackImage", "definite", "STACK_IMAGE_NOT_ALLOWED");

      expectFailure(await run(deploy), "STACK_IMAGE_NOT_ALLOWED");

      expect(touched()).toEqual([]);
      expect(await stackOf(stackId)).toMatchObject({ status: "stopped", appliedRevisionId: rev.revisionId, desiredRevisionId: v2.revisionId });
      expect(await healthOf(stackId)).toEqual(STOPPED);
      expect(await deploymentOf(deploy)).toMatchObject({ status: "failed", problem: "STACK_IMAGE_NOT_ALLOWED" });
      expect((await opOf(deploy.operation!.id)).errorCode).toBe("HOST_POLICY_DENIED");

      // A plain redeploy refused the same way.
      fake.calls.length = 0;
      const again = await enqueue(stackId, "stack.deploy");
      fake.failNext("pullAppStackImage", "definite", "STACK_IMAGE_NOT_ALLOWED");
      expectFailure(await run(again), "STACK_IMAGE_NOT_ALLOWED");
      expect(touched()).toEqual([]);
      expect((await stackOf(stackId)).status).toBe("stopped");
    });

    it("a deploy refused at validate leaves it stopped, with or without a reading", async () => {
      const web = component("web", { secretFiles: [{ envName: "APP_SECRET_FILE", parameterKey: "app_secret", version: 1 }] });
      const { stackId, write } = await create([CACHE, web]);
      await setAppStackSecretTransactional(db(), { organizationId: ORG, stackId, parameterKey: "app_secret", value: "first", masterKey: config.secretsMasterKey });
      expect(await run(write)).toBeUndefined();
      expect(await run(await enqueue(stackId, "stack.stop"))).toBeUndefined();
      await db().execute(sql`ALTER TABLE app_stack_secrets DISABLE TRIGGER trg_prevent_app_stack_secrets_mutation`);
      await db().delete(appStackSecrets).where(eq(appStackSecrets.stackId, stackId));
      await db().execute(sql`ALTER TABLE app_stack_secrets ENABLE TRIGGER trg_prevent_app_stack_secrets_mutation`);
      fake.calls.length = 0;

      const deploy = await enqueue(stackId, "stack.deploy", revision(stackId, [CACHE, { ...web, environment: [{ name: "CACHE_HOST", value: "cache" }] }]));
      expectFailure(await run(deploy), "STACK_SECRET_MISSING");
      expect(trace()).toEqual(["getAppStackStatus"]);
      expect((await stackOf(stackId)).status).toBe("stopped");
      expect(await healthOf(stackId)).toEqual(STOPPED);
      expect(await deploymentOf(deploy)).toMatchObject({ status: "failed", problem: "STACK_SECRET_MISSING" });
      expect((await stepsOf(deploy))["validate"]).toEqual(["failed", APP_STACK_STEP_FAILED_TEXT]);

      // The executor cannot be read: nothing was touched either, so it stays stopped.
      fake.failNext("getAppStackStatus", "definite");
      const again = await enqueue(stackId, "stack.deploy");
      expectFailure(await run(again), "STACK_SECRET_MISSING");
      expect((await stackOf(stackId)).status).toBe("stopped");
      expect(await deploymentOf(again)).toMatchObject({ status: "failed", problem: "STACK_SECRET_MISSING" });
    });

    it("a redeploy whose first database write fails leaves it stopped: the application was read before it", async () => {
      const { stackId, rev } = await stopped();
      const deploy = await enqueue(stackId, "stack.deploy");
      // A database error on the write that moves the deployment to running, and on that write only.
      await db().execute(sql`CREATE FUNCTION rt3_refuse_running() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'refused'; END $$`);
      await db().execute(
        sql`CREATE TRIGGER rt3_refuse_running BEFORE UPDATE ON app_stack_deployments FOR EACH ROW WHEN (NEW.status = 'running') EXECUTE FUNCTION rt3_refuse_running()`,
      );
      let err: unknown;
      try {
        err = await run(deploy);
      } finally {
        await db().execute(sql`DROP TRIGGER rt3_refuse_running ON app_stack_deployments`);
        await db().execute(sql`DROP FUNCTION rt3_refuse_running()`);
      }

      expectFailure(err, "DOCKER_ENGINE_UNAVAILABLE");
      expect(trace()).toEqual([]);
      expect(await stackOf(stackId)).toMatchObject({ status: "stopped", appliedRevisionId: rev.revisionId, desiredRevisionId: rev.revisionId });
      expect(await deploymentOf(deploy)).toMatchObject({ status: "failed", problem: "DOCKER_ENGINE_UNAVAILABLE" });
      expect((await stepsOf(deploy))["validate"]).toEqual(["failed", APP_STACK_STEP_FAILED_TEXT]);
    });

    it("one whose applied revision no longer checks stays stopped: a revision of it was applied all the same", async () => {
      const { stackId, rev } = await stopped();
      // Revisions are immutable: only this test can give one a hash its plan does not have.
      await db().execute(sql`ALTER TABLE app_stack_revisions DISABLE TRIGGER trg_prevent_app_stack_revisions_mutation`);
      await db().update(appStackRevisions).set({ planHash: hex("not the plan") }).where(eq(appStackRevisions.id, rev.revisionId));
      await db().execute(sql`ALTER TABLE app_stack_revisions ENABLE TRIGGER trg_prevent_app_stack_revisions_mutation`);

      const deploy = await enqueue(stackId, "stack.deploy");
      expectFailure(await run(deploy), "STACK_TEMPLATE_INVALID");

      expect(trace()).toEqual([]);
      expect(await stackOf(stackId)).toMatchObject({ status: "stopped", appliedRevisionId: rev.revisionId });
      expect(await deploymentOf(deploy)).toMatchObject({ status: "failed", problem: "STACK_TEMPLATE_INVALID" });
    });

    it("a failure at create still ends failed: the executor may have replaced a component", async () => {
      const { stackId, rev } = await stopped();
      const v2 = revision(stackId, [CACHE, WEB_V2]);
      const upgrade = await enqueue(stackId, "stack.upgrade", v2);
      fake.failNext("createAppStackComponents", "definite");

      expectFailure(await run(upgrade), "DOCKER_ENGINE_UNAVAILABLE");

      expect(await stackOf(stackId)).toMatchObject({ status: "failed", appliedRevisionId: rev.revisionId, desiredRevisionId: v2.revisionId });
    });

    it("one that never ran ends failed, as before: no revision of it was ever installed, so a start has nothing to start", async () => {
      // A first install refused at create leaves no applied revision.
      const { stackId, write } = await create([CACHE, WEB]);
      fake.failNext("createAppStackComponents", "definite");
      expectFailure(await run(write), "DOCKER_ENGINE_UNAVAILABLE");
      expect(await stackOf(stackId)).toMatchObject({ status: "failed", appliedRevisionId: null });
      expect(await run(await enqueue(stackId, "stack.stop"))).toBeUndefined();
      expect((await stackOf(stackId)).status).toBe("stopped");
      const v2 = revision(stackId, [CACHE, WEB, component("extra")], [{ componentKey: "extra", port: 8080 }, ...INGRESS]);
      const upgrade = await enqueue(stackId, "stack.upgrade", v2);
      await addDomain(stackId, "extra");
      fake.calls.length = 0;
      fake.failNext("pullAppStackImage", "definite");

      expectFailure(await run(upgrade), "DOCKER_ENGINE_UNAVAILABLE");

      expect(touched()).toEqual([]);
      // Not taken back: the address points at a part only the new version has.
      expect(await stackOf(stackId)).toMatchObject({ status: "failed", appliedRevisionId: null, desiredRevisionId: v2.revisionId });
      expect(await deploymentOf(upgrade)).toMatchObject({ status: "failed", replacedStatus: "stopped" });

      // A reinstall of it, stopped again and refused the same way, ends failed too.
      expect(await run(await enqueue(stackId, "stack.stop"))).toBeUndefined();
      const redeploy = await enqueue(stackId, "stack.deploy");
      fake.failNext("pullAppStackImage", "definite");
      expectFailure(await run(redeploy), "DOCKER_ENGINE_UNAVAILABLE");
      expect(touched()).toEqual([]);
      expect(await stackOf(stackId)).toMatchObject({ status: "failed", appliedRevisionId: null });
    });
  });

  // #98: the executor refuses an image that declares a folder no volume covers, at the image step, with its own reason.
  // The image step is a pre-flight one: nothing is created or removed, so the status each application had is kept.
  describe("an image that declares a folder no volume covers (#98)", () => {
    const UNCOVERED = "STACK_IMAGE_VOLUME_UNCOVERED";
    const WEB_V2 = { ...WEB, environment: [{ name: "CACHE_HOST", value: "cache" }] };
    const touched = () => trace().filter((c) => /^(create|start|restart|remove)AppStack|^publishAppStackRoutes/.test(c));

    it("a first deploy fails with its own sentence and reason; nothing after the pull, no revision applied", async () => {
      const { stackId, write } = await create([CACHE, WEB]);
      fake.failNext("pullAppStackImage", "definite", UNCOVERED);

      expectFailure(await run(write), UNCOVERED);

      expect(trace()).toEqual(["pullAppStackImage"]);
      expect(await stackOf(stackId)).toMatchObject({ status: "failed", appliedRevisionId: null });
      expect(await deploymentOf(write)).toMatchObject({ status: "failed", problem: UNCOVERED });
      expect(await opOf(write.operation!.id)).toMatchObject({
        status: "failed",
        errorCode: "HOST_POLICY_DENIED",
        errorMessage: APP_STACK_FAILURE.STACK_IMAGE_VOLUME_UNCOVERED.text,
      });
      const steps = await stepsOf(write);
      expect(steps["pull"]).toEqual(["failed", APP_STACK_STEP_FAILED_TEXT]);
      expect(steps["prepare"]![0]).toBe("skipped");
    });

    it("an upgrade of a running application keeps it running on the revision it had and takes its target back", async () => {
      const { stackId, rev } = await running([CACHE, WEB]);
      const v2 = revision(stackId, [CACHE, WEB_V2]);
      const upgrade = await enqueue(stackId, "stack.upgrade", v2);
      fake.failNext("pullAppStackImage", "definite", UNCOVERED);

      expectFailure(await run(upgrade), UNCOVERED);

      expect(trace()).toEqual(["pullAppStackImage", "getAppStackStatus"]);
      expect(await stackOf(stackId)).toMatchObject({ status: "running", appliedRevisionId: rev.revisionId, desiredRevisionId: rev.revisionId });
      expect(await healthOf(stackId)).toEqual({ cache: "healthy", web: "healthy" });
      expect(await deploymentOf(upgrade)).toMatchObject({ status: "failed", revisionId: v2.revisionId, problem: UNCOVERED });
      expect(fake.stack(stackId).routes).toHaveLength(1);
    });

    it("a rollback of a running application is taken back the same way", async () => {
      const { stackId, rev } = await running([CACHE, WEB]);
      const v2 = revision(stackId, [CACHE, WEB_V2]);
      expect(await run(await enqueue(stackId, "stack.upgrade", v2))).toBeUndefined();
      fake.calls.length = 0;
      const rollback = await enqueue(stackId, "stack.rollback", revision(stackId, rev.plan.components as AppStackPlanComponentV1[]));
      fake.failNext("pullAppStackImage", "definite", UNCOVERED);

      expectFailure(await run(rollback), UNCOVERED);

      expect(trace()).toEqual(["pullAppStackImage", "getAppStackStatus"]);
      expect(await stackOf(stackId)).toMatchObject({ status: "running", appliedRevisionId: v2.revisionId, desiredRevisionId: v2.revisionId });
      expect(await deploymentOf(rollback)).toMatchObject({ status: "failed", problem: UNCOVERED });
    });

    it("a stopped application stays stopped, after an upgrade and after a plain redeploy", async () => {
      const { stackId, rev } = await running([CACHE, WEB]);
      expect(await run(await enqueue(stackId, "stack.stop"))).toBeUndefined();
      const v2 = revision(stackId, [CACHE, WEB_V2]);
      const upgrade = await enqueue(stackId, "stack.upgrade", v2);
      fake.calls.length = 0;
      fake.failNext("pullAppStackImage", "definite", UNCOVERED);

      expectFailure(await run(upgrade), UNCOVERED);

      expect(touched()).toEqual([]);
      expect(await stackOf(stackId)).toMatchObject({ status: "stopped", appliedRevisionId: rev.revisionId, desiredRevisionId: rev.revisionId });
      expect(await healthOf(stackId)).toEqual({ cache: "stopped", web: "stopped" });
      expect(await deploymentOf(upgrade)).toMatchObject({ status: "failed", problem: UNCOVERED, replacedStatus: "stopped" });

      fake.calls.length = 0;
      const again = await enqueue(stackId, "stack.deploy");
      fake.failNext("pullAppStackImage", "definite", UNCOVERED);
      expectFailure(await run(again), UNCOVERED);
      expect(touched()).toEqual([]);
      expect((await stackOf(stackId)).status).toBe("stopped");
    });

    it("stop, start and restart never pull an image: a refusing executor changes nothing for them", async () => {
      const { stackId } = await running([CACHE, WEB]);
      fake.failNext("pullAppStackImage", "definite", UNCOVERED);

      expect(await run(await enqueue(stackId, "stack.stop"))).toBeUndefined();
      expect(await run(await enqueue(stackId, "stack.start"))).toBeUndefined();
      expect(await run(await enqueue(stackId, "stack.restart"))).toBeUndefined();

      expect(trace()).not.toContain("pullAppStackImage");
      expect((await stackOf(stackId)).status).toBe("running");
    });
  });

  describe("a deploy, upgrade or rollback that fails in the API before the executor is asked to create (#186)", () => {
    // A version 2 plan whose web component has an environment secret: its create step reads the private values itself.
    const DB_PASSWORD = { name: "DB_PASSWORD", pieces: [{ parameterKey: "db_password", version: 1 }] };
    // A version 2 component that checks by a port, so it is also one of a version 1 plan's type.
    type PortChecked = AppStackPlanComponentV2 & Pick<AppStackPlanComponentV1, "healthcheck">;
    const v2 = (c: AppStackPlanComponentV1, secretEnvironment: AppStackPlanComponentV2["secretEnvironment"] = []): PortChecked => ({
      ...c,
      profile: "strict",
      secretEnvironment,
    });
    const WEB_V2 = v2({ ...WEB, environment: [{ name: "CACHE_HOST", value: "cache" }] }, [DB_PASSWORD]);
    const touched = () => trace().filter((c) => /^(create|start|restart|remove)AppStack|^publishAppStackRoutes/.test(c));

    function revisionV2(stackId: string, components: AppStackPlanComponentV1[], ingress = INGRESS): NewAppStackRevision {
      const revisionId = newAppEntityId("srev");
      const volumes = [...new Set(components.flatMap((c) => c.volumes.map((v) => v.volumeKey)))].sort().map((key) => ({ key }));
      const base = {
        schemaVersion: 2 as const,
        stackId,
        organizationId: ORG,
        hostAllocationId: ALLOC,
        templateVersionId: versionId,
        revisionId,
        components: components as AppStackPlanComponentV2[],
        volumes,
        ingress,
      };
      const plan: ApprovedStackPlan = { ...base, planHash: computeAppStackPlanHash(base) };
      expect(ApprovedStackPlanSchema.safeParse(plan).success).toBe(true);
      return {
        revisionId,
        templateVersionId: versionId,
        plan,
        planHash: plan.planHash,
        componentKeys: components.map((c) => c.key),
        volumeKeys: volumes.map((v) => v.key),
        cpuMilli: 250 * components.length,
        memoryBytes: 134217728 * components.length,
        parameters: [],
      };
    }

    /** An application of that plan brought to running, then stopped when asked, the fake's trace cleared. */
    async function installed(stop: boolean) {
      const created = await create([v2(CACHE), v2(WEB, [DB_PASSWORD])], INGRESS, revisionV2);
      await setAppStackSecretTransactional(db(), {
        organizationId: ORG,
        stackId: created.stackId,
        parameterKey: "db_password",
        value: "first",
        masterKey: config.secretsMasterKey,
      });
      await addDomain(created.stackId);
      expect(await run(created.write)).toBeUndefined();
      if (stop) expect(await run(await enqueue(created.stackId, "stack.stop"))).toBeUndefined();
      expect((await stackOf(created.stackId)).status).toBe(stop ? "stopped" : "running");
      fake.calls.length = 0;
      return created;
    }

    /** A runtime whose first lease renewal once `when` holds fails, as a database error would. */
    function refusingARenewal(when: () => boolean): AppStackRuntime {
      let spent = false;
      const guarded = new Proxy(db(), {
        get(target, prop) {
          const value: unknown = Reflect.get(target, prop, target);
          if (prop !== "update" || typeof value !== "function") return value;
          return (table: unknown) => {
            if (!spent && table === operations && when()) {
              spent = true;
              throw new Error("the lease could not be renewed");
            }
            return (value as (t: unknown) => unknown).call(target, table);
          };
        },
      });
      return new AppStackRuntime({ ...dbClient, db: guarded } as DatabaseClient, fake, config, clock);
    }

    /** A runtime that reads the private values once and cannot decrypt them the second time (the create step's). */
    function failingTheSecondRead(): AppStackRuntime {
      let reads = 0;
      const cfg = Object.defineProperty({ ...config }, "secretsMasterKey", {
        get: () => {
          reads += 1;
          return reads === 1 ? config.secretsMasterKey : randomBytes(32);
        },
      });
      return runtime(fake, cfg);
    }

    const FAILURES: readonly { readonly where: string; readonly start: () => Promise<AppStackRuntime>; readonly end?: () => Promise<void> }[] = [
      {
        where: "the lease renewal of the create step",
        start: async () => refusingARenewal(() => trace().at(-1) === "prepareAppStack"),
      },
      {
        where: "the write that marks the create step running",
        start: async () => {
          await db().execute(sql`CREATE FUNCTION rt3_refuse_create_running() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'refused'; END $$`);
          await db().execute(
            sql`CREATE TRIGGER rt3_refuse_create_running BEFORE UPDATE ON operation_steps FOR EACH ROW WHEN (NEW.key = 'create' AND NEW.status = 'running') EXECUTE FUNCTION rt3_refuse_create_running()`,
          );
          return runtime();
        },
        end: async () => {
          await db().execute(sql`DROP TRIGGER rt3_refuse_create_running ON operation_steps`);
          await db().execute(sql`DROP FUNCTION rt3_refuse_create_running()`);
        },
      },
      { where: "the read of the private values", start: async () => failingTheSecondRead() },
    ];

    for (const { where, start, end } of FAILURES) {
      it(`an upgrade of a running application that fails at ${where} ends as a pre-flight failure: it runs as before, its target is taken back`, async () => {
        const { stackId, rev } = await installed(false);
        const v2Rev = revisionV2(stackId, [v2(CACHE), WEB_V2]);
        const upgrade = await enqueue(stackId, "stack.upgrade", v2Rev);
        const rt = await start();
        let err: unknown;
        try {
          err = await run(upgrade, rt);
        } finally {
          await end?.();
        }

        expectFailure(err, "DOCKER_ENGINE_UNAVAILABLE");
        expect(touched()).toEqual([]);
        expect(await stackOf(stackId)).toMatchObject({ status: "running", appliedRevisionId: rev.revisionId, desiredRevisionId: rev.revisionId });
        expect(await healthOf(stackId)).toEqual({ cache: "healthy", web: "healthy" });
        expect(await deploymentOf(upgrade)).toMatchObject({ status: "failed", revisionId: v2Rev.revisionId, problem: "DOCKER_ENGINE_UNAVAILABLE" });
        expect((await opOf(upgrade.operation!.id)).status).toBe("failed");
        // The customer is still told where it stopped.
        expect((await stepsOf(upgrade))["create"]).toEqual(["failed", APP_STACK_STEP_FAILED_TEXT]);
      });

      it(`one of a stopped application that fails at ${where} leaves it stopped, its target taken back`, async () => {
        const { stackId, rev } = await installed(true);
        const upgrade = await enqueue(stackId, "stack.upgrade", revisionV2(stackId, [v2(CACHE), WEB_V2]));
        const rt = await start();
        let err: unknown;
        try {
          err = await run(upgrade, rt);
        } finally {
          await end?.();
        }

        expectFailure(err, "DOCKER_ENGINE_UNAVAILABLE");
        expect(touched()).toEqual([]);
        expect(await stackOf(stackId)).toMatchObject({ status: "stopped", appliedRevisionId: rev.revisionId, desiredRevisionId: rev.revisionId });
        expect(await healthOf(stackId)).toEqual({ cache: "stopped", web: "stopped" });
        expect(await deploymentOf(upgrade)).toMatchObject({ status: "failed", replacedStatus: "stopped" });
        expect((await stepsOf(upgrade))["create"]).toEqual(["failed", APP_STACK_STEP_FAILED_TEXT]);
      });
    }

    it("a refusal of the create call itself ends as before: the executor was asked, so the target stays and the application fails", async () => {
      const { stackId, rev } = await installed(false);
      const v2Rev = revisionV2(stackId, [v2(CACHE), WEB_V2]);
      const upgrade = await enqueue(stackId, "stack.upgrade", v2Rev);
      fake.failNext("createAppStackComponents", "definite");

      expectFailure(await run(upgrade), "DOCKER_ENGINE_UNAVAILABLE");

      expect(trace()).toContain("createAppStackComponents");
      expect(await stackOf(stackId)).toMatchObject({ status: "failed", appliedRevisionId: rev.revisionId, desiredRevisionId: v2Rev.revisionId });
    });
  });

  describe("a create the executor refuses before it changes anything (#111)", () => {
    // A further variable makes this plan different from the one that runs.
    const WEB_V2 = { ...WEB, environment: [{ name: "CACHE_HOST", value: "cache" }] };
    const STOPPED = { cache: "stopped", web: "stopped" };
    const touched = () => trace().filter((c) => /^(create|start|restart|remove)AppStack|^publishAppStackRoutes/.test(c));
    // A policy refusal of the plan, which the executor raises before its first removal or create.
    const REFUSED = "STACK_IMAGE_NOT_ALLOWED";
    const MARKED = { beforeChange: true };

    it("an upgrade of a running application refused that way leaves it as it was and takes its target back", async () => {
      const { stackId, rev } = await running([CACHE, WEB]);
      const v2 = revision(stackId, [CACHE, WEB_V2]);
      const upgrade = await enqueue(stackId, "stack.upgrade", v2);
      fake.failNext("createAppStackComponents", "definite", REFUSED, MARKED);

      expectFailure(await run(upgrade), REFUSED);

      // Nothing was started or removed, and the application's status is read, not guessed.
      expect(touched()).toEqual(["createAppStackComponents"]);
      expect(trace().at(-1)).toBe("getAppStackStatus");
      expect(await stackOf(stackId)).toMatchObject({ status: "running", appliedRevisionId: rev.revisionId, desiredRevisionId: rev.revisionId });
      expect(await healthOf(stackId)).toEqual({ cache: "healthy", web: "healthy" });
      expect(fake.stack(stackId).routes).toHaveLength(1);
      // The operation still ends failed with its reason, and the history keeps what was tried.
      expect(await deploymentOf(upgrade)).toMatchObject({ status: "failed", revisionId: v2.revisionId, problem: REFUSED });
      expect((await opOf(upgrade.operation!.id)).status).toBe("failed");
      expect((await opOf(upgrade.operation!.id)).errorCode).toBe("HOST_POLICY_DENIED");
      expect((await stepsOf(upgrade))["create"]).toEqual(["failed", APP_STACK_STEP_FAILED_TEXT]);
    });

    it("the same refusal without the mark keeps the target and fails the application: the executor may have changed a component", async () => {
      const { stackId, rev } = await running([CACHE, WEB]);
      const v2 = revision(stackId, [CACHE, WEB_V2]);
      const upgrade = await enqueue(stackId, "stack.upgrade", v2);
      fake.failNext("createAppStackComponents", "definite", REFUSED);

      expectFailure(await run(upgrade), REFUSED);

      expect(await stackOf(stackId)).toMatchObject({ status: "failed", appliedRevisionId: rev.revisionId, desiredRevisionId: v2.revisionId });
      expect(await deploymentOf(upgrade)).toMatchObject({ status: "failed", problem: REFUSED });
    });

    it("a refusal of any reason, or of none, that carries the mark is read the same way", async () => {
      for (const reason of [undefined, "STACK_BUSY", "STACK_NAMESPACE_CONFLICT", "STACK_COMPONENT_NOT_READY"]) {
        const { stackId, rev } = await running([CACHE, WEB]);
        const upgrade = await enqueue(stackId, "stack.upgrade", revision(stackId, [CACHE, WEB_V2]));
        fake.failNext("createAppStackComponents", "definite", reason, MARKED);
        expect(await run(upgrade)).toBeInstanceOf(ControlPlaneError);
        expect(await stackOf(stackId), String(reason)).toMatchObject({ status: "running", appliedRevisionId: rev.revisionId, desiredRevisionId: rev.revisionId });
        expect(touched()).toEqual(["createAppStackComponents"]);
      }
    });

    it("a rollback refused that way goes back to the revision that runs", async () => {
      const { stackId, rev } = await running([CACHE, WEB]);
      const v2 = revision(stackId, [CACHE, WEB_V2]);
      expect(await run(await enqueue(stackId, "stack.upgrade", v2))).toBeUndefined();
      const rollback = await enqueue(stackId, "stack.rollback", revision(stackId, rev.plan.components as AppStackPlanComponentV1[]));
      fake.failNext("createAppStackComponents", "definite", REFUSED, MARKED);

      expectFailure(await run(rollback), REFUSED);

      expect(await stackOf(stackId)).toMatchObject({ status: "running", appliedRevisionId: v2.revisionId, desiredRevisionId: v2.revisionId });
      expect(await healthOf(stackId)).toEqual({ cache: "healthy", web: "healthy" });
    });

    it("a stopped application stays stopped: nothing was started", async () => {
      const { stackId, rev } = await running([CACHE, WEB]);
      expect(await run(await enqueue(stackId, "stack.stop"))).toBeUndefined();
      expect((await stackOf(stackId)).status).toBe("stopped");
      fake.calls.length = 0;
      const upgrade = await enqueue(stackId, "stack.upgrade", revision(stackId, [CACHE, WEB_V2]));
      fake.failNext("createAppStackComponents", "definite", REFUSED, MARKED);

      expectFailure(await run(upgrade), REFUSED);

      expect(touched()).toEqual(["createAppStackComponents"]);
      expect(await stackOf(stackId)).toMatchObject({ status: "stopped", appliedRevisionId: rev.revisionId, desiredRevisionId: rev.revisionId, appliedRoutesHash: null });
      expect(await healthOf(stackId)).toEqual(STOPPED);
      expect(await deploymentOf(upgrade)).toMatchObject({ status: "failed", problem: REFUSED, replacedStatus: "stopped" });
      expect(fake.stack(stackId).routes).toEqual([]);
    });

    it("a redeploy with new settings refused that way keeps its target, as a deploy refused at pull does", async () => {
      const { stackId, rev } = await running([CACHE, WEB]);
      const v2 = revision(stackId, [CACHE, WEB_V2]);
      const deploy = await enqueue(stackId, "stack.deploy", v2);
      fake.failNext("createAppStackComponents", "definite", REFUSED, MARKED);

      expectFailure(await run(deploy), REFUSED);

      expect(await stackOf(stackId)).toMatchObject({ status: "running", appliedRevisionId: rev.revisionId, desiredRevisionId: v2.revisionId });
      expect(await healthOf(stackId)).toEqual({ cache: "healthy", web: "healthy" });
    });

    it("a first deploy refused that way ends as one refused at prepare ends", async () => {
      const early = await create([CACHE, WEB]);
      fake.failNext("prepareAppStack", "definite", REFUSED);
      expectFailure(await run(early.write), REFUSED);
      const atPrepare = { stack: await stackOf(early.stackId), health: await healthOf(early.stackId), deployment: await deploymentOf(early.write) };

      const late = await create([CACHE, WEB]);
      fake.failNext("createAppStackComponents", "definite", REFUSED, MARKED);
      expectFailure(await run(late.write), REFUSED);
      const atCreate = { stack: await stackOf(late.stackId), health: await healthOf(late.stackId), deployment: await deploymentOf(late.write) };

      expect(atPrepare.stack).toMatchObject({ status: "failed", appliedRevisionId: null });
      expect(atCreate.stack).toMatchObject({ status: atPrepare.stack.status, appliedRevisionId: atPrepare.stack.appliedRevisionId });
      expect(atCreate.health).toEqual(atPrepare.health);
      expect(atCreate.deployment).toMatchObject({ status: atPrepare.deployment.status, problem: atPrepare.deployment.problem });
    });

    it("a refusal that is only an engine failure, or an answer that was lost, is not read as one that changed nothing", async () => {
      const { stackId, rev } = await running([CACHE, WEB]);
      const v2 = revision(stackId, [CACHE, WEB_V2]);
      const upgrade = await enqueue(stackId, "stack.upgrade", v2);
      // An engine failure carries no mark, wherever it comes from.
      fake.failNext("createAppStackComponents", "definite");
      expectFailure(await run(upgrade), "DOCKER_ENGINE_UNAVAILABLE");
      expect(await stackOf(stackId)).toMatchObject({ status: "failed", appliedRevisionId: rev.revisionId, desiredRevisionId: v2.revisionId });

      // A lost answer is unknown, never a refusal.
      const again = await running([CACHE, WEB]);
      const lost = await enqueue(again.stackId, "stack.upgrade", revision(again.stackId, [CACHE, WEB_V2]));
      fake.failNext("createAppStackComponents", "ambiguous");
      expect(await run(lost)).toMatchObject({ code: "OPERATION_AMBIGUOUS" });
      expect((await stackOf(again.stackId)).status).toBe("unknown");
    });

    it("the mark is stored nowhere: the problem of the operation and the deployment is the reason alone", async () => {
      const { stackId } = await running([CACHE, WEB]);
      const upgrade = await enqueue(stackId, "stack.upgrade", revision(stackId, [CACHE, WEB_V2]));
      fake.failNext("createAppStackComponents", "definite", REFUSED, MARKED);
      const err = await run(upgrade);

      expectFailure(err, REFUSED);
      const stored = JSON.stringify([await opOf(upgrade.operation!.id), await deploymentOf(upgrade), await stepsOf(upgrade), await stackOf(stackId)]);
      expect(stored).not.toContain("before_change");
      expect(JSON.stringify(err)).not.toContain("before_change");
    });
  });

  describe("a refused change whose settle fails is parked unknown, not told as refused (#231)", () => {
    const WEB_V2 = { ...WEB, environment: [{ name: "CACHE_HOST", value: "cache" }] };

    /** The change run while its settle fails once; the worker then moves its operation to unknown. */
    async function parkedBySettle(write: AppStackWriteResult): Promise<unknown> {
      await refuseSettle();
      let err: unknown;
      try {
        err = await run(write);
      } finally {
        await allowSettle();
      }
      await transitionOperation(db(), write.operation!.id, "unknown");
      return err;
    }
    const expectParked = (err: unknown) => {
      expect(err).toBeInstanceOf(ControlPlaneError);
      expect((err as ControlPlaneError).code).toBe("OPERATION_AMBIGUOUS");
      expect((err as ControlPlaneError).message).toBe(APP_STACK_UNCERTAIN_TEXT);
    };
    const createOf = async (write: AppStackWriteResult) => (await stepsOf(write))["create"]?.[0];

    it("an upgrade refused at pull whose settle fails is parked unknown with create pending; recovery takes its target back", async () => {
      const { stackId, rev } = await running([CACHE, WEB]);
      const v2 = revision(stackId, [CACHE, WEB_V2]);
      const upgrade = await enqueue(stackId, "stack.upgrade", v2);
      fake.failNext("pullAppStackImage", "definite", "STACK_IMAGE_PULL_FAILED");

      expectParked(await parkedBySettle(upgrade));

      expect(trace()).toEqual(["pullAppStackImage", "getAppStackStatus"]);
      expect(await createOf(upgrade)).toBe("pending");
      expect(await deploymentOf(upgrade)).toMatchObject({ status: "unknown", problem: "OPERATION_AMBIGUOUS" });
      expect((await opOf(upgrade.operation!.id)).status).toBe("unknown");
      // Nothing took the new revision back yet: it is still what the application is asked to run.
      expect(await stackOf(stackId)).toMatchObject({ status: "unknown", appliedRevisionId: rev.revisionId, desiredRevisionId: v2.revisionId });

      fake.calls.length = 0;
      expect(await runtime().recover(await opOf(upgrade.operation!.id))).toBe("settled");

      expect(trace()).toEqual(["getAppStackStatus"]);
      expect(await stackOf(stackId)).toMatchObject({ status: "running", appliedRevisionId: rev.revisionId, desiredRevisionId: rev.revisionId });
      expect(await deploymentOf(upgrade)).toMatchObject({ status: "failed", revisionId: v2.revisionId });
      expect((await opOf(upgrade.operation!.id)).status).toBe("failed");
    });

    it("a rollback refused at pull whose settle fails is taken back to the revision that runs", async () => {
      const { stackId, rev } = await running([CACHE, WEB]);
      const v2 = revision(stackId, [CACHE, WEB_V2]);
      expect(await run(await enqueue(stackId, "stack.upgrade", v2))).toBeUndefined();
      const rollback = await enqueue(stackId, "stack.rollback", revision(stackId, rev.plan.components as AppStackPlanComponentV1[]));
      fake.failNext("pullAppStackImage", "definite", "STACK_IMAGE_PULL_FAILED");

      expectParked(await parkedBySettle(rollback));

      expect(await createOf(rollback)).toBe("pending");
      expect((await stackOf(stackId)).desiredRevisionId).not.toBe(v2.revisionId);

      expect(await runtime().recover(await opOf(rollback.operation!.id))).toBe("settled");

      expect(await stackOf(stackId)).toMatchObject({ status: "running", appliedRevisionId: v2.revisionId, desiredRevisionId: v2.revisionId });
      expect(await deploymentOf(rollback)).toMatchObject({ status: "failed" });
    });

    it("a settle that never works leaves the application unknown with its operation holding the lock; the repair of busy applications does not touch it", async () => {
      const { stackId, rev } = await running([CACHE, WEB]);
      const upgrade = await enqueue(stackId, "stack.upgrade", revision(stackId, [CACHE, WEB_V2]));
      fake.failNext("pullAppStackImage", "definite", "STACK_IMAGE_PULL_FAILED");
      expectParked(await parkedBySettle(upgrade));
      await refuseSettle();
      try {
        // The recovery's settle fails too: nothing moves, and the pass would try again.
        await expect(runtime().recover(await opOf(upgrade.operation!.id))).rejects.toThrow();
        expect(await repairOrphanedAppStackStatusesTransactional(db(), new Date(Date.now() + 3_600_000))).toBe(0);
      } finally {
        await allowSettle();
      }

      expect((await opOf(upgrade.operation!.id)).status).toBe("unknown");
      expect(await stackOf(stackId)).toMatchObject({ status: "unknown", appliedRevisionId: rev.revisionId });
      await expect(enqueue(stackId, "stack.restart")).rejects.toMatchObject({ code: "RESOURCE_LOCKED" });

      // The database is back: the next pass settles it as before.
      expect(await runtime().recover(await opOf(upgrade.operation!.id))).toBe("settled");
      expect(await stackOf(stackId)).toMatchObject({ status: "running", desiredRevisionId: rev.revisionId });
    });

    it("a settle that works still tells the refusal: the operation fails with its reason, as before", async () => {
      const { stackId } = await running([CACHE, WEB]);
      const upgrade = await enqueue(stackId, "stack.upgrade", revision(stackId, [CACHE, WEB_V2]));
      fake.failNext("pullAppStackImage", "definite", "STACK_IMAGE_PULL_FAILED");

      expectFailure(await run(upgrade), "DOCKER_ENGINE_UNAVAILABLE");

      expect((await opOf(upgrade.operation!.id)).status).toBe("failed");
      expect((await deploymentOf(upgrade)).status).toBe("failed");
    });

    it("a stop and a delete refused for sure whose settle fails are parked unknown the same way", async () => {
      const { stackId } = await running([CACHE, WEB]);
      const stop = await enqueue(stackId, "stack.stop");
      fake.failNext("stopAppStack", "definite");
      expectParked(await parkedBySettle(stop));
      expect(await deploymentOf(stop)).toMatchObject({ status: "unknown", problem: "OPERATION_AMBIGUOUS" });
      expect((await stackOf(stackId)).status).toBe("unknown");
      expect(await runtime().recover(await opOf(stop.operation!.id))).toBe("settled");

      const removal = await enqueue(stackId, "stack.delete");
      fake.failNext("removeAppStack", "definite");
      expectParked(await parkedBySettle(removal));
      expect(await deploymentOf(removal)).toMatchObject({ status: "unknown", problem: "OPERATION_AMBIGUOUS" });
      // A delete stays deleting: its only way on is to be asked again.
      expect((await stackOf(stackId)).status).toBe("deleting");
      expect((await opOf(removal.operation!.id)).status).toBe("unknown");
    });
  });

  describe("start, restart, stop, delete (13)", () => {
    it("stop withdraws the routes then stops; start brings it back and republishes", async () => {
      const { stackId } = await running();
      const routesHash = (await stackOf(stackId)).appliedRoutesHash;
      const stop = await enqueue(stackId, "stack.stop");

      expect(await run(stop)).toBeUndefined();

      expect(trace()).toEqual(["unpublishAppStackRoutes", "stopAppStack"]);
      expect((await stackOf(stackId)).status).toBe("stopped");
      expect((await stackOf(stackId)).appliedRoutesHash).toBeNull();
      expect(await healthOf(stackId)).toEqual({ cache: "stopped", web: "stopped" });
      expect(await stepsOf(stop)).toEqual(done("stack.stop"));
      expect(fake.stack(stackId).routes).toEqual([]);

      fake.calls.length = 0;
      const start = await enqueue(stackId, "stack.start");
      expect(await run(start)).toBeUndefined();
      expect(trace()).toEqual([
        "startAppStackComponent:cache",
        "getAppStackStatus",
        "startAppStackComponent:web",
        "getAppStackStatus",
        "getAppStackStatus",
        "publishAppStackRoutes",
      ]);
      expect((await stackOf(stackId)).status).toBe("running");
      expect((await stackOf(stackId)).appliedRoutesHash).toBe(routesHash);
      expect(await stepsOf(start)).toEqual(done("stack.start"));
    });

    it("a start after a stop longer than the grace of an alert is no trouble: the stop starts none, the start ends none (#361)", async () => {
      const { stackId } = await running();
      expect(await run(await enqueue(stackId, "stack.stop"))).toBeUndefined();
      // It stays stopped for longer than a down alert waits.
      await db().execute(sql`UPDATE app_stack_components SET updated_at = updated_at - interval '10 minutes',
        health_observed_at = health_observed_at - interval '10 minutes', unhealthy_since = unhealthy_since - interval '10 minutes' WHERE stack_id = ${stackId}`);
      expect(await run(await enqueue(stackId, "stack.start"))).toBeUndefined();
      expect((await stackOf(stackId)).status).toBe("running");
      const troubles = async () =>
        (await db().select().from(appStackComponents).where(eq(appStackComponents.stackId, stackId))).map((c) => [c.componentKey, c.health, c.unhealthySince]);
      expect(await troubles()).toEqual([["cache", "healthy", null], ["web", "healthy", null]]);

      // The reading that follows, between operations, finds a healthy application and leaves it so.
      await recordAppStackComponentHealthTransactional(db(), {
        organizationId: ORG,
        stackId,
        observedAt: new Date(),
        components: [{ componentKey: "cache", health: "healthy" }, { componentKey: "web", health: "healthy" }],
      });
      expect(await troubles()).toEqual([["cache", "healthy", null], ["web", "healthy", null]]);
      const read = await readAppStackAlerts(db(), new Date());
      expect(read.alerts.filter((a) => a.subject === stackId)).toEqual([]);
      expect(read.unseen).not.toContain(`app_stack_down:${stackId}`);
    });

    it("stop withdraws the routes even when no routes hash is stored", async () => {
      const { stackId } = await running();
      await db().update(appStacks).set({ appliedRoutesHash: null }).where(eq(appStacks.id, stackId));
      expect(fake.stack(stackId).routes).toHaveLength(1);
      const stop = await enqueue(stackId, "stack.stop");

      expect(await run(stop)).toBeUndefined();

      expect(trace()).toEqual(["unpublishAppStackRoutes", "stopAppStack"]);
      expect(fake.stack(stackId).routes).toEqual([]);
      expect(await stepsOf(stop)).toEqual(done("stack.stop"));
    });

    it("restart restarts every component and keeps the published routes", async () => {
      const { stackId, rev } = await running();
      const restart = await enqueue(stackId, "stack.restart");

      expect(await run(restart)).toBeUndefined();

      expect(trace().filter((c) => /^(start|restart)AppStackComponent/.test(c))).toEqual(["restartAppStackComponent:cache", "restartAppStackComponent:web"]);
      expect(trace()).not.toContain("publishAppStackRoutes");
      expect((await stackOf(stackId)).status).toBe("running");
      expect((await stackOf(stackId)).appliedRevisionId).toBe(rev.revisionId);
    });

    it("a start that fails for sure leaves the stack failed", async () => {
      const { stackId } = await running();
      expect(await run(await enqueue(stackId, "stack.stop"))).toBeUndefined();
      fake.failNext("startAppStackComponent", "definite");

      expectFailure(await run(await enqueue(stackId, "stack.start")), "DOCKER_ENGINE_UNAVAILABLE");
      expect((await stackOf(stackId)).status).toBe("failed");
    });

    it("a start of a failed application whose component loops after a reboot ends running (#349)", async () => {
      const web = component("web", { dependsOn: ["cache"], secretFiles: [{ envName: "APP_SECRET_FILE", parameterKey: "app_secret", version: 1 }] });
      const { stackId, write } = await create([CACHE, web]);
      await setAppStackSecretTransactional(db(), { organizationId: ORG, stackId, parameterKey: "app_secret", value: "first", masterKey: config.secretsMasterKey });
      expect(await run(write)).toBeUndefined();
      // Docker restarted the container before the executor ran and it loops for lack of its secret files.
      fake.stack(stackId).components.get("web")!.state = "restarting";
      await db().update(appStacks).set({ status: "failed" }).where(eq(appStacks.id, stackId));
      fake.calls.length = 0;

      const start = await enqueue(stackId, "stack.start");
      expect(await run(start)).toBeUndefined();

      expect(trace().filter((c) => /^(start|restart)AppStackComponent/.test(c))).toEqual(["startAppStackComponent:cache", "startAppStackComponent:web"]);
      expect(fake.stack(stackId).components.get("web")!.state).toBe("running");
      expect((await stackOf(stackId)).status).toBe("running");
      expect(await healthOf(stackId)).toEqual({ cache: "healthy", web: "healthy" });
      expect(await deploymentOf(start)).toMatchObject({ status: "succeeded", problem: null });
    });

    it("a start leaves a looping component without secret files as it is (#349)", async () => {
      const { stackId, rev } = await running([CACHE, WEB], false);
      fake.stack(stackId).components.get("web")!.state = "restarting";

      // Its files are not what is missing: the executor answers as for a running component and does not restart it.
      await expect(fake.startAppStackComponent({ plan: ApprovedStackPlanSchema.parse(rev.plan), componentKey: "web", secretFileContents: [] })).resolves.toEqual({
        componentKey: "web",
        outcome: "already_running",
      });
      expect(fake.stack(stackId).components.get("web")!.state).toBe("restarting");
    });

    it("a restart or a start refused at validate touches nothing and shows what runs; the operation fails with its reason", async () => {
      const web = component("web", { secretFiles: [{ envName: "APP_SECRET_FILE", parameterKey: "app_secret", version: 1 }] });
      const { stackId, write } = await create([CACHE, web]);
      await setAppStackSecretTransactional(db(), { organizationId: ORG, stackId, parameterKey: "app_secret", value: "first", masterKey: config.secretsMasterKey });
      expect(await run(write)).toBeUndefined();
      expect((await stackOf(stackId)).status).toBe("running");
      // The pinned version is gone (versions are immutable: only this test can lose one): every start of the plan is
      // refused before the executor is asked anything.
      await db().execute(sql`ALTER TABLE app_stack_secrets DISABLE TRIGGER trg_prevent_app_stack_secrets_mutation`);
      await db().delete(appStackSecrets).where(eq(appStackSecrets.stackId, stackId));
      await db().execute(sql`ALTER TABLE app_stack_secrets ENABLE TRIGGER trg_prevent_app_stack_secrets_mutation`);
      fake.calls.length = 0;

      const restart = await enqueue(stackId, "stack.restart");
      expectFailure(await run(restart), "STACK_SECRET_MISSING");

      expect(trace()).toEqual(["getAppStackStatus"]);
      expect((await stackOf(stackId)).status).toBe("running");
      expect(await healthOf(stackId)).toEqual({ cache: "healthy", web: "healthy" });
      expect(await deploymentOf(restart)).toMatchObject({ status: "failed", problem: "STACK_SECRET_MISSING" });
      expect((await opOf(restart.operation!.id)).status).toBe("failed");
      expect((await stepsOf(restart))["validate"]).toEqual(["failed", APP_STACK_STEP_FAILED_TEXT]);

      // A stop cut short by an API restart leaves it unknown while it still serves: a refused start shows that it does.
      await db().update(appStacks).set({ status: "unknown" }).where(eq(appStacks.id, stackId));
      fake.calls.length = 0;
      const start = await enqueue(stackId, "stack.start");
      expectFailure(await run(start), "STACK_SECRET_MISSING");
      expect(trace()).toEqual(["getAppStackStatus"]);
      expect((await stackOf(stackId)).status).toBe("running");
      expect(await deploymentOf(start)).toMatchObject({ status: "failed", problem: "STACK_SECRET_MISSING" });
    });

    it("a start of a stopped application refused at validate leaves it stopped, with or without a reading; the operation fails with its reason", async () => {
      const web = component("web", { secretFiles: [{ envName: "APP_SECRET_FILE", parameterKey: "app_secret", version: 1 }] });
      const { stackId, write } = await create([CACHE, web]);
      await setAppStackSecretTransactional(db(), { organizationId: ORG, stackId, parameterKey: "app_secret", value: "first", masterKey: config.secretsMasterKey });
      expect(await run(write)).toBeUndefined();
      expect(await run(await enqueue(stackId, "stack.stop"))).toBeUndefined();
      expect((await stackOf(stackId)).status).toBe("stopped");
      await db().execute(sql`ALTER TABLE app_stack_secrets DISABLE TRIGGER trg_prevent_app_stack_secrets_mutation`);
      await db().delete(appStackSecrets).where(eq(appStackSecrets.stackId, stackId));
      await db().execute(sql`ALTER TABLE app_stack_secrets ENABLE TRIGGER trg_prevent_app_stack_secrets_mutation`);
      fake.calls.length = 0;

      const start = await enqueue(stackId, "stack.start");
      expectFailure(await run(start), "STACK_SECRET_MISSING");
      expect(trace()).toEqual(["getAppStackStatus"]);
      expect((await stackOf(stackId)).status).toBe("stopped");
      expect(await healthOf(stackId)).toEqual({ cache: "stopped", web: "stopped" });
      expect(await deploymentOf(start)).toMatchObject({ status: "failed", problem: "STACK_SECRET_MISSING" });
      expect((await opOf(start.operation!.id)).status).toBe("failed");
      expect((await stepsOf(start))["validate"]).toEqual(["failed", APP_STACK_STEP_FAILED_TEXT]);

      // The executor cannot be read: nothing was touched either, so it stays stopped.
      fake.failNext("getAppStackStatus", "definite");
      const again = await enqueue(stackId, "stack.start");
      expectFailure(await run(again), "STACK_SECRET_MISSING");
      expect((await stackOf(stackId)).status).toBe("stopped");
      expect(await deploymentOf(again)).toMatchObject({ status: "failed", problem: "STACK_SECRET_MISSING" });
    });

    it("the start that follows a backup, refused at validate, ends failed: the platform stopped the application, not the customer", async () => {
      const web = component("web", { secretFiles: [{ envName: "APP_SECRET_FILE", parameterKey: "app_secret", version: 1 }] });
      const { stackId, write } = await create([CACHE, web]);
      await setAppStackSecretTransactional(db(), { organizationId: ORG, stackId, parameterKey: "app_secret", value: "first", masterKey: config.secretsMasterKey });
      expect(await run(write)).toBeUndefined();
      // The backup's stop: the containers are stopped and the application with them.
      expect(await run(await enqueue(stackId, "stack.stop"))).toBeUndefined();
      await db().execute(sql`ALTER TABLE app_stack_secrets DISABLE TRIGGER trg_prevent_app_stack_secrets_mutation`);
      await db().delete(appStackSecrets).where(eq(appStackSecrets.stackId, stackId));
      await db().execute(sql`ALTER TABLE app_stack_secrets ENABLE TRIGGER trg_prevent_app_stack_secrets_mutation`);
      const queued = await db().transaction((tx) =>
        enqueueAppStackResumeTransactional(tx, { organizationId: ORG, stackId, requestedByUserId: null, sourceOperationId: `op_backup_${String(n)}` }),
      );
      expect(queued?.kind).toBe("stack.start");
      const resume: AppStackWriteResult = { stack: await stackOf(stackId), revision: null, deployment: queued!.deployment, operation: queued!.operation, idempotentReplay: false };

      expectFailure(await run(resume), "STACK_SECRET_MISSING");
      expect((await stackOf(stackId)).status).toBe("failed");
      expect(await deploymentOf(resume)).toMatchObject({ status: "failed", problem: "STACK_SECRET_MISSING", replacedStatus: null });
      expect((await opOf(queued!.operation.id)).status).toBe("failed");
    });

    describe("the order the executor stops and removes in (#100)", () => {
      const requestOf = (method: string) => fake.calls.find((c) => c.method === method)?.request as Record<string, unknown>;

      it("a stop and a delete tell it the applied plan's components in plan order", async () => {
        const { stackId } = await running();
        const ref = { stackId, organizationId: ORG };
        const order = ["cache", "web"];

        expect(await run(await enqueue(stackId, "stack.stop"))).toBeUndefined();
        expect(requestOf("stopAppStack")).toEqual({ ...ref, order });
        expect(requestOf("unpublishAppStackRoutes")).toEqual(ref);

        fake.calls.length = 0;
        const gone = await running();
        const goneRef = { stackId: gone.stackId, organizationId: ORG };
        expect(await run(await enqueue(gone.stackId, "stack.delete"))).toBeUndefined();
        expect(requestOf("stopAppStack")).toEqual({ ...goneRef, order });
        expect(requestOf("removeAppStack")).toEqual({ ...goneRef, removeVolumes: false, order });
        expect(requestOf("unpublishAppStackRoutes")).toEqual(goneRef);
      });

      /** An upgrade that failed past create: the containers may be the asked-for version's, which the applied plan does not name. */
      const diverged = async () => {
        const created = await running();
        const v2 = revision(created.stackId, [CACHE, { ...WEB, environment: [{ name: "CACHE_HOST", value: "cache" }] }]);
        fake.failNext("createAppStackComponents", "definite");
        expect(await run(await enqueue(created.stackId, "stack.upgrade", v2))).toBeInstanceOf(ControlPlaneError);
        expect(await stackOf(created.stackId)).toMatchObject({ status: "failed", appliedRevisionId: created.rev.revisionId, desiredRevisionId: v2.revisionId });
        fake.calls.length = 0;
        return created.stackId;
      };

      it("an application whose installed version is not the one asked for is stopped without one", async () => {
        const stackId = await diverged();
        expect(await run(await enqueue(stackId, "stack.stop"))).toBeUndefined();
        expect(requestOf("stopAppStack")).toEqual({ stackId, organizationId: ORG });
        expect(requestOf("stopAppStack")).not.toHaveProperty("order");
      });

      it("an application whose installed version is not the one asked for is deleted without one", async () => {
        const stackId = await diverged();
        expect(await run(await enqueue(stackId, "stack.delete"))).toBeUndefined();
        expect(requestOf("stopAppStack")).not.toHaveProperty("order");
        expect(requestOf("removeAppStack")).not.toHaveProperty("order");
        expect(requestOf("removeAppStack")).toMatchObject({ removeVolumes: false });
        expect((await stackOf(stackId)).status).toBe("deleted");
      });

      it("an application whose first deploy never applied a revision is stopped and deleted without one", async () => {
        const { stackId, write } = await create([CACHE, WEB]);
        fake.failNext("createAppStackComponents", "definite");
        expect((await run(write)) as ControlPlaneError).toBeInstanceOf(ControlPlaneError);
        expect(await stackOf(stackId)).toMatchObject({ appliedRevisionId: null });
        fake.calls.length = 0;

        expect(await run(await enqueue(stackId, "stack.stop"))).toBeUndefined();
        expect(requestOf("stopAppStack")).toEqual({ stackId, organizationId: ORG });
        expect(requestOf("stopAppStack")).not.toHaveProperty("order");

        fake.calls.length = 0;
        expect(await run(await enqueue(stackId, "stack.delete"))).toBeUndefined();
        expect(requestOf("stopAppStack")).not.toHaveProperty("order");
        expect(requestOf("removeAppStack")).not.toHaveProperty("order");
        expect(requestOf("removeAppStack")).toMatchObject({ removeVolumes: false });
      });

      it("an applied revision whose plan no longer checks is stopped and deleted without one, as before", async () => {
        const { stackId, rev } = await running();
        const other = await running();
        // Revisions are immutable: only this test can give one a hash its plan does not have.
        await db().execute(sql`ALTER TABLE app_stack_revisions DISABLE TRIGGER trg_prevent_app_stack_revisions_mutation`);
        await db().update(appStackRevisions).set({ planHash: hex("not the plan") }).where(eq(appStackRevisions.id, rev.revisionId));
        await db().update(appStackRevisions).set({ planHash: hex("not the plan") }).where(eq(appStackRevisions.id, other.rev.revisionId));
        await db().execute(sql`ALTER TABLE app_stack_revisions ENABLE TRIGGER trg_prevent_app_stack_revisions_mutation`);

        expect(await run(await enqueue(stackId, "stack.stop"))).toBeUndefined();
        expect(requestOf("stopAppStack")).not.toHaveProperty("order");
        expect((await stackOf(stackId)).status).toBe("stopped");

        fake.calls.length = 0;
        expect(await run(await enqueue(other.stackId, "stack.delete"))).toBeUndefined();
        expect(requestOf("stopAppStack")).not.toHaveProperty("order");
        expect(requestOf("removeAppStack")).not.toHaveProperty("order");
        expect((await stackOf(other.stackId)).status).toBe("deleted");
      });
    });

    it("a stop that fails after the routes are withdrawn settles degraded with no routes hash", async () => {
      const { stackId } = await running();
      fake.failNext("stopAppStack", "definite");
      const stop = await enqueue(stackId, "stack.stop");

      expectFailure(await run(stop), "DOCKER_ENGINE_UNAVAILABLE");

      expect((await stackOf(stackId)).status).toBe("degraded");
      expect((await stackOf(stackId)).appliedRoutesHash).toBeNull();
      expect((await stepsOf(stop))["stop"]).toEqual(["failed", APP_STACK_STEP_FAILED_TEXT]);
    });

    describe("a stop the executor refuses because a task of the application runs (#324)", () => {
      it("publishes the addresses again after it withdrew them: the application stays running and reachable, and the customer is told why", async () => {
        const { stackId } = await running();
        const before = await stackOf(stackId);
        expect(before.appliedRoutesHash).not.toBeNull();
        fake.failNext("stopAppStack", "definite", "STACK_BUSY");
        const stop = await enqueue(stackId, "stack.stop");

        const refused = await run(stop);

        expectFailure(refused, "STACK_BUSY");
        expect((refused as ControlPlaneError).message).toMatch(/task/i);
        expect(trace().filter((c) => /AppStackRoutes$|^stopAppStack$/.test(c))).toEqual([
          "unpublishAppStackRoutes",
          "stopAppStack",
          "publishAppStackRoutes",
        ]);
        expect(fake.stack(stackId).routes).toHaveLength(1);
        expect(await stackOf(stackId)).toMatchObject({ status: "running", appliedRoutesHash: before.appliedRoutesHash });
        expect(await deploymentOf(stop)).toMatchObject({ status: "failed", problem: "STACK_BUSY" });
        expect(await opOf(stop.operation!.id)).toMatchObject({ status: "failed", errorCode: "RESOURCE_LOCKED" });
        expect((await stepsOf(stop))["stop"]).toEqual(["failed", APP_STACK_STEP_FAILED_TEXT]);
        expect(await healthOf(stackId)).toEqual({ cache: "healthy", web: "healthy" });
      });

      it("an application with no address has nothing to publish: it stays running and no route is written", async () => {
        const { stackId } = await running([CACHE, WEB], false);
        fake.failNext("stopAppStack", "definite", "STACK_BUSY");
        const stop = await enqueue(stackId, "stack.stop");

        expectFailure(await run(stop), "STACK_BUSY");

        expect(trace()).not.toContain("publishAppStackRoutes");
        expect(await stackOf(stackId)).toMatchObject({ status: "running", appliedRoutesHash: null });
        expect(await deploymentOf(stop)).toMatchObject({ status: "failed", problem: "STACK_BUSY" });
      });

      it("a refusal that publishes the addresses again but cannot is the old one: degraded, no routes hash, still told that a task runs", async () => {
        const { stackId } = await running();
        fake.failNext("stopAppStack", "definite", "STACK_BUSY");
        fake.failNext("publishAppStackRoutes", "definite");
        const stop = await enqueue(stackId, "stack.stop");

        expectFailure(await run(stop), "STACK_BUSY");

        expect(await stackOf(stackId)).toMatchObject({ status: "degraded", appliedRoutesHash: null });
        expect(fake.stack(stackId).routes).toEqual([]);
        expect(await deploymentOf(stop)).toMatchObject({ status: "failed", problem: "STACK_BUSY" });
      });

      it("addresses whose republication is not answered are left to the next route refresh: degraded, no routes hash", async () => {
        const { stackId } = await running();
        fake.failNext("stopAppStack", "definite", "STACK_BUSY");
        fake.failNext("publishAppStackRoutes", "ambiguous");
        const stop = await enqueue(stackId, "stack.stop");

        expectFailure(await run(stop), "STACK_BUSY");

        expect(await stackOf(stackId)).toMatchObject({ status: "degraded", appliedRoutesHash: null });
      });

      it("any other refusal after the withdrawal stays degraded and does not publish anything", async () => {
        const { stackId } = await running();
        fake.failNext("stopAppStack", "definite", "STACK_COMPONENT_NOT_READY");
        const stop = await enqueue(stackId, "stack.stop");

        expect(await run(stop)).toBeInstanceOf(ControlPlaneError);

        expect(trace()).not.toContain("publishAppStackRoutes");
        expect(await stackOf(stackId)).toMatchObject({ status: "degraded", appliedRoutesHash: null });
      });

      it("a delete refused the same way is delete_failed with its own sentence, and can be asked again", async () => {
        const { stackId } = await running();
        fake.failNext("stopAppStack", "definite", "STACK_BUSY");
        const del = await enqueue(stackId, "stack.delete");

        const refused = await run(del);
        expectFailure(refused, "STACK_BUSY");
        // It may already have withdrawn the routes or stopped the application: the text says so (#324).
        expect((refused as ControlPlaneError).message).toMatch(/already be stopped or unreachable/i);
        expect((refused as ControlPlaneError).message).toMatch(/asking for the delete again finishes it/i);

        expect((await stackOf(stackId)).status).toBe("delete_failed");
        expect(await deploymentOf(del)).toMatchObject({ status: "failed", problem: "STACK_BUSY" });
        expect(trace()).not.toContain("publishAppStackRoutes");
      });
    });

    it("a stop whose unpublish answer is lost: the recovery sees no routes and drops the hash, so the restart writes them again", async () => {
      const { stackId } = await running();
      const routesHash = (await stackOf(stackId)).appliedRoutesHash;
      expect(routesHash).not.toBeNull();
      const stop = await enqueue(stackId, "stack.stop");
      // The executor withdrew the routes; its answer could not be read.
      fake.failNext("unpublishAppStackRoutes", "ambiguous");

      expect(((await run(stop)) as ControlPlaneError).code).toBe("OPERATION_AMBIGUOUS");
      expect(trace()).toEqual(["unpublishAppStackRoutes"]);
      expect(fake.stack(stackId).routes).toEqual([]);
      await transitionOperation(db(), stop.operation!.id, "unknown");
      expect(await runtime().recover(await opOf(stop.operation!.id))).toBe("settled");
      expect(await stackOf(stackId)).toMatchObject({ status: "degraded", appliedRoutesHash: null });

      fake.calls.length = 0;
      expect(await run(await enqueue(stackId, "stack.restart"))).toBeUndefined();
      expect(trace()).toContain("publishAppStackRoutes");
      expect(fake.stack(stackId).routes).toHaveLength(1);
      expect(await stackOf(stackId)).toMatchObject({ status: "running", appliedRoutesHash: routesHash });
    });

    it("a stop the executor refuses before anything is withdrawn keeps the routes and their hash", async () => {
      const { stackId } = await running();
      const routesHash = (await stackOf(stackId)).appliedRoutesHash;
      fake.failNext("unpublishAppStackRoutes", "definite");

      expectFailure(await run(await enqueue(stackId, "stack.stop")), "DOCKER_ENGINE_UNAVAILABLE");

      expect(trace()).toEqual(["unpublishAppStackRoutes"]);
      expect(await stackOf(stackId)).toMatchObject({ status: "degraded", appliedRoutesHash: routesHash });
      expect(fake.stack(stackId).routes).toHaveLength(1);
    });

    it("a delete refused before anything of it was done says so, as every other action does (#325)", async () => {
      const { stackId } = await running();
      fake.failNext("unpublishAppStackRoutes", "definite", "STACK_NAMESPACE_CONFLICT");
      const del = await enqueue(stackId, "stack.delete");

      expectFailure(await run(del), "STACK_NAMESPACE_CONFLICT");

      expect((await stackOf(stackId)).status).toBe("delete_failed");
      expect(trace()).toEqual(["unpublishAppStackRoutes"]);
    });

    it("delete without data keeps the volumes; with destroyData it asks the executor to remove them", async () => {
      const kept = await running();
      const del = await enqueue(kept.stackId, "stack.delete");
      expect(await run(del)).toBeUndefined();
      expect(trace()).toEqual(["unpublishAppStackRoutes", "stopAppStack", "removeAppStack"]);
      expect((fake.calls.at(-1)!.request as { removeVolumes: boolean }).removeVolumes).toBe(false);
      const stack = await stackOf(kept.stackId);
      expect(stack.status).toBe("deleted");
      expect(stack.deletedAt).not.toBeNull();
      expect(await volumesOf(kept.stackId)).toEqual({ data: "retained" });
      expect(await stepsOf(del)).toEqual(done("stack.delete"));

      fake.calls.length = 0;
      const gone = await running();
      expect(await run(await enqueue(gone.stackId, "stack.delete", null, true))).toBeUndefined();
      expect((fake.calls.at(-1)!.request as { removeVolumes: boolean }).removeVolumes).toBe(true);
      expect((await stackOf(gone.stackId)).status).toBe("deleted");
      expect(await volumesOf(gone.stackId)).toEqual({ data: "removed" });
      expect(fake.stack(gone.stackId).volumes.size).toBe(0);
    });

    it("a volume still in use on a data-destroying delete: delete_failed, STACK_VOLUME_IN_USE", async () => {
      const { stackId } = await running();
      fake.volumesInUse.add("data");
      const del = await enqueue(stackId, "stack.delete", null, true);

      expectFailure(await run(del), "STACK_VOLUME_IN_USE");

      expect((await stackOf(stackId)).status).toBe("delete_failed");
      expect((await stackOf(stackId)).deletedAt).toBeNull();
      expect(await deploymentOf(del)).toMatchObject({ status: "failed", problem: "STACK_VOLUME_IN_USE" });
      expect((await opOf(del.operation!.id)).errorCode).toBe("RESOURCE_LOCKED");
    });

    it("a delete with a corrupt payload ends delete_failed with its deployment closed, so it can be asked again", async () => {
      const { stackId } = await running();
      const del = await enqueue(stackId, "stack.delete");

      expectFailure(await run(del, runtime(), {}), "STACK_TEMPLATE_INVALID");

      expect(fake.calls).toEqual([]);
      expect((await stackOf(stackId)).status).toBe("delete_failed");
      expect(await deploymentOf(del)).toMatchObject({ status: "failed", problem: "STACK_TEMPLATE_INVALID" });
      expect(await run(await enqueue(stackId, "stack.delete"))).toBeUndefined();
      expect((await stackOf(stackId)).status).toBe("deleted");
    });

    it("an ambiguous delete keeps the stack deleting", async () => {
      const { stackId } = await running();
      fake.failNext("removeAppStack", "ambiguous");
      const del = await enqueue(stackId, "stack.delete");

      expect(((await run(del)) as ControlPlaneError).code).toBe("OPERATION_AMBIGUOUS");

      expect((await stackOf(stackId)).status).toBe("deleting");
      expect(await deploymentOf(del)).toMatchObject({ status: "unknown", problem: "OPERATION_AMBIGUOUS" });
    });
  });

  describe("a policy refusal that is not about the software's list is told as it is (#325)", () => {
    const WEB_V2 = { ...WEB, environment: [{ name: "CACHE_HOST", value: "cache" }] };
    const REASONS = ["STACK_NAMESPACE_CONFLICT", "STACK_IMAGE_DIGEST_MISMATCH", "STACK_PLAN_HASH_MISMATCH"] as const;
    /** What the customer reads: the administrator is the one to contact, and the software is never called not allowed. */
    const toldAsIs = (reason: (typeof REASONS)[number]) => {
      const { code, text } = APP_STACK_FAILURE[reason];
      expect(code).toBe("HOST_POLICY_DENIED");
      expect(text).toMatch(/contact the server administrator/i);
      expect(text).not.toMatch(/not allowed|does not allow|try again/i);
      expect(text).not.toBe(APP_STACK_FAILURE.STACK_IMAGE_NOT_ALLOWED.text);
      return text;
    };

    it.each(REASONS)("%s: a first deploy fails with that problem, not with the list of software", async (reason) => {
      const text = toldAsIs(reason);
      const { stackId, write } = await create([CACHE, WEB]);
      fake.failNext("createAppStackComponents", "definite", reason, { beforeChange: true });

      expectFailure(await run(write), reason);

      expect(await stackOf(stackId)).toMatchObject({ status: "failed", appliedRevisionId: null });
      expect(await deploymentOf(write)).toMatchObject({ status: "failed", problem: reason });
      expect(await opOf(write.operation!.id)).toMatchObject({ status: "failed", errorCode: "HOST_POLICY_DENIED", errorMessage: text });
    });

    it.each(REASONS)("%s: an upgrade of a running application leaves it running and stores that problem", async (reason) => {
      const text = toldAsIs(reason);
      const { stackId, rev } = await running([CACHE, WEB]);
      const v2 = revision(stackId, [CACHE, WEB_V2]);
      const upgrade = await enqueue(stackId, "stack.upgrade", v2);
      fake.failNext("createAppStackComponents", "definite", reason, { beforeChange: true });

      expectFailure(await run(upgrade), reason);

      expect(await stackOf(stackId)).toMatchObject({ status: "running", appliedRevisionId: rev.revisionId });
      expect(await deploymentOf(upgrade)).toMatchObject({ status: "failed", revisionId: v2.revisionId, problem: reason });
      expect(await opOf(upgrade.operation!.id)).toMatchObject({ status: "failed", errorCode: "HOST_POLICY_DENIED", errorMessage: text });
    });

    it.each(REASONS)("%s: a delete ends delete_failed with that problem, says it did not finish, and can be asked again", async (reason) => {
      const { stackId } = await running([CACHE, WEB]);
      fake.failNext("removeAppStack", "definite", reason);
      const del = await enqueue(stackId, "stack.delete");

      const text = expectDeleteUnfinished(await run(del), reason);

      expect((await stackOf(stackId)).status).toBe("delete_failed");
      expect(await deploymentOf(del)).toMatchObject({ status: "failed", problem: reason });
      expect(await opOf(del.operation!.id)).toMatchObject({ status: "failed", errorCode: "HOST_POLICY_DENIED", errorMessage: text });
      expect(await run(await enqueue(stackId, "stack.delete"))).toBeUndefined();
      expect((await stackOf(stackId)).status).toBe("deleted");
    });
  });

  // The executor found no free block in the range of the site and application networks (#99): the server's fault, told
  // as it is, and a deploy that never started leaves nothing behind.
  describe("a refusal because the range of network addresses is full is told as it is (#99)", () => {
    const PROBLEM = "STACK_NETWORK_RANGE_FULL";
    const told = () => {
      const { code, text } = APP_STACK_FAILURE[PROBLEM];
      expect(code).toBe("HOST_POLICY_DENIED");
      expect(text).toMatch(/no room left/i);
      expect(text).toMatch(/contact the server administrator/i);
      expect(text).not.toMatch(/not allowed|does not allow|try again|network|address|docker/i);
      expect(text).not.toBe(APP_STACK_FAILURE.STACK_SAFETY_REFUSED.text);
      return text;
    };

    it("a first deploy fails with that problem and its own code at the preparation of the networks", async () => {
      const text = told();
      const { stackId, write } = await create([CACHE, WEB]);
      fake.failNext("prepareAppStack", "definite", PROBLEM);

      expectFailure(await run(write), PROBLEM);

      expect(trace()).toEqual(["pullAppStackImage", "pullAppStackImage", "prepareAppStack"]);
      expect(await stackOf(stackId)).toMatchObject({ status: "failed", appliedRevisionId: null });
      expect(await deploymentOf(write)).toMatchObject({ status: "failed", problem: PROBLEM });
      expect(await opOf(write.operation!.id)).toMatchObject({ status: "failed", errorCode: "HOST_POLICY_DENIED", errorMessage: text });
    });
  });

  // The executor's hardening check and its name check refuse with the code and no reason (#335): the refusal is a fault of
  // this server, not of the software's list.
  describe("a refusal of the executor's own safety checks, with no reason, is told as it is (#335)", () => {
    const WEB_V2 = { ...WEB, environment: [{ name: "CACHE_HOST", value: "cache" }] };
    const NO_REASON = { code: "HOST_POLICY_DENIED" } as const;
    const PROBLEM = "STACK_SAFETY_REFUSED";
    const told = () => {
      const { code, text } = APP_STACK_FAILURE[PROBLEM];
      expect(code).toBe("HOST_POLICY_DENIED");
      expect(text).toMatch(/contact the server administrator/i);
      expect(text).not.toMatch(/not allowed|does not allow|try again/i);
      expect(text).not.toBe(APP_STACK_FAILURE.STACK_IMAGE_NOT_ALLOWED.text);
      return text;
    };

    it("a first deploy fails with that problem, not with the list of software", async () => {
      const text = told();
      const { stackId, write } = await create([CACHE, WEB]);
      fake.failNext("createAppStackComponents", "definite", undefined, { beforeChange: true, ...NO_REASON });

      expectFailure(await run(write), PROBLEM);

      expect(await stackOf(stackId)).toMatchObject({ status: "failed", appliedRevisionId: null });
      expect(await deploymentOf(write)).toMatchObject({ status: "failed", problem: PROBLEM });
      expect(await opOf(write.operation!.id)).toMatchObject({ status: "failed", errorCode: "HOST_POLICY_DENIED", errorMessage: text });
    });

    it("an upgrade of a running application leaves it running and stores that problem", async () => {
      const text = told();
      const { stackId, rev } = await running([CACHE, WEB]);
      const upgrade = await enqueue(stackId, "stack.upgrade", revision(stackId, [CACHE, WEB_V2]));
      fake.failNext("createAppStackComponents", "definite", undefined, { beforeChange: true, ...NO_REASON });

      expectFailure(await run(upgrade), PROBLEM);

      expect(await stackOf(stackId)).toMatchObject({ status: "running", appliedRevisionId: rev.revisionId });
      expect(await deploymentOf(upgrade)).toMatchObject({ status: "failed", problem: PROBLEM });
      expect(await opOf(upgrade.operation!.id)).toMatchObject({ status: "failed", errorCode: "HOST_POLICY_DENIED", errorMessage: text });
    });

    it("a refusal that carries the software's own reason keeps its problem and its text", async () => {
      const { stackId, write } = await create([CACHE, WEB]);
      fake.failNext("createAppStackComponents", "definite", "STACK_IMAGE_NOT_ALLOWED", { beforeChange: true });

      expectFailure(await run(write), "STACK_IMAGE_NOT_ALLOWED");

      expect(await stackOf(stackId)).toMatchObject({ status: "failed" });
      expect(await opOf(write.operation!.id)).toMatchObject({ errorMessage: APP_STACK_FAILURE.STACK_IMAGE_NOT_ALLOWED.text });
    });

    it("a delete ends delete_failed with that problem, says it did not finish, and can be asked again", async () => {
      const { stackId } = await running([CACHE, WEB]);
      fake.failNext("removeAppStack", "definite", undefined, NO_REASON);
      const del = await enqueue(stackId, "stack.delete");

      const text = expectDeleteUnfinished(await run(del), PROBLEM);

      expect((await stackOf(stackId)).status).toBe("delete_failed");
      expect(await deploymentOf(del)).toMatchObject({ status: "failed", problem: PROBLEM });
      expect(await opOf(del.operation!.id)).toMatchObject({ status: "failed", errorCode: "HOST_POLICY_DENIED", errorMessage: text });
      expect(await run(await enqueue(stackId, "stack.delete"))).toBeUndefined();
      expect((await stackOf(stackId)).status).toBe("deleted");
    });
  });

  describe("stack.recreate_component (#352)", () => {
    /** The enqueue, and the payload the worker hands `apply` (the outbox row carries the component key). */
    async function ask(stackId: string, componentKey: string) {
      const write = await enqueue(stackId, "stack.recreate_component", null, false, componentKey);
      const payload = { operationId: write.operation!.id, stackId, deploymentId: write.deployment!.id, revisionId: write.deployment!.revisionId, componentKey };
      return { write, payload };
    }
    const recreateCalls = () => trace().filter((c) => /^(start|restart)AppStackComponent/.test(c));

    it("replaces the one component and restarts what depends on it; no pull, no prepare, no new revision, and the layer it had is forgotten", async () => {
      const { stackId, rev } = await measured();
      const routesHash = (await stackOf(stackId)).appliedRoutesHash;
      const { write, payload } = await ask(stackId, "cache");
      expect((await stackOf(stackId)).status).toBe("updating");

      expect(await run(write, runtime(), payload)).toBeUndefined();

      const create = fake.calls.filter((c) => c.method === "createAppStackComponents");
      expect(create).toHaveLength(1);
      expect((create[0]!.request as { recreate?: string }).recreate).toBe("cache");
      expect(trace()).not.toContain("pullAppStackImage");
      expect(trace()).not.toContain("prepareAppStack");
      expect(trace()).not.toContain("stopAppStack");
      expect(trace()).not.toContain("removeAppStackComponents");
      expect(trace()).not.toContain("publishAppStackRoutes");
      // The target is started; web depends on it, so it restarts.
      expect(recreateCalls()).toEqual(["startAppStackComponent:cache", "restartAppStackComponent:web"]);
      expect(fake.stack(stackId).components.get("cache")?.state).toBe("running");

      const stack = await stackOf(stackId);
      expect(stack.status).toBe("running");
      expect(stack.appliedRevisionId).toBe(rev.revisionId);
      expect(stack.appliedRoutesHash).toBe(routesHash);
      expect(await deploymentOf(write)).toMatchObject({ status: "succeeded", problem: null });
      expect((await opOf(write.operation!.id)).status).toBe("succeeded");
      expect(await stepsOf(write)).toEqual(done("stack.recreate_component"));
      expect(await healthOf(stackId)).toEqual({ cache: "healthy", web: "healthy" });
      // Cleared in the transaction that settled it, so the large-layer alert ends at once; the dependant kept its container.
      expect(await sizesOf(stackId)).toEqual({ cache: null, web: LAYER });
    });

    it("a component nothing depends on is replaced alone: no other component is created, started or restarted", async () => {
      const { stackId } = await measured();
      const { write, payload } = await ask(stackId, "web");

      expect(await run(write, runtime(), payload)).toBeUndefined();

      expect(recreateCalls()).toEqual(["startAppStackComponent:web"]);
      expect(trace().filter((c) => c.endsWith(":cache"))).toEqual([]);
      expect(await sizesOf(stackId)).toEqual({ cache: LAYER, web: null });
      expect((await stackOf(stackId)).status).toBe("running");
    });

    it("an image the server no longer holds is refused before anything changed: nothing is pulled, the application shows what runs, the layer is kept", async () => {
      const { stackId } = await measured();
      const { write, payload } = await ask(stackId, "web");
      fake.failNext("createAppStackComponents", "definite", "STACK_IMAGE_MISSING", { beforeChange: true });

      expectFailure(await run(write, runtime(), payload), "STACK_IMAGE_MISSING");

      expect(trace()).not.toContain("pullAppStackImage");
      expect(recreateCalls()).toEqual([]);
      expect((await stackOf(stackId)).status).toBe("running");
      expect(await healthOf(stackId)).toEqual({ cache: "healthy", web: "healthy" });
      expect(await deploymentOf(write)).toMatchObject({ status: "failed", problem: "STACK_IMAGE_MISSING" });
      expect(await sizesOf(stackId)).toEqual({ cache: LAYER, web: LAYER });
      expect((await stepsOf(write))["create"]).toEqual(["failed", APP_STACK_STEP_FAILED_TEXT]);
    });

    it("a start that fails after the new container exists leaves the application failed, removes nothing, and forgets the old layer", async () => {
      const { stackId, rev } = await measured();
      const { write, payload } = await ask(stackId, "web");
      fake.failNext("startAppStackComponent", "definite");

      expectFailure(await run(write, runtime(), payload), "DOCKER_ENGINE_UNAVAILABLE");

      expect(trace()).not.toContain("removeAppStackComponents");
      expect(fake.stack(stackId).components.has("web")).toBe(true);
      const stack = await stackOf(stackId);
      expect(stack.status).toBe("failed");
      expect(stack.appliedRevisionId).toBe(rev.revisionId);
      expect(await deploymentOf(write)).toMatchObject({ status: "failed", problem: "DOCKER_ENGINE_UNAVAILABLE" });
      expect(await sizesOf(stackId)).toEqual({ cache: LAYER, web: null });
    });

    it("a payload that names no component of the plan is refused at validate and touches nothing", async () => {
      const { stackId } = await measured();
      const { write, payload } = await ask(stackId, "web");

      expectFailure(await run(write, runtime(), { ...payload, componentKey: "ghost" }), "STACK_TEMPLATE_INVALID");
      expect(trace()).toEqual(["getAppStackStatus"]);
      expect((await stackOf(stackId)).status).toBe("running");
      expect(await sizesOf(stackId)).toEqual({ cache: LAYER, web: LAYER });

      const second = await ask(stackId, "web");
      const { componentKey: _dropped, ...bare } = second.payload;
      fake.calls.length = 0;
      expectFailure(await run(second.write, runtime(), bare), "STACK_TEMPLATE_INVALID");
      expect(trace()).not.toContain("createAppStackComponents");
      expect((await opOf(second.write.operation!.id)).status).toBe("failed");
    });
  });

  describe("route refresh (the observer's system stack.deploy, trigger routes)", () => {
    const NOT_NEEDED = ["reserve", "pull", "prepare", "create", "start", "health"] as const;
    const refreshSteps = (publish: [string, string] = ["succeeded", APP_STACK_STEP_DONE_TEXT.publish]) => ({
      ...done("stack.deploy"),
      ...Object.fromEntries(NOT_NEEDED.map((k) => [k, ["skipped", APP_STACK_STEP_NOT_NEEDED_TEXT]])),
      publish,
    });
    const refresh = (stackId: string) => {
      n += 1;
      return enqueueAppStackOperationTransactional(db(), {
        organizationId: ORG,
        stackId,
        kind: "stack.deploy",
        requestedByUserId: null,
        idempotencyKey: `${APP_STACK_ROUTES_KEY_PREFIX}${hex(String(n)).slice(0, 32)}`,
        requestHash: hex(`routes ${String(n)}`),
        revision: null,
        destroyData: false,
      });
    };
    const addHost = (stackId: string, hostname: string) =>
      addAppStackDomainsTransactional(db(), { organizationId: ORG, stackId, entries: [{ hostname, componentKey: "web", internalPort: 8080 }] });
    const routedHosts = (stackId: string) => fake.stack(stackId).routes.flatMap((r) => r.hosts.map((h) => h.hostname)).sort();
    const revisionsOf = async (stackId: string) => (await db().select().from(appStackRevisions).where(eq(appStackRevisions.stackId, stackId))).length;
    const domainStatus = async (hostname: string) =>
      (await db().select().from(appStackDomains).where(eq(appStackDomains.hostname, hostname)))[0]!.status;

    it("a stopped accessory and a removed address: one status read and one publish, nothing started, the address withdrawn", async () => {
      const { stackId, rev, write } = await create([CACHE, WEB]);
      const keep = `keep${String(n)}.example.test`;
      const gone = `gone${String(n)}.example.test`;
      await addHost(stackId, keep);
      await addHost(stackId, gone);
      expect(await run(write)).toBeUndefined();
      expect(routedHosts(stackId)).toEqual([gone, keep]);
      fake.stack(stackId).components.get("cache")!.state = "exited";
      await db().delete(appStackDomains).where(eq(appStackDomains.hostname, gone));
      fake.calls.length = 0;
      const op = await refresh(stackId);

      expect(await run(op)).toBeUndefined();

      expect(trace()).toEqual(["getAppStackStatus", "publishAppStackRoutes"]);
      expect(routedHosts(stackId)).toEqual([keep]);
      const stack = await stackOf(stackId);
      expect(stack).toMatchObject({ status: "degraded", appliedRevisionId: rev.revisionId, desiredRevisionId: rev.revisionId });
      expect(stack.appliedRoutesHash).toBe(appStackRoutesHash(fake.stack(stackId).routes));
      expect(await revisionsOf(stackId)).toBe(1);
      expect(await stepsOf(op)).toEqual(refreshSteps());
      expect(await deploymentOf(op)).toMatchObject({ status: "succeeded", problem: null });
      expect(await healthOf(stackId)).toEqual({ cache: "stopped", web: "healthy" });
    });

    it("a refresh between the flaps of an address's target moves the start of its trouble no more than the observer does (#361)", async () => {
      const { stackId } = await running();
      const read = (health: "healthy" | "unhealthy", observedAt: Date) =>
        recordAppStackComponentHealthTransactional(db(), {
          organizationId: ORG,
          stackId,
          observedAt,
          components: [{ componentKey: "cache", health: "healthy" }, { componentKey: "web", health }],
        });
      const web = async () => (await db().select().from(appStackComponents).where(eq(appStackComponents.stackId, stackId))).find((c) => c.componentKey === "web")!;

      // The target goes down, and has been for 8 minutes when it comes back.
      await read("unhealthy", new Date(clock.now()));
      await db().execute(sql`UPDATE app_stack_components SET updated_at = updated_at - interval '8 minutes', unhealthy_since = unhealthy_since - interval '8 minutes'
        WHERE stack_id = ${stackId} AND component_key = 'web'`);
      const began = (await web()).unhealthySince!;
      await read("healthy", new Date(clock.now()));

      // The observer's refresh reads it healthy: a reading between operations, so the trouble is not over.
      expect(await run(await refresh(stackId))).toBeUndefined();
      expect((await web()).unhealthySince).toEqual(began);

      // It fails again, and the alert counts from the first trouble, past the grace.
      await read("unhealthy", new Date());
      const alerts = (await readAppStackAlerts(db(), new Date())).alerts.filter((a) => a.subject === stackId);
      expect(alerts).toMatchObject([{ kind: "app_stack_down", severity: "critical", since: began.toISOString() }]);
    });

    it("the last address removed: exactly a status read and an unpublish, no routes hash", async () => {
      const { stackId } = await running();
      await db().delete(appStackDomains).where(eq(appStackDomains.stackId, stackId));
      const op = await refresh(stackId);

      expect(await run(op)).toBeUndefined();

      expect(trace()).toEqual(["getAppStackStatus", "unpublishAppStackRoutes"]);
      expect(fake.stack(stackId).routes).toEqual([]);
      expect(await stackOf(stackId)).toMatchObject({ status: "running", appliedRoutesHash: null });
      expect(await stepsOf(op)).toEqual(refreshSteps());
    });

    // Issue #377: after an executor restart a command check starts again, and a status read waits only a few seconds for it.
    it("a published target whose check has not finished its first run keeps its route: one status read, no publish and no unpublish (issue #377)", async () => {
      const { stackId } = await running();
      const before = await stackOf(stackId);
      const published = routedHosts(stackId);
      expect(published).toHaveLength(1);
      fake.holdNotRun("web");
      const op = await refresh(stackId);

      expect(await run(op)).toBeUndefined();

      expect(trace()).toEqual(["getAppStackStatus"]);
      expect(routedHosts(stackId)).toEqual(published);
      expect(await stackOf(stackId)).toMatchObject({ appliedRoutesHash: before.appliedRoutesHash, appliedRevisionId: before.appliedRevisionId });
      // It is recorded as not known yet, and the address it serves stays live.
      expect(await healthOf(stackId)).toEqual({ cache: "healthy", web: "unknown" });
      expect(await domainStatus(published[0]!)).toBe("active");
      expect(await stepsOf(op)).toEqual(refreshSteps());
    });

    it("a target whose check has not finished its first run is never newly published: its address waits for a read that finds it healthy (issue #377)", async () => {
      const { stackId } = await running();
      await db().delete(appStackDomains).where(eq(appStackDomains.stackId, stackId));
      expect(await run(await refresh(stackId))).toBeUndefined();
      expect(fake.stack(stackId).routes).toEqual([]);
      expect((await stackOf(stackId)).appliedRoutesHash).toBeNull();
      const added = `fresh${String(n)}.example.test`;
      await addHost(stackId, added);
      fake.holdNotRun("web");
      fake.calls.length = 0;

      expect(await run(await refresh(stackId))).toBeUndefined();

      expect(trace()).toEqual(["getAppStackStatus"]);
      expect(fake.stack(stackId).routes).toEqual([]);
      expect(await domainStatus(added)).toBe("pending");
      expect((await stackOf(stackId)).appliedRoutesHash).toBeNull();

      fake.holdNotRun("web", 0);
      fake.calls.length = 0;
      expect(await run(await refresh(stackId))).toBeUndefined();
      expect(trace()).toEqual(["getAppStackStatus", "publishAppStackRoutes"]);
      expect(routedHosts(stackId)).toEqual([added]);
    });

    it("a published target the observer found looping (stored unhealthy) is withdrawn although its check has not run (issue #377, #367)", async () => {
      const { stackId } = await running();
      await recordAppStackComponentHealthTransactional(db(), {
        organizationId: ORG,
        stackId,
        observedAt: new Date(clock.now()),
        components: [{ componentKey: "cache", health: "healthy" }, { componentKey: "web", health: "unhealthy" }],
      });
      fake.holdNotRun("web");

      expect(await run(await refresh(stackId))).toBeUndefined();

      expect(trace()).toEqual(["getAppStackStatus", "unpublishAppStackRoutes"]);
      expect(fake.stack(stackId).routes).toEqual([]);
      expect((await stackOf(stackId)).appliedRoutesHash).toBeNull();
    });

    it("an address added while its target is unhealthy stays pending; a later refresh publishes it once the target reads healthy", async () => {
      const { stackId } = await running();
      const added = `added${String(n)}.example.test`;
      await addHost(stackId, added);
      fake.setHealth("web", "unhealthy");
      const first = await refresh(stackId);

      expect(await run(first)).toBeUndefined();

      expect(trace()).toEqual(["getAppStackStatus", "unpublishAppStackRoutes"]);
      expect(fake.stack(stackId).routes).toEqual([]);
      expect(await domainStatus(added)).toBe("pending");
      // A refresh judges no component: the stack stays one the observer refreshes.
      expect(await stackOf(stackId)).toMatchObject({ status: "degraded", appliedRoutesHash: null });

      fake.setHealth("web", "healthy");
      fake.calls.length = 0;
      const second = await refresh(stackId);
      expect(await run(second)).toBeUndefined();

      expect(trace()).toEqual(["getAppStackStatus", "publishAppStackRoutes"]);
      expect(routedHosts(stackId)).toHaveLength(2);
      expect(routedHosts(stackId)).toContain(added);
      expect(await domainStatus(added)).toBe("active");
      expect(await stackOf(stackId)).toMatchObject({ status: "running", appliedRoutesHash: appStackRoutesHash(fake.stack(stackId).routes) });
    });

    it("a publish that fails for sure: degraded, the routes hash and the file unchanged", async () => {
      const { stackId } = await running();
      const before = await stackOf(stackId);
      await addHost(stackId, `more${String(n)}.example.test`);
      fake.failNext("publishAppStackRoutes", "definite");
      const op = await refresh(stackId);

      expectFailure(await run(op), "DOCKER_ENGINE_UNAVAILABLE");

      expect(trace()).toEqual(["getAppStackStatus", "publishAppStackRoutes"]);
      expect(routedHosts(stackId)).toHaveLength(1);
      expect(await stackOf(stackId)).toMatchObject({ status: "degraded", appliedRoutesHash: before.appliedRoutesHash, appliedRevisionId: before.appliedRevisionId });
      expect(await stepsOf(op)).toEqual({ ...refreshSteps(["failed", APP_STACK_STEP_FAILED_TEXT]), settle: ["skipped", APP_STACK_STEP_SKIPPED_TEXT] });
    });

    /** The refresh parked unknown as the worker does, then recovered. */
    async function recovered(op: AppStackWriteResult) {
      expect(((await run(op)) as ControlPlaneError).code).toBe("OPERATION_AMBIGUOUS");
      await transitionOperation(db(), op.operation!.id, "unknown");
      fake.calls.length = 0;
      expect(await runtime().recover(await opOf(op.operation!.id))).toBe("settled");
      expect(trace()).toEqual(["getAppStackStatus"]);
      fake.calls.length = 0;
    }

    it("an unpublish in doubt while the target is unhealthy: recovered degraded, never failed, and the next refresh restores the routes", async () => {
      const { stackId } = await running();
      fake.setHealth("web", "unhealthy");
      fake.failNext("unpublishAppStackRoutes", "ambiguous");
      const op = await refresh(stackId);

      await recovered(op);

      expect(await opOf(op.operation!.id)).toMatchObject({ status: "succeeded" });
      expect(await stackOf(stackId)).toMatchObject({ status: "degraded", appliedRoutesHash: null });
      fake.setHealth("web", "healthy");
      expect(await run(await refresh(stackId))).toBeUndefined();
      expect(trace()).toEqual(["getAppStackStatus", "publishAppStackRoutes"]);
      expect(routedHosts(stackId)).toHaveLength(1);
      expect(await stackOf(stackId)).toMatchObject({ status: "running", appliedRoutesHash: appStackRoutesHash(fake.stack(stackId).routes) });
    });

    it("a publish in doubt with an accessory missing: recovered degraded with a routes hash the next refresh rewrites", async () => {
      const { stackId } = await running();
      await addHost(stackId, `added${String(n)}.example.test`);
      fake.stack(stackId).components.delete("cache");
      fake.failNext("publishAppStackRoutes", "ambiguous");
      const op = await refresh(stackId);

      await recovered(op);

      expect(await opOf(op.operation!.id)).toMatchObject({ status: "succeeded" });
      const stack = await stackOf(stackId);
      expect(stack.status).toBe("degraded");
      expect(routedHosts(stackId)).toHaveLength(2);
      expect(stack.appliedRoutesHash).not.toBeNull();
      expect(stack.appliedRoutesHash).not.toBe(appStackRoutesHash(fake.stack(stackId).routes));
      expect(await run(await refresh(stackId))).toBeUndefined();
      expect(trace()).toEqual(["getAppStackStatus", "publishAppStackRoutes"]);
      expect((await stackOf(stackId)).appliedRoutesHash).toBe(appStackRoutesHash(fake.stack(stackId).routes));
    });

    it("the last address removed while the certificate read fails: no certificate read, the routes unpublished", async () => {
      const { stackId } = await running();
      await db().delete(appStackDomains).where(eq(appStackDomains.stackId, stackId));
      const certificates = vi.spyOn(fake, "getCertificateStatus").mockRejectedValue(new Error("certificate read failed"));
      const op = await refresh(stackId);

      expect(await run(op)).toBeUndefined();

      expect(certificates).not.toHaveBeenCalled();
      expect(trace()).toEqual(["getAppStackStatus", "unpublishAppStackRoutes"]);
      expect(fake.stack(stackId).routes).toEqual([]);
      expect(await stackOf(stackId)).toMatchObject({ status: "running", appliedRoutesHash: null });
    });
  });

  describe("a helper that never gets ready does not leave the website unstarted (#300)", () => {
    // The plan order is queue, consumer, web: `consumer` waits for `queue`, `web` waits for nothing.
    const QUEUE = component("queue", {
      image: MEMCACHED,
      expose: [11211],
      healthcheck: { kind: "tcp", port: 11211, intervalSeconds: 10, timeoutSeconds: 3 },
    });
    const CONSUMER = component("consumer", { dependsOn: ["queue"] });
    const SITE = [QUEUE, CONSUMER, component("web")];
    const started = () => trace().filter((c) => /^(start|restart)AppStackComponent:/.test(c));
    // The reads of the waiting loop and of the health step that follows it, so the last one finds the queue healthy.
    const readsOfTheBudget = APP_STACK_HEALTH_BUDGET_MS / APP_STACK_HEALTH_POLL_MS + 1;

    it("an install starts the website, leaves the consumer stopped and ends degraded, within one budget", async () => {
      const { stackId, write } = await create(SITE);
      await addDomain(stackId);
      fake.holdUnhealthy("queue");

      expect(await run(write)).toBeUndefined();

      expect(started()).toEqual(["startAppStackComponent:queue", "startAppStackComponent:web"]);
      expect(trace().filter((c) => c === "publishAppStackRoutes")).toHaveLength(1);
      expect(clock.elapsed()).toBeGreaterThanOrEqual(APP_STACK_HEALTH_BUDGET_MS);
      expect(clock.elapsed()).toBeLessThan(APP_STACK_HEALTH_BUDGET_MS + 10_000);
      expect((await stackOf(stackId)).status).toBe("degraded");
      expect(await deploymentOf(write)).toMatchObject({ status: "succeeded", problem: "STACK_HEALTH_TIMEOUT" });
      expect((await opOf(write.operation!.id)).status).toBe("succeeded");
      expect((await stepsOf(write))["start"]).toEqual(["succeeded", APP_STACK_START_INCOMPLETE_TEXT]);
      expect(await healthOf(stackId)).toEqual({ queue: "unhealthy", consumer: "stopped", web: "healthy" });
    });

    it("a start after a stop does the same", async () => {
      const { stackId } = await running(SITE);
      expect(await run(await enqueue(stackId, "stack.stop"))).toBeUndefined();
      fake.calls.length = 0;
      fake.holdUnhealthy("queue");
      const start = await enqueue(stackId, "stack.start");

      expect(await run(start)).toBeUndefined();

      expect(started()).toEqual(["startAppStackComponent:queue", "startAppStackComponent:web"]);
      expect((await stackOf(stackId)).status).toBe("degraded");
      expect(await deploymentOf(start)).toMatchObject({ status: "succeeded", problem: "STACK_HEALTH_TIMEOUT" });
      expect(await healthOf(stackId)).toEqual({ queue: "unhealthy", consumer: "stopped", web: "healthy" });
    });

    it("a restart restarts the website, not the consumer", async () => {
      const { stackId } = await running(SITE);
      fake.holdUnhealthy("queue");
      const restart = await enqueue(stackId, "stack.restart");

      expect(await run(restart)).toBeUndefined();

      expect(started()).toEqual(["restartAppStackComponent:queue", "restartAppStackComponent:web"]);
      expect((await stackOf(stackId)).status).toBe("degraded");
      expect(await deploymentOf(restart)).toMatchObject({ status: "succeeded", problem: "STACK_HEALTH_TIMEOUT" });
    });

    it("a restart that skipped the consumer is not clean even when everything reads healthy at the end", async () => {
      const { stackId } = await running(SITE);
      // The queue gets ready one read after the budget: the consumer, still on its old process, reads healthy too.
      fake.holdUnhealthy("queue", readsOfTheBudget);
      const restart = await enqueue(stackId, "stack.restart");

      expect(await run(restart)).toBeUndefined();

      expect(started()).toEqual(["restartAppStackComponent:queue", "restartAppStackComponent:web"]);
      expect(await healthOf(stackId)).toEqual({ queue: "healthy", consumer: "healthy", web: "healthy" });
      expect((await stackOf(stackId)).status).toBe("degraded");
      expect(await deploymentOf(restart)).toMatchObject({ status: "succeeded", problem: "STACK_HEALTH_TIMEOUT" });
      expect((await stepsOf(restart))["start"]).toEqual(["succeeded", APP_STACK_START_INCOMPLETE_TEXT]);
    });

    it("a helper that gets ready in time still starts its consumer, once it is ready", async () => {
      const { stackId, write } = await create(SITE);
      await addDomain(stackId);
      fake.holdUnhealthy("queue", 2);

      expect(await run(write)).toBeUndefined();

      // The website does not wait for the queue; the consumer starts on the first reading that finds the queue ready.
      expect(started()).toEqual(["startAppStackComponent:queue", "startAppStackComponent:web", "startAppStackComponent:consumer"]);
      expect((await stackOf(stackId)).status).toBe("running");
      expect(await deploymentOf(write)).toMatchObject({ status: "succeeded", problem: null });
      expect(await healthOf(stackId)).toEqual({ queue: "healthy", consumer: "healthy", web: "healthy" });
    });

    it("a chain behind the helper stays stopped with the consumer", async () => {
      const tail = component("worker", { dependsOn: ["consumer"] });
      const { stackId, write } = await create([QUEUE, CONSUMER, tail, component("web")]);
      await addDomain(stackId);
      fake.holdUnhealthy("queue");

      expect(await run(write)).toBeUndefined();

      expect(started()).toEqual(["startAppStackComponent:queue", "startAppStackComponent:web"]);
      expect(await healthOf(stackId)).toEqual({ queue: "unhealthy", consumer: "stopped", worker: "stopped", web: "healthy" });
      expect((await stackOf(stackId)).status).toBe("degraded");
    });

    it("a restart of a chain restarts each component after its dependency, though the old one reads healthy", async () => {
      const tail = component("worker", { dependsOn: ["consumer"] });
      const { stackId } = await running([QUEUE, CONSUMER, tail, component("web")]);
      fake.calls.length = 0;
      fake.holdUnhealthy("queue", 2);
      const restart = await enqueue(stackId, "stack.restart");

      expect(await run(restart)).toBeUndefined();

      // The worker's dependency, the consumer, reads healthy from its old process while it waits for the queue.
      expect(started()).toEqual([
        "restartAppStackComponent:queue",
        "restartAppStackComponent:web",
        "restartAppStackComponent:consumer",
        "restartAppStackComponent:worker",
      ]);
      expect((await stackOf(stackId)).status).toBe("running");
      expect(await deploymentOf(restart)).toMatchObject({ status: "succeeded", problem: null });
    });

    it("a website behind the helper stays stopped and the install ends failed, as in A15", async () => {
      const { stackId, write } = await create([QUEUE, component("web", { dependsOn: ["queue"] })]);
      await addDomain(stackId);
      fake.holdUnhealthy("queue");

      expectFailure(await run(write), "STACK_HEALTH_TIMEOUT");

      expect(started()).toEqual(["startAppStackComponent:queue"]);
      expect((await stackOf(stackId)).status).toBe("failed");
    });
  });

  it("(14) the secret reaches only the start call, at the version the plan pins", async () => {
    const sentinel = `SENTINEL-${randomBytes(8).toString("hex")}`;
    const web = component("web", { secretFiles: [{ envName: "APP_SECRET_FILE", parameterKey: "app_secret", version: 1 }] });
    const { stackId, write } = await create([CACHE, web]);
    const secret = (value: string) =>
      setAppStackSecretTransactional(db(), { organizationId: ORG, stackId, parameterKey: "app_secret", value, masterKey: config.secretsMasterKey });
    await secret(`${sentinel}-v1`);
    await secret(`${sentinel}-v2`);

    const err = await run(write);

    expect(err).toBeUndefined();
    const carriers = fake.calls.filter((c) => JSON.stringify(c.request).includes(sentinel));
    expect(carriers.map((c) => `${c.method}:${c.componentKey ?? ""}`)).toEqual(["startAppStackComponent:web"]);
    expect((carriers[0]!.request as Json)["secretFileContents"]).toEqual([{ parameterKey: "app_secret", version: 1, content: `${sentinel}-v1` }]);
    const cacheStart = fake.calls.find((c) => c.componentKey === "cache")!;
    expect((cacheStart.request as Json)["secretFileContents"]).toEqual([]);

    const rowsOf = (result: unknown): Json[] => (Array.isArray(result) ? result : ((result as { rows?: Json[] }).rows ?? [])) as Json[];
    const tables = rowsOf(
      await db().execute(sql`select table_name from information_schema.tables where table_schema = 'public' and table_type = 'BASE TABLE'`),
    ).map((r) => String(r["table_name"]));
    for (const table of tables) {
      const dump = JSON.stringify(rowsOf(await db().execute(sql.raw(`select row_to_json(t)::text as j from "${table}" t`))));
      expect(dump.includes(sentinel), table).toBe(false);
    }
    expect((await db().select().from(appStackSecrets).where(eq(appStackSecrets.stackId, stackId))).length).toBe(2);
  });
});
