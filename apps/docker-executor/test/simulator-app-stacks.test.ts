import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  AppStackStatusIpcResultSchema,
  AppStackWritableSizesIpcResultSchema,
  type ApprovedStackPlan,
  type ApprovedStackPlanV1,
  type AppStackRouteWire,
} from "@hosting-panel/contracts";
import { isStackExecutor } from "@hosting-panel/executor-contracts";
import { computeAppStackComponentHash } from "@hosting-panel/hosting-domain";
import { afterEach, describe, expect, it } from "vitest";
import {
  APP_STACK_CONTAINER_BODY_VERSION,
  APP_STACK_LABELS,
  AppStackExecutorError,
  assertExecutableAppStackPlan,
  buildAppStackContainerCreatePayload,
} from "../src/app-stacks/index.js";
import { ExecutorIpcClientError, InMemoryDockerSimulatorAdapter, type InMemoryDockerSimulatorAdapterOptions } from "../src/index.js";
import { TEST_ALLOWLIST, appStackTestPlan, appStackTestPlanV2, rehash } from "./support/app-stack-plans.js";

const plan = appStackTestPlan();
const [web, worker] = plan.components as [ApprovedStackPlanV1["components"][number], ApprovedStackPlanV1["components"][number]];
const ID = plan.stackId;
const ref = { stackId: ID, organizationId: plan.organizationId };
const SECRET = { parameterKey: "shared_key", version: 1, content: "s3cr3t-content" };
const ROUTES: AppStackRouteWire[] = [
  { componentKey: "web", internalPort: 8080, hosts: [{ hostname: "shop.example.org", tls: true, httpsRedirect: true, redirectTo: null }] },
];
const withComponents = (...components: unknown[]) => rehash({ ...plan, components } as ApprovedStackPlan);

const dirs: string[] = [];
const tempDir = () => {
  const dir = mkdtempSync(path.join(tmpdir(), "hp-sim-stack-"));
  dirs.push(dir);
  return dir;
};
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const simulator = (options: InMemoryDockerSimulatorAdapterOptions = {}) =>
  new InMemoryDockerSimulatorAdapter({ appImageAllowlist: TEST_ALLOWLIST, ...options });

async function deploy(sim: InMemoryDockerSimulatorAdapter): Promise<void> {
  await sim.pullAppStackImage({ plan, image: web.image });
  await sim.prepareAppStack({ plan });
  await sim.createAppStackComponents({ plan });
  await sim.startAppStackComponent({ plan, componentKey: "web", secretFileContents: [] });
  await sim.startAppStackComponent({ plan, componentKey: "worker", secretFileContents: [SECRET] });
}

async function failure(promise: Promise<unknown>): Promise<{ reason?: string; code?: string; message?: string; ambiguousOutcome?: boolean }> {
  try {
    await promise;
  } catch (err) {
    return err as { reason?: string; code?: string; message?: string };
  }
  throw new Error("expected a refusal");
}

const kinds = (sim: InMemoryDockerSimulatorAdapter) => sim.appStacks.appStackMutations.map((m) => m.kind);

/** Makes a container look built by a release before the body version label (#96). */
function withoutBodyVersion(sim: InMemoryDockerSimulatorAdapter, key: string): void {
  withBodyVersion(sim, key, undefined);
}

/** Gives a container the version label a release wrote (#172); the labels of a container are frozen, so they are replaced. */
function withBodyVersion(sim: InMemoryDockerSimulatorAdapter, key: string, version: string | undefined): void {
  const stacks = (sim.appStacks as unknown as { stacks: Map<string, { containers: Map<string, { labels: Record<string, string> }> }> }).stacks;
  const container = stacks.get(ID)?.containers.get(key);
  if (container === undefined) throw new Error(`no container ${key}`);
  const others = Object.entries(container.labels).filter(([label]) => label !== APP_STACK_LABELS.bodyVersion);
  container.labels = Object.fromEntries(version === undefined ? others : [...others, [APP_STACK_LABELS.bodyVersion, version]]);
}

describe("SimulatedAppStacks deploy flow", () => {
  it("pulls, prepares, creates, starts and reports a healthy stack", async () => {
    const sim = simulator();
    expect(isStackExecutor(sim)).toBe(true);

    expect(await sim.pullAppStackImage({ plan, image: web.image })).toEqual({ image: web.image, pulled: true });
    expect(await sim.prepareAppStack({ plan })).toEqual({
      networks: [
        { role: "app_internal", created: true },
        { role: "app_edge", created: true },
      ],
      volumes: [{ volumeKey: "data", created: true }],
    });
    expect(await sim.createAppStackComponents({ plan })).toEqual({
      components: [
        { componentKey: "web", outcome: "created" },
        { componentKey: "worker", outcome: "created" },
      ],
      removedComponents: [],
    });
    expect(await sim.startAppStackComponent({ plan, componentKey: "web", secretFileContents: [] })).toEqual({
      componentKey: "web",
      outcome: "started",
    });
    expect(await sim.startAppStackComponent({ plan, componentKey: "worker", secretFileContents: [SECRET] })).toEqual({
      componentKey: "worker",
      outcome: "started",
    });

    const status = AppStackStatusIpcResultSchema.parse(await sim.getAppStackStatus(ref));
    expect(status).toMatchObject({
      stackId: ID,
      networks: { internal: true, edge: true },
      volumes: ["data"],
      routes: { published: false, hostnames: [] },
    });
    expect(status.components).toEqual([
      {
        componentKey: "web",
        state: "running",
        health: "healthy",
        probe: "passed",
        componentHash: computeAppStackComponentHash(plan, "web"),
        revisionId: plan.revisionId,
        startedAt: expect.any(String),
        restartCount: 0,
        exitCode: null,
        oomKilled: false,
        bodyCurrent: true,
      },
      expect.objectContaining({ componentKey: "worker", state: "running", health: "healthy", probe: "none", bodyCurrent: true }),
    ]);

    expect(kinds(sim)).toEqual(["pull", "network", "network", "volume", "container_create", "container_create", "container_start", "container_start"]);
    expect(sim.appStacks.appStackCalls.map((c) => c.method)).toEqual([
      "pullAppStackImage", "prepareAppStack", "createAppStackComponents", "startAppStackComponent", "startAppStackComponent", "getAppStackStatus",
    ]);
    const snapshot = sim.appStacks.getAppStackSnapshot(ID);
    expect(snapshot?.containers.web).toEqual({
      name: `hp_app_${ID}_web`,
      labels: buildAppStackContainerCreatePayload(plan, "web", { secretsRootDir: "/run/hosting-panel/secrets" }).Labels,
      payload: buildAppStackContainerCreatePayload(plan, "web", { secretsRootDir: "/run/hosting-panel/secrets" }),
      state: "running",
    });
    expect(Object.keys(snapshot?.networks ?? {})).toEqual(["app_internal", "app_edge"]);
    expect(Object.keys(snapshot?.volumes ?? {})).toEqual(["data"]);
  });

  it("starts a component only from its plan, after its dependencies and with its secrets", async () => {
    const sim = simulator();
    await sim.pullAppStackImage({ plan, image: web.image });
    await sim.prepareAppStack({ plan });
    expect(await failure(sim.startAppStackComponent({ plan, componentKey: "web", secretFileContents: [] }))).toMatchObject({
      reason: "STACK_COMPONENT_NOT_READY",
      message: "Component web is not created",
    });
    await sim.createAppStackComponents({ plan });
    expect(await failure(sim.startAppStackComponent({ plan, componentKey: "worker", secretFileContents: [SECRET] }))).toMatchObject({
      reason: "STACK_COMPONENT_NOT_READY",
      message: "Component web is not running",
    });
    await sim.startAppStackComponent({ plan, componentKey: "web", secretFileContents: [] });
    expect(await failure(sim.startAppStackComponent({ plan, componentKey: "worker", secretFileContents: [] }))).toMatchObject({
      reason: "STACK_SECRET_MISSING",
    });
    const other = withComponents(web, { ...worker, environment: [{ name: "WEB_HOST", value: "web2" }] });
    expect(await failure(sim.startAppStackComponent({ plan: other, componentKey: "worker", secretFileContents: [SECRET] }))).toMatchObject({
      reason: "STACK_COMPONENT_NOT_READY",
      message: "Component worker was created from another plan",
    });
    expect(await failure(sim.startAppStackComponent({ plan, componentKey: "ghost", secretFileContents: [] }))).toMatchObject({
      reason: "STACK_PLAN_INVALID",
    });
  });
});

describe("SimulatedAppStacks refusals", () => {
  it.each([
    ["cpu 16 001", () => withComponents({ ...web, resources: { ...web.resources, cpuMilli: 16_001 } }, worker)],
    ["9 components", () => rehash({ ...plan, volumes: [], ingress: [], components: Array.from({ length: 9 }, (_, i) => ({ ...web, key: `c${i}` })) })],
    ["a /tmp mount", () => withComponents(web, { ...worker, volumes: [{ volumeKey: "data", containerPath: "/tmp", readOnly: false }] })],
    ["sh as argv[0]", () => withComponents(web, { ...worker, argv: ["sh", "-c", "worker"] })],
    ["an image without digest", () => withComponents({ ...web, image: "registry.test/acme/web:latest" }, worker)],
    ["an image not allowlisted", () => withComponents(web, { ...worker, image: `registry.test/other/web@sha256:${"d".repeat(64)}` })],
    ["another user", () => withComponents(web, { ...worker, runAsUser: "0" })],
    ["a tampered plan", () => ({ ...plan, components: [{ ...web, environment: [{ name: "APP_MODE", value: "debug" }] }, worker] })],
  ])("refuses %s exactly like the engine plan check, with no change", async (_name, build) => {
    const bad = build() as ApprovedStackPlan;
    let expected: AppStackExecutorError | undefined;
    try {
      assertExecutableAppStackPlan(bad, { allowlist: TEST_ALLOWLIST });
    } catch (err) {
      expected = err as AppStackExecutorError;
    }
    expect(expected).toBeInstanceOf(AppStackExecutorError);
    const sim = simulator();
    for (const call of [
      () => sim.pullAppStackImage({ plan: bad, image: web.image }),
      () => sim.prepareAppStack({ plan: bad }),
      () => sim.createAppStackComponents({ plan: bad }),
      () => sim.startAppStackComponent({ plan: bad, componentKey: "web", secretFileContents: [] }),
      () => sim.restartAppStackComponent({ plan: bad, componentKey: "web", secretFileContents: [] }),
      () => sim.publishAppStackRoutes({ plan: bad, routes: ROUTES }),
      () => sim.removeAppStackComponents({ plan: bad, componentKeys: ["web"] }),
    ]) {
      expect(await failure(call())).toMatchObject({ reason: expected?.reason, code: expected?.code, message: expected?.message });
    }
    expect(sim.appStacks.appStackMutations).toEqual([]);
    expect(sim.appStacks.getAppStackSnapshot(ID)).toBeNull();
  });

  it("refuses an image outside the plan, a route outside the ingress and a manual certificate", async () => {
    const sim = simulator();
    await deploy(sim);
    expect(await failure(sim.pullAppStackImage({ plan, image: `registry.test/acme/web@sha256:${"e".repeat(64)}` }))).toMatchObject({
      reason: "STACK_PLAN_INVALID",
      message: "The image is not part of the plan",
    });
    expect(await failure(sim.publishAppStackRoutes({ plan, routes: [{ ...ROUTES[0]!, componentKey: "worker" }] }))).toMatchObject({
      reason: "STACK_PLAN_INVALID",
    });
    const manual = [{ ...ROUTES[0]!, hosts: [{ ...ROUTES[0]!.hosts[0]!, source: "manual" as const }] }];
    expect(await failure(sim.publishAppStackRoutes({ plan, routes: manual }))).toMatchObject({ reason: "STACK_UNSUPPORTED_FEATURE" });
  });

  it("refuses the same stack id of another organisation", async () => {
    const sim = simulator();
    await deploy(sim);
    const foreign = rehash({ ...plan, organizationId: "org_other" });
    const before = sim.appStacks.appStackMutations.length;
    expect(await failure(sim.prepareAppStack({ plan: foreign }))).toMatchObject({ reason: "STACK_NAMESPACE_CONFLICT", code: "HOST_POLICY_DENIED" });
    expect(await failure(sim.getAppStackStatus({ stackId: ID, organizationId: "org_other" }))).toMatchObject({ reason: "STACK_NAMESPACE_CONFLICT" });
    expect(await failure(sim.removeAppStack({ stackId: ID, organizationId: "org_other", removeVolumes: true }))).toMatchObject({
      reason: "STACK_NAMESPACE_CONFLICT",
    });
    expect(sim.appStacks.appStackMutations).toHaveLength(before);
  });

  it("refuses a concurrent change of the same stack as STACK_BUSY", async () => {
    const sim = simulator();
    await deploy(sim);
    const first = sim.stopAppStack(ref);
    expect(await failure(sim.prepareAppStack({ plan }))).toMatchObject({ reason: "STACK_BUSY", code: "RESOURCE_LOCKED" });
    await first;
    expect((await sim.prepareAppStack({ plan })).volumes).toEqual([{ volumeKey: "data", created: false }]);
  });

  it("a status read says the stack is being changed while a change runs, and not before or after (issue #97)", async () => {
    const sim = simulator();
    await deploy(sim);
    expect((await sim.getAppStackStatus(ref)).changing).toBe(false);
    const change = sim.stopAppStack(ref);
    const during = AppStackStatusIpcResultSchema.parse(await sim.getAppStackStatus(ref));
    expect(during.changing).toBe(true);
    await change;
    expect((await sim.getAppStackStatus(ref)).changing).toBe(false);
  });

  it("a status read says which container was built by an earlier release of the builder, and a deploy makes it current (#172)", async () => {
    const sim = simulator();
    await deploy(sim);
    const read = async () => {
      const status = AppStackStatusIpcResultSchema.parse(await sim.getAppStackStatus(ref));
      expect(JSON.stringify(status)).not.toContain(APP_STACK_LABELS.bodyVersion);
      return status.components.map((c) => [c.componentKey, c.bodyCurrent]);
    };
    expect(await read()).toEqual([["web", true], ["worker", true]]);

    withoutBodyVersion(sim, "web");
    expect(await read()).toEqual([["web", false], ["worker", true]]);

    // A lower number is older, a higher one is not.
    withBodyVersion(sim, "web", String(APP_STACK_CONTAINER_BODY_VERSION - 1));
    withBodyVersion(sim, "worker", String(APP_STACK_CONTAINER_BODY_VERSION + 1));
    expect(await read()).toEqual([["web", false], ["worker", true]]);

    // A start or a restart keeps it older; the next create replaces the container and the reading follows.
    await sim.restartAppStackComponent({ plan, componentKey: "web", secretFileContents: [] });
    expect(await read()).toEqual([["web", false], ["worker", true]]);
    await sim.createAppStackComponents({ plan });
    await sim.startAppStackComponent({ plan, componentKey: "web", secretFileContents: [] });
    expect(await read()).toEqual([["web", true], ["worker", true]]);
  });

  it("refuses every method while the engine is unreachable", async () => {
    const sim = simulator();
    sim.setEngineReachable(false);
    const calls = [
      () => sim.pullAppStackImage({ plan, image: web.image }),
      () => sim.prepareAppStack({ plan }),
      () => sim.createAppStackComponents({ plan }),
      () => sim.startAppStackComponent({ plan, componentKey: "web", secretFileContents: [] }),
      () => sim.restartAppStackComponent({ plan, componentKey: "web", secretFileContents: [] }),
      () => sim.stopAppStack(ref),
      () => sim.publishAppStackRoutes({ plan, routes: ROUTES }),
      () => sim.unpublishAppStackRoutes(ref),
      () => sim.removeAppStack({ ...ref, removeVolumes: true }),
      () => sim.removeAppStackComponents({ plan, componentKeys: ["web"] }),
      () => sim.getAppStackStatus(ref),
      () => sim.getAppStackWritableSizes(ref),
      () => sim.getAppStackComponentLogs({ ...ref, componentKey: "web", tail: 10 }),
    ];
    expect(calls).toHaveLength(13);
    for (const call of calls) expect(await failure(call())).toMatchObject({ code: "DOCKER_ENGINE_UNAVAILABLE" });
    expect(sim.appStacks.appStackMutations).toEqual([]);
  });
});

describe("SimulatedAppStacks create refusals (#111)", () => {
  const marked = async (promise: Promise<unknown>) => ((await failure(promise)) as { beforeChange?: unknown }).beforeChange === true;

  it("a refusal raised before the first removal or create carries the mark, like the engine's", async () => {
    const sim = simulator();
    expect(await marked(sim.createAppStackComponents({ plan }))).toBe(true); // no network yet
    await sim.prepareAppStack({ plan });
    expect(await marked(sim.createAppStackComponents({ plan }))).toBe(true); // no image yet
    await sim.pullAppStackImage({ plan, image: web.image });
    expect(await marked(sim.createAppStackComponents({ plan: { ...plan, planHash: "0".repeat(64) } }))).toBe(true);
    expect(await marked(sim.createAppStackComponents({ plan, secretContents: [{ ...SECRET, parameterKey: "not_in_plan" }] }))).toBe(true);
    expect(sim.appStacks.appStackMutations.map((m) => m.kind)).not.toContain("container_create");

    await sim.createAppStackComponents({ plan });
    const stopping = sim.stopAppStack(ref);
    expect(await marked(sim.createAppStackComponents({ plan }))).toBe(true); // another change is running
    await stopping;
  });

  it("an engine that is down, a lost answer and a call that went through do not carry it", async () => {
    const sim = simulator();
    await sim.pullAppStackImage({ plan, image: web.image });
    await sim.prepareAppStack({ plan });
    sim.appStacks.failNextAppStackStep("create", "engine_unavailable");
    expect(await marked(sim.createAppStackComponents({ plan }))).toBe(false);
    sim.appStacks.failNextAppStackStep("create", "ambiguous_before");
    expect(await marked(sim.createAppStackComponents({ plan }))).toBe(false);
    sim.appStacks.failNextAppStackStep("create", "ambiguous_after");
    expect(await marked(sim.createAppStackComponents({ plan }))).toBe(false);
    sim.setEngineReachable(false);
    expect(await marked(sim.createAppStackComponents({ plan }))).toBe(false);
  });
});

describe("SimulatedAppStacks test hooks", () => {
  it("pull_failed refuses one pull and records no image", async () => {
    const sim = simulator();
    sim.appStacks.failNextAppStackStep("pull", "pull_failed");
    expect(await failure(sim.pullAppStackImage({ plan, image: web.image }))).toMatchObject({
      reason: "STACK_IMAGE_PULL_FAILED",
      code: "DOCKER_ENGINE_UNAVAILABLE",
    });
    expect(sim.appStacks.appStackMutations).toEqual([]);
    expect(await sim.pullAppStackImage({ plan, image: web.image })).toEqual({ image: web.image, pulled: true });
  });

  const POLICY_FAULTS = [
    ["namespace_conflict", "STACK_NAMESPACE_CONFLICT"],
    ["image_digest_mismatch", "STACK_IMAGE_DIGEST_MISMATCH"],
    ["plan_hash_mismatch", "STACK_PLAN_HASH_MISMATCH"],
  ] as const;

  it.each(POLICY_FAULTS)("%s refuses one create with its own reason, as a policy denial, before it changes anything (#325)", async (fault, reason) => {
    const sim = simulator();
    await sim.pullAppStackImage({ plan, image: web.image });
    await sim.prepareAppStack({ plan });
    const before = sim.appStacks.getAppStackSnapshot(ID);
    sim.appStacks.failNextAppStackStep("create", fault);
    const err = await failure(sim.createAppStackComponents({ plan }));
    expect(err).toBeInstanceOf(AppStackExecutorError);
    expect(err).toMatchObject({ reason, code: "HOST_POLICY_DENIED", beforeChange: true });
    expect(sim.appStacks.getAppStackSnapshot(ID)).toEqual(before);
    expect(sim.appStacks.getAppStackSnapshot(ID)?.containers).toEqual({});
    expect((await sim.createAppStackComponents({ plan })).components.map((c) => c.outcome)).toEqual(["created", "created"]);
  });

  it.each(POLICY_FAULTS)("%s refuses one remove with its own reason and leaves the application as it was (#325)", async (fault, reason) => {
    const sim = simulator();
    await deploy(sim);
    const before = sim.appStacks.getAppStackSnapshot(ID);
    sim.appStacks.failNextAppStackStep("remove", fault);
    expect(await failure(sim.removeAppStack({ ...ref, removeVolumes: true }))).toMatchObject({ reason, code: "HOST_POLICY_DENIED" });
    expect(sim.appStacks.getAppStackSnapshot(ID)).toEqual(before);
    expect(Object.keys(sim.appStacks.getAppStackSnapshot(ID)?.containers ?? {})).toEqual(["web", "worker"]);
    expect((await sim.removeAppStack({ ...ref, removeVolumes: true })).removedComponents.sort()).toEqual(["web", "worker"]);
  });

  it("network_in_use refuses one remove at the networks, as the engine does: the containers are gone and nothing else is, and it is not marked (#325)", async () => {
    const sim = simulator();
    await deploy(sim);
    const before = sim.appStacks.getAppStackSnapshot(ID)!;
    sim.appStacks.failNextAppStackStep("remove", "network_in_use");
    const err = await failure(sim.removeAppStack({ ...ref, removeVolumes: true }));
    expect(err).toBeInstanceOf(AppStackExecutorError);
    expect(err).toMatchObject({ reason: "STACK_NAMESPACE_CONFLICT", code: "HOST_POLICY_DENIED" });
    expect((err as { beforeChange?: unknown }).beforeChange === true).toBe(false);
    const after = sim.appStacks.getAppStackSnapshot(ID)!;
    expect(after.containers).toEqual({});
    expect(after.networks).toEqual(before.networks);
    expect(after.volumes).toEqual(before.volumes);
    expect(await sim.removeAppStack({ ...ref, removeVolumes: true })).toMatchObject({ removedComponents: [] });
    expect(sim.appStacks.getAppStackSnapshot(ID)).toBeNull();
  });

  it("engine_unavailable refuses one step before doing anything", async () => {
    const sim = simulator();
    sim.appStacks.failNextAppStackStep("prepare", "engine_unavailable");
    expect(await failure(sim.prepareAppStack({ plan }))).toMatchObject({ code: "DOCKER_ENGINE_UNAVAILABLE" });
    expect(sim.appStacks.getAppStackSnapshot(ID)).toBeNull();
    expect((await sim.prepareAppStack({ plan })).volumes).toEqual([{ volumeKey: "data", created: true }]);
  });

  it("ambiguous_before throws an ambiguous outcome and changes nothing", async () => {
    const sim = simulator();
    await sim.pullAppStackImage({ plan, image: web.image });
    await sim.prepareAppStack({ plan });
    const before = sim.appStacks.getAppStackSnapshot(ID);
    sim.appStacks.failNextAppStackStep("create", "ambiguous_before");
    const err = await failure(sim.createAppStackComponents({ plan }));
    expect(err).toBeInstanceOf(ExecutorIpcClientError);
    expect(err).toMatchObject({ code: "OPERATION_AMBIGUOUS", ambiguousOutcome: true });
    expect(sim.appStacks.getAppStackSnapshot(ID)).toEqual(before);
    expect(sim.appStacks.getAppStackSnapshot(ID)?.containers).toEqual({});
  });

  it("ambiguous_after applies the step, then throws an ambiguous outcome", async () => {
    const sim = simulator();
    await sim.pullAppStackImage({ plan, image: web.image });
    await sim.prepareAppStack({ plan });
    await sim.createAppStackComponents({ plan });
    sim.appStacks.failNextAppStackStep("start", "ambiguous_after");
    const err = await failure(sim.startAppStackComponent({ plan, componentKey: "web", secretFileContents: [] }));
    expect(err).toBeInstanceOf(ExecutorIpcClientError);
    expect(err).toMatchObject({ code: "OPERATION_AMBIGUOUS", ambiguousOutcome: true });
    expect(sim.appStacks.getAppStackSnapshot(ID)?.containers.web?.state).toBe("running");
    expect(await sim.startAppStackComponent({ plan, componentKey: "web", secretFileContents: [] })).toEqual({
      componentKey: "web",
      outcome: "already_running",
    });
  });

  it("a failed probe is unhealthy and a crashed component is stopped", async () => {
    const sim = simulator();
    await deploy(sim);
    sim.appStacks.setAppStackComponentProbe(ID, "web", "failed");
    sim.appStacks.crashAppStackComponent(ID, "worker");
    const { components } = await sim.getAppStackStatus(ref);
    expect(components[0]).toMatchObject({ componentKey: "web", state: "running", health: "unhealthy", probe: "failed" });
    expect(components[1]).toMatchObject({ componentKey: "worker", state: "exited", health: "stopped", probe: "not_run", exitCode: 1 });
    sim.appStacks.setAppStackComponentProbe(ID, "web", "passed");
    expect(await sim.restartAppStackComponent({ plan, componentKey: "worker", secretFileContents: [SECRET] })).toEqual({
      componentKey: "worker",
      outcome: "restarted",
    });
    expect((await sim.getAppStackStatus(ref)).components.map((c) => c.health)).toEqual(["healthy", "healthy"]);
  });

  it("reports the size of the writable layer of each component, null when none was set, and changes nothing (issue #47)", async () => {
    const sim = simulator();
    await deploy(sim);
    const mutations = sim.appStacks.appStackMutations.length;
    expect(await sim.getAppStackWritableSizes(ref)).toEqual({
      components: [{ componentKey: "web", writableBytes: null }, { componentKey: "worker", writableBytes: null }],
    });
    sim.appStacks.setAppStackComponentWritableBytes(ID, "web", 3_000_000_000);
    sim.appStacks.setAppStackComponentWritableBytes(ID, "worker", 0);
    const sizes = await sim.getAppStackWritableSizes(ref);
    expect(AppStackWritableSizesIpcResultSchema.parse(sizes)).toEqual({
      components: [{ componentKey: "web", writableBytes: 3_000_000_000 }, { componentKey: "worker", writableBytes: 0 }],
    });
    sim.appStacks.setAppStackComponentWritableBytes(ID, "web", null);
    expect((await sim.getAppStackWritableSizes(ref)).components[0]).toEqual({ componentKey: "web", writableBytes: null });
    expect(sim.appStacks.appStackMutations).toHaveLength(mutations);
    expect(sim.appStacks.appStackCalls.at(-1)).toEqual({ method: "getAppStackWritableSizes", stackId: ID });
  });

  it("a replaced container starts with an empty layer, an unknown application has no component, another organisation's is not read", async () => {
    const sim = simulator();
    expect(await sim.getAppStackWritableSizes(ref)).toEqual({ components: [] });
    await deploy(sim);
    sim.appStacks.setAppStackComponentWritableBytes(ID, "web", 5);
    sim.appStacks.setAppStackComponentWritableBytes(ID, "worker", 7);
    await sim.restartAppStackComponent({ plan, componentKey: "web", secretFileContents: [] });
    expect((await sim.getAppStackWritableSizes(ref)).components.map((c) => c.writableBytes)).toEqual([5, 7]);
    await sim.createAppStackComponents({ plan: withComponents({ ...web, environment: [{ name: "A", value: "b" }] }, worker) });
    expect((await sim.getAppStackWritableSizes(ref)).components.map((c) => c.writableBytes)).toEqual([null, 7]);
    expect(await sim.getAppStackWritableSizes({ stackId: ID, organizationId: "org_other" })).toEqual({ components: [] });
  });

  it("the sizes step fails like any other read, once", async () => {
    const sim = simulator();
    await deploy(sim);
    sim.appStacks.failNextAppStackStep("sizes", "engine_unavailable");
    expect(await failure(sim.getAppStackWritableSizes(ref))).toMatchObject({ code: "DOCKER_ENGINE_UNAVAILABLE" });
    expect((await sim.getAppStackWritableSizes(ref)).components).toHaveLength(2);
  });

  it("masks the component's secret values in its logs", async () => {
    const sim = simulator();
    await deploy(sim);
    sim.appStacks.setAppStackComponentLogs(ID, "worker", [
      { at: null, stream: "stdout", text: "one" },
      { at: null, stream: "stderr", text: "key=s3cr3t-content" },
    ]);
    expect(await sim.getAppStackComponentLogs({ ...ref, componentKey: "worker", tail: 1 })).toEqual([
      { at: null, stream: "stderr", text: "key=[REDACTED]" },
    ]);
    expect(await failure(sim.getAppStackComponentLogs({ ...ref, componentKey: "ghost", tail: 1 }))).toMatchObject({ code: "NOT_FOUND" });
  });
});

describe("SimulatedAppStacks idempotency and removal", () => {
  it("status never mutates and a re-apply adds no mutation", async () => {
    const sim = simulator();
    await deploy(sim);
    await sim.publishAppStackRoutes({ plan, routes: ROUTES });
    const before = [...sim.appStacks.appStackMutations];
    await sim.getAppStackStatus(ref);
    expect(sim.appStacks.appStackMutations).toEqual(before);

    expect(await sim.pullAppStackImage({ plan, image: web.image })).toEqual({ image: web.image, pulled: false });
    expect((await sim.prepareAppStack({ plan })).networks.map((n) => n.created)).toEqual([false, false]);
    expect((await sim.createAppStackComponents({ plan })).components.map((c) => c.outcome)).toEqual(["unchanged", "unchanged"]);
    expect((await sim.startAppStackComponent({ plan, componentKey: "web", secretFileContents: [] })).outcome).toBe("already_running");
    expect(await sim.publishAppStackRoutes({ plan, routes: ROUTES })).toEqual({ routeCount: 1, hostnames: ["shop.example.org"], changed: false });
    expect(sim.appStacks.appStackMutations).toEqual(before);

    expect(await sim.stopAppStack(ref)).toEqual({
      components: [
        { componentKey: "worker", outcome: "stopped" },
        { componentKey: "web", outcome: "stopped" },
      ],
    });
    const stopped = sim.appStacks.appStackMutations.length;
    expect((await sim.stopAppStack(ref)).components.map((c) => c.outcome)).toEqual(["already_stopped", "already_stopped"]);
    expect(sim.appStacks.appStackMutations).toHaveLength(stopped);
  });

  it("replaces only a changed component and removes a dropped one", async () => {
    const sim = simulator();
    await deploy(sim);
    const changed = withComponents(web, { ...worker, environment: [{ name: "WEB_HOST", value: "web2" }] });
    expect(await sim.createAppStackComponents({ plan: changed })).toEqual({
      components: [
        { componentKey: "web", outcome: "unchanged" },
        { componentKey: "worker", outcome: "replaced" },
      ],
      removedComponents: [],
    });
    const webOnly = rehash({ ...plan, components: [web], volumes: [] });
    expect(await sim.createAppStackComponents({ plan: webOnly })).toEqual({
      components: [{ componentKey: "web", outcome: "unchanged" }],
      removedComponents: ["worker"],
    });
    expect(Object.keys(sim.appStacks.getAppStackSnapshot(ID)?.volumes ?? {})).toEqual(["data"]);
  });

  it("a deploy replaces once a container with an equal hash and no body version label; start and restart leave it", async () => {
    const sim = simulator();
    await deploy(sim);
    withoutBodyVersion(sim, "web");
    const before = sim.appStacks.appStackMutations.length;
    expect((await sim.startAppStackComponent({ plan, componentKey: "web", secretFileContents: [] })).outcome).toBe("already_running");
    expect((await sim.restartAppStackComponent({ plan, componentKey: "web", secretFileContents: [] })).outcome).toBe("restarted");
    await sim.stopAppStack(ref);
    expect((await sim.startAppStackComponent({ plan, componentKey: "web", secretFileContents: [] })).outcome).toBe("started");
    expect((await sim.startAppStackComponent({ plan, componentKey: "worker", secretFileContents: [SECRET] })).outcome).toBe("started");
    const kept = sim.appStacks.appStackMutations.slice(before).map((m) => m.kind);
    expect(kept).not.toContain("container_remove");
    expect(kept).not.toContain("container_create");
    expect(sim.appStacks.getAppStackSnapshot(ID)?.containers.web?.labels[APP_STACK_LABELS.bodyVersion]).toBeUndefined();

    // The worker has the current body version and an equal hash: unchanged.
    expect(await sim.createAppStackComponents({ plan })).toEqual({
      components: [
        { componentKey: "web", outcome: "replaced" },
        { componentKey: "worker", outcome: "unchanged" },
      ],
      removedComponents: [],
    });
    const labels = sim.appStacks.getAppStackSnapshot(ID)?.containers.web?.labels;
    expect(labels?.[APP_STACK_LABELS.bodyVersion]).toBe(String(APP_STACK_CONTAINER_BODY_VERSION));
    expect(labels?.[APP_STACK_LABELS.componentHash]).toBe(computeAppStackComponentHash(plan, "web"));
    expect((await sim.createAppStackComponents({ plan })).components.map((c) => c.outcome)).toEqual(["unchanged", "unchanged"]);
  });

  it("removes components, then the stack, keeping volumes unless asked", async () => {
    const sim = simulator();
    await deploy(sim);
    await sim.publishAppStackRoutes({ plan, routes: ROUTES });
    expect(await sim.removeAppStackComponents({ plan, componentKeys: ["worker", "ghost"] })).toEqual({ removedComponents: ["worker"] });
    expect(await sim.removeAppStack({ ...ref, removeVolumes: false })).toEqual({
      removedComponents: ["web"],
      removedNetworks: ["app_edge", "app_internal"],
      removedVolumes: [],
      retainedVolumes: ["data"],
    });
    const snapshot = sim.appStacks.getAppStackSnapshot(ID);
    expect(snapshot).toMatchObject({ containers: {}, networks: {}, routes: [] });
    expect(Object.keys(snapshot?.volumes ?? {})).toEqual(["data"]);
    expect(kinds(sim)).not.toContain("volume_remove");
    expect((await sim.getAppStackStatus(ref)).volumes).toEqual(["data"]);

    expect(await sim.removeAppStack({ ...ref, removeVolumes: true })).toEqual({
      removedComponents: [],
      removedNetworks: [],
      removedVolumes: ["data"],
      retainedVolumes: [],
    });
    expect(sim.appStacks.getAppStackSnapshot(ID)).toBeNull();
    expect(await sim.removeAppStack({ ...ref, removeVolumes: true })).toEqual({
      removedComponents: [],
      removedNetworks: [],
      removedVolumes: [],
      retainedVolumes: [],
    });
  });
});

describe("SimulatedAppStacks stop and remove order (#100)", () => {
  /** An upgrade that kept web's old label: web carries the later one although worker uses it. */
  function shifted(sim: InMemoryDockerSimulatorAdapter): void {
    const stacks = (sim.appStacks as unknown as { stacks: Map<string, { containers: Map<string, { labels: Record<string, string> }> }> }).stacks;
    const containers = stacks.get(ID)?.containers;
    if (containers === undefined) throw new Error("no stack");
    for (const [key, index] of [["web", "5"], ["worker", "1"]] as const) {
      const container = containers.get(key);
      if (container === undefined) throw new Error(`no container ${key}`);
      container.labels = { ...container.labels, [APP_STACK_LABELS.startIndex]: index };
    }
  }

  it("stops by reverse position in the order, a key it does not list first, and by the labels without one", async () => {
    const stopped = async (order?: string[]) => {
      const sim = simulator();
      await deploy(sim);
      shifted(sim);
      const result = await sim.stopAppStack(order === undefined ? ref : { ...ref, order });
      return result.components.map((c) => c.componentKey);
    };
    expect(await stopped()).toEqual(["web", "worker"]);
    expect(await stopped(["web", "worker"])).toEqual(["worker", "web"]);
    expect(await stopped(["worker"])).toEqual(["web", "worker"]);
    expect(await stopped(["ghost"])).toEqual(["web", "worker"]);
  });

  it("removes in the same order", async () => {
    const removed = async (order?: string[]) => {
      const sim = simulator();
      await deploy(sim);
      shifted(sim);
      const result = await sim.removeAppStack(order === undefined ? { ...ref, removeVolumes: false } : { ...ref, removeVolumes: false, order });
      return result.removedComponents;
    };
    expect(await removed()).toEqual(["web", "worker"]);
    expect(await removed(["web", "worker"])).toEqual(["worker", "web"]);
  });
});

describe("SimulatedAppStacks on disk", () => {
  it("writes real secret files only when secretsRootDir is set", async () => {
    const root = tempDir();
    const sim = simulator({ secretsRootDir: root });
    await deploy(sim);
    const file = path.join(root, `app_${ID}__worker`, "shared_key");
    expect(readFileSync(file, "utf8")).toBe("s3cr3t-content");
    expect(existsSync(path.join(root, `app_${ID}__web`))).toBe(false);
    sim.appStacks.setAppStackComponentLogs(ID, "worker", [{ at: null, stream: "stdout", text: "s3cr3t-content" }]);
    expect((await sim.getAppStackComponentLogs({ ...ref, componentKey: "worker", tail: 5 }))[0]?.text).toBe("[REDACTED]");
    await sim.removeAppStack({ ...ref, removeVolumes: true });
    expect(existsSync(path.join(root, `app_${ID}__worker`))).toBe(false);

    const virtual = simulator();
    await deploy(virtual);
    expect(existsSync(path.join("/run/hosting-panel/secrets", `app_${ID}__worker`))).toBe(false);
  });

  it("refuses, like the engine, a log read short of the secret files the container was given (BUG-43)", async () => {
    const root = tempDir();
    const sim = simulator({ secretsRootDir: root });
    await deploy(sim);
    sim.appStacks.setAppStackComponentLogs(ID, "worker", [{ at: null, stream: "stdout", text: "key=s3cr3t-content" }]);
    sim.appStacks.setAppStackComponentLogs(ID, "web", [{ at: null, stream: "stdout", text: "GET / 200" }]);
    const dir = path.join(root, `app_${ID}__worker`);
    rmSync(dir, { recursive: true, force: true });
    const refused = async () => {
      const err = await failure(sim.getAppStackComponentLogs({ ...ref, componentKey: "worker", tail: 5 }));
      expect(err).toMatchObject({ code: "DOCKER_ENGINE_UNAVAILABLE", message: "The logs of component worker cannot be masked" });
      expect(JSON.stringify([String(err), err])).not.toContain("s3cr3t-content");
    };
    await refused();
    // What Docker does after a reboot: the missing bind source comes back as a directory.
    mkdirSync(path.join(dir, "shared_key"), { recursive: true });
    await refused();
    // web was given no secret file: served, with or without a folder.
    const web = () => sim.getAppStackComponentLogs({ ...ref, componentKey: "web", tail: 5 });
    expect(await web()).toEqual([{ at: null, stream: "stdout", text: "GET / 200" }]);
    mkdirSync(path.join(root, `app_${ID}__web`));
    expect(await web()).toEqual([{ at: null, stream: "stdout", text: "GET / 200" }]);
  });

  it("recognises a secret file by where the container sees it, like the engine: from another folder it is refused (BUG-43)", async () => {
    for (const sim of [simulator({ secretsRootDir: tempDir() }), simulator()]) {
      await deploy(sim);
      const own = sim.appStacks.getAppStackSnapshot(ID)?.containers.worker?.payload.HostConfig.Binds ?? [];
      expect(own).toEqual([expect.stringMatching(new RegExp(`/app_${ID}__worker/shared_key:/run/secrets/shared_key:ro$`))]);
      const source = own[0]!.split(":")[0]!;
      sim.appStacks.setAppStackComponentLogs(ID, "worker", [{ at: null, stream: "stdout", text: "key=s3cr3t-content" }]);
      sim.appStacks.setAppStackComponentLogs(ID, "web", [{ at: null, stream: "stdout", text: "GET / 200" }]);
      const read = (componentKey: string) => sim.getAppStackComponentLogs({ ...ref, componentKey, tail: 5 });
      // The same file name under an earlier secrets root, or in another component's folder: refused, though the
      // component's own folder holds the file.
      for (const elsewhere of [`/var/lib/earlier-root/app_${ID}__worker/shared_key`, source.replace(`__worker/`, `__web/`)]) {
        sim.appStacks.setAppStackComponentBinds(ID, "worker", [`${elsewhere}:/run/secrets/shared_key:ro`]);
        const err = await failure(read("worker"));
        expect(err).toMatchObject({ code: "DOCKER_ENGINE_UNAVAILABLE", message: "The logs of component worker cannot be masked" });
        expect(JSON.stringify([String(err), err])).not.toContain("s3cr3t-content");
      }
      // A bind to another target is not a secret file, wherever it comes from.
      sim.appStacks.setAppStackComponentBinds(ID, "web", ["/var/lib/elsewhere/token:/etc/token:ro", `${source}:/srv/key:ro`]);
      expect(await read("web")).toEqual([{ at: null, stream: "stdout", text: "GET / 200" }]);
      // From the component's own folder: served, masked.
      sim.appStacks.setAppStackComponentBinds(ID, "worker", own);
      expect((await read("worker"))[0]?.text).toBe("key=[REDACTED]");
    }
  });

  it("refuses in memory too when the container was given a file the simulator does not hold yet", async () => {
    const sim = simulator();
    await deploy(sim);
    // An upgrade gives web its first secret file: its new container has the bind before its start writes the file.
    const upgraded = rehash({
      ...plan,
      components: plan.components.map((c) =>
        c.key === "web" ? { ...c, secretFiles: [{ envName: "WEB_TOKEN_FILE", parameterKey: "web_token", version: 1 }] } : c,
      ),
    });
    await sim.createAppStackComponents({ plan: upgraded });
    const token = "w3b-token-value";
    sim.appStacks.setAppStackComponentLogs(ID, "web", [{ at: null, stream: "stdout", text: `token=${token}` }]);
    const read = () => sim.getAppStackComponentLogs({ ...ref, componentKey: "web", tail: 5 });
    await expect(read()).rejects.toMatchObject({ code: "DOCKER_ENGINE_UNAVAILABLE", message: "The logs of component web cannot be masked" });
    await sim.startAppStackComponent({ plan: upgraded, componentKey: "web", secretFileContents: [{ parameterKey: "web_token", version: 1, content: token }] });
    expect((await read())[0]?.text).toBe("token=[REDACTED]");
  });

  it("writes a real app_<stackId>.yml only when ingressRootDir is set", async () => {
    const ingressRootDir = tempDir();
    const sim = simulator({ ingressRootDir });
    await deploy(sim);
    expect(await sim.publishAppStackRoutes({ plan, routes: ROUTES })).toEqual({ routeCount: 1, hostnames: ["shop.example.org"], changed: true });
    const file = path.join(ingressRootDir, "dynamic", `app_${ID}.yml`);
    expect(readFileSync(file, "utf8")).toContain('# @hp-app-route {"componentKey":"web","internalPort":8080');
    expect((await sim.getAppStackStatus(ref)).routes).toEqual({ published: true, hostnames: ["shop.example.org"] });
    expect(await sim.unpublishAppStackRoutes(ref)).toEqual({ routeCount: 0, hostnames: [], changed: true });
    expect(existsSync(file)).toBe(false);
    expect(kinds(sim).slice(-2)).toEqual(["route_write", "route_remove"]);

    const virtual = simulator();
    await deploy(virtual);
    expect((await virtual.publishAppStackRoutes({ plan, routes: ROUTES })).changed).toBe(true);
    expect(virtual.appStacks.getAppStackSnapshot(ID)?.routes).toHaveLength(1);
  });
});

describe("SimulatedAppStacks recreating one component (#352)", () => {
  const marked = async (promise: Promise<unknown>) => ((await failure(promise)) as { beforeChange?: unknown }).beforeChange === true;

  it("replaces the one component even when it is current, and its writable layer is gone with it; the sibling is not touched", async () => {
    const sim = simulator();
    await deploy(sim);
    sim.appStacks.setAppStackComponentWritableBytes(ID, "web", 3_000_000_000);
    sim.appStacks.setAppStackComponentWritableBytes(ID, "worker", 7);
    const before = sim.appStacks.appStackMutations.length;

    expect(await sim.createAppStackComponents({ plan, recreate: "web" })).toEqual({
      components: [
        { componentKey: "web", outcome: "replaced" },
        { componentKey: "worker", outcome: "unchanged" },
      ],
      removedComponents: [],
    });
    expect(sim.appStacks.appStackMutations.slice(before).map((m) => m.kind)).toEqual(["container_remove", "container_create"]);
    expect(await sim.getAppStackWritableSizes(ref)).toEqual({
      components: [{ componentKey: "web", writableBytes: null }, { componentKey: "worker", writableBytes: 7 }],
    });
    const status = AppStackStatusIpcResultSchema.parse(await sim.getAppStackStatus(ref));
    expect(status.volumes).toEqual(["data"]);
    expect(status.components.map((c) => [c.componentKey, c.state])).toEqual([["web", "created"], ["worker", "running"]]);
  });

  it("refuses a key the plan does not name before any change, and never pulls a missing image", async () => {
    const sim = simulator();
    await deploy(sim);
    const before = sim.appStacks.appStackMutations.length;
    expect(await marked(sim.createAppStackComponents({ plan, recreate: "cache" }))).toBe(true);
    expect(await failure(sim.createAppStackComponents({ plan, recreate: "cache" }))).toMatchObject({ reason: "STACK_PLAN_INVALID" });
    expect(sim.appStacks.appStackMutations).toHaveLength(before);

    const bare = simulator();
    await bare.prepareAppStack({ plan });
    expect(await failure(bare.createAppStackComponents({ plan, recreate: "web" }))).toMatchObject({ reason: "STACK_IMAGE_MISSING" });
    expect(bare.appStacks.appStackMutations.map((m) => m.kind)).not.toContain("pull");
  });
});

// Issue #401: the answers the real engine gives that the simulator never did (engine.ts: the status read of a check whose
// first run has not finished and of a container that loops, and the repair a start makes). `web` has an http check and no
// secret file; `worker` has no check and one secret file. `checked` is a plan of the second format with one component of
// each kind of check: `cmd` by a command, `port` by a port, `bare` by none.
describe("SimulatedAppStacks: a check's first run, a looping component and the repair of a start (#401)", () => {
  const cacheOf = appStackTestPlanV2().components[2]!;
  const checked = appStackTestPlanV2({
    components: [
      { ...cacheOf, key: "bare" },
      { ...cacheOf, key: "cmd", healthcheck: { kind: "exec", intervalSeconds: 10, timeoutSeconds: 3 } },
      { ...cacheOf, key: "port", healthcheck: { kind: "tcp", port: 6379, intervalSeconds: 10, timeoutSeconds: 3 } },
    ],
    volumes: [],
    ingress: [],
  });
  const COMMAND = { componentKey: "cmd", command: ["check-health"], intervalSeconds: 10 };
  async function deployChecked(sim: InMemoryDockerSimulatorAdapter): Promise<void> {
    await sim.pullAppStackImage({ plan: checked, image: cacheOf.image });
    await sim.prepareAppStack({ plan: checked });
    await sim.createAppStackComponents({ plan: checked });
    for (const componentKey of ["bare", "cmd", "port"]) await sim.startAppStackComponent({ plan: checked, componentKey, secretFileContents: [] });
  }
  /** The status of the checked plan, with the command of `cmd` in the request, as the API sends it. */
  const checkedStatus = async (sim: InMemoryDockerSimulatorAdapter) =>
    Object.fromEntries((await sim.getAppStackStatus({ ...ref, healthCommands: [COMMAND] })).components.map((c) => [c.componentKey, c]));

  const status = async (sim: InMemoryDockerSimulatorAdapter) => Object.fromEntries((await sim.getAppStackStatus(ref)).components.map((c) => [c.componentKey, c]));
  const restarts = (sim: InMemoryDockerSimulatorAdapter) => sim.appStacks.appStackMutations.filter((m) => m.kind === "container_restart").map((m) => m.name);
  const startWorker = (sim: InMemoryDockerSimulatorAdapter) => sim.startAppStackComponent({ plan, componentKey: "worker", secretFileContents: [SECRET] });
  const startWeb = (sim: InMemoryDockerSimulatorAdapter) => sim.startAppStackComponent({ plan, componentKey: "web", secretFileContents: [] });
  /** Both ways the simulator holds secrets: in memory, and as real files in a folder. */
  const both = () => [simulator(), simulator({ secretsRootDir: tempDir() })];

  it("a command check marked not_run is unhealthy with the probe not_run on a running component, as the engine answers; the others are as they were", async () => {
    const sim = simulator();
    await deployChecked(sim);
    sim.appStacks.setAppStackComponentProbe(ID, "cmd", "not_run");
    const marked = await checkedStatus(sim);
    expect(marked.cmd).toMatchObject({ componentKey: "cmd", state: "running", health: "unhealthy", probe: "not_run", exitCode: null });
    expect(marked.port).toMatchObject({ state: "running", health: "healthy", probe: "passed" });
    expect(marked.bare).toMatchObject({ state: "running", health: "healthy", probe: "none" });
    expect(AppStackStatusIpcResultSchema.safeParse(await sim.getAppStackStatus({ ...ref, healthCommands: [COMMAND] })).success).toBe(true);
    // The mark is the same kind of test hook as passed and failed: the last one set is the answer.
    sim.appStacks.setAppStackComponentProbe(ID, "cmd", "passed");
    expect((await checkedStatus(sim)).cmd).toMatchObject({ state: "running", health: "healthy", probe: "passed" });
    sim.appStacks.setAppStackComponentProbe(ID, "cmd", "failed");
    expect((await checkedStatus(sim)).cmd).toMatchObject({ state: "running", health: "unhealthy", probe: "failed" });
  });

  it("not_run is refused for a component whose check is not a command, and for one that is not there: the answers stay as they were", async () => {
    // The engine answers it for a command check only: a port probe is passed or failed, and no check is none.
    const sim = simulator();
    await deploy(sim);
    expect(() => sim.appStacks.setAppStackComponentProbe(ID, "web", "not_run")).toThrow("does not check by a command");
    expect(() => sim.appStacks.setAppStackComponentProbe(ID, "worker", "not_run")).toThrow("does not check by a command");
    expect(() => sim.appStacks.setAppStackComponentProbe(ID, "ghost", "not_run")).toThrow("No simulated component ghost");
    const read = await status(sim);
    expect(read.web).toMatchObject({ state: "running", health: "healthy", probe: "passed" });
    // A component whose check is none answers none, whatever a test marked, as for failed.
    expect(read.worker).toMatchObject({ state: "running", health: "healthy", probe: "none" });

    const ported = simulator();
    await deployChecked(ported);
    expect(() => ported.appStacks.setAppStackComponentProbe(ID, "port", "not_run")).toThrow("does not check by a command");
    expect((await checkedStatus(ported)).port).toMatchObject({ state: "running", health: "healthy", probe: "passed" });
    // The other two outcomes are still accepted for any component.
    expect(() => ported.appStacks.setAppStackComponentProbe(ID, "port", "failed")).not.toThrow();
    expect((await checkedStatus(ported)).port).toMatchObject({ health: "unhealthy", probe: "failed" });
  });

  it("a looping component reads restarting, unhealthy, check not run; the others are as they were", async () => {
    const sim = simulator();
    await deploy(sim);
    sim.appStacks.loopAppStackComponent(ID, "worker");
    const read = await status(sim);
    expect(read.worker).toMatchObject({ componentKey: "worker", state: "restarting", health: "unhealthy", probe: "not_run", exitCode: null });
    expect(read.web).toMatchObject({ state: "running", health: "healthy", probe: "passed" });
    expect(AppStackStatusIpcResultSchema.safeParse(await sim.getAppStackStatus(ref)).success).toBe(true);
    expect(sim.appStacks.getAppStackSnapshot(ID)?.containers.worker?.state).toBe("restarting");
  });

  it("marking a component that is missing or not running as looping is refused, like a crash of a missing one", async () => {
    const sim = simulator();
    await deploy(sim);
    expect(() => sim.appStacks.loopAppStackComponent(ID, "ghost")).toThrow("No simulated component ghost");
    sim.appStacks.crashAppStackComponent(ID, "web");
    expect(() => sim.appStacks.loopAppStackComponent(ID, "web")).toThrow("not running");
    expect((await status(sim)).web).toMatchObject({ state: "exited", health: "stopped", probe: "not_run" });
  });

  it("a terminal opens on a looping container, as the engine does for any container Docker reports running, and is refused on one that is not running", async () => {
    const sim = simulator();
    await deploy(sim);
    const open = (componentKey: string, n: number) =>
      sim.openAppStackTerminal({ sessionId: `term_${String(n).padStart(32, "0")}`, ...ref, componentKey, promptName: `${componentKey}.shop` });
    sim.appStacks.loopAppStackComponent(ID, "worker");
    expect(await open("worker", 1)).toMatchObject({ containerName: `hp_app_${ID}_worker` });
    expect(await open("web", 2)).toMatchObject({ containerName: `hp_app_${ID}_web` });
    // A container that is not running has none, looping or not.
    sim.appStacks.crashAppStackComponent(ID, "web");
    await expect(open("web", 3)).rejects.toMatchObject({ code: "NOT_FOUND", message: "The component is not running" });
    await expect(open("ghost", 4)).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("Docker keeps a looping container running: a dependent starts on it and a stop stops it", async () => {
    const sim = simulator();
    await deploy(sim);
    sim.appStacks.crashAppStackComponent(ID, "worker");
    sim.appStacks.loopAppStackComponent(ID, "web");
    // worker depends on web: the engine only asks that web's Running flag is true, and it is while web loops.
    expect(await startWorker(sim)).toEqual({ componentKey: "worker", outcome: "started" });
    const stopped = await sim.stopAppStack(ref);
    expect(stopped.components.map((c) => [c.componentKey, c.outcome]).sort()).toEqual([["web", "stopped"], ["worker", "stopped"]]);
    expect(await status(sim)).toMatchObject({ web: { state: "exited", health: "stopped" }, worker: { state: "exited", health: "stopped" } });
  });

  it.each([
    ["in memory", () => simulator()],
    ["with real secret files", () => simulator({ secretsRootDir: tempDir() })],
  ])("a start on a looping component that has secret files restarts it and answers restarted (%s)", async (_name, make) => {
    const sim = make();
    await deploy(sim);
    sim.appStacks.loopAppStackComponent(ID, "worker");
    const before = sim.appStacks.appStackMutations.length;
    expect(await startWorker(sim)).toEqual({ componentKey: "worker", outcome: "restarted" });
    expect(sim.appStacks.appStackMutations.slice(before)).toEqual([{ kind: "container_restart", name: `hp_app_${ID}_worker` }]);
    expect((await status(sim)).worker).toMatchObject({ state: "running", health: "healthy" });
    // It runs again: the next start is the plain answer.
    expect(await startWorker(sim)).toEqual({ componentKey: "worker", outcome: "already_running" });
    expect(restarts(sim)).toHaveLength(1);
  });

  it.each([
    ["in memory", () => simulator()],
    ["with real secret files", () => simulator({ secretsRootDir: tempDir() })],
  ])("a start on a running component that lost its secret files restarts it and writes them again (%s)", async (_name, make) => {
    const sim = make();
    await deploy(sim);
    await sim.appStacks.dropAppStackComponentSecretFiles(ID, "worker");
    // The loss is not in a status read: the container runs.
    expect((await status(sim)).worker).toMatchObject({ state: "running", health: "healthy" });
    expect(await startWorker(sim)).toEqual({ componentKey: "worker", outcome: "restarted" });
    expect(restarts(sim)).toEqual([`hp_app_${ID}_worker`]);
    expect(await startWorker(sim)).toEqual({ componentKey: "worker", outcome: "already_running" });
    expect(restarts(sim)).toHaveLength(1);
  });

  it("the secret files are really gone from the folder after the hook, and a start writes them back", async () => {
    const root = tempDir();
    const sim = simulator({ secretsRootDir: root });
    await deploy(sim);
    const file = path.join(root, `app_${ID}__worker`, "shared_key");
    expect(existsSync(file)).toBe(true);
    await sim.appStacks.dropAppStackComponentSecretFiles(ID, "worker");
    expect(existsSync(file)).toBe(false);
    await startWorker(sim);
    expect(readFileSync(file, "utf8")).toBe(SECRET.content);
  });

  it("any other running component stays already_running and changes nothing", async () => {
    for (const sim of both()) {
      await deploy(sim);
      const before = sim.appStacks.appStackMutations.length;
      expect(await startWeb(sim)).toEqual({ componentKey: "web", outcome: "already_running" });
      expect(await startWorker(sim)).toEqual({ componentKey: "worker", outcome: "already_running" });
      expect(sim.appStacks.appStackMutations).toHaveLength(before);
      // The engine repairs a start for secret files only: a component without any is left as it is, looping or not.
      sim.appStacks.loopAppStackComponent(ID, "web");
      await sim.appStacks.dropAppStackComponentSecretFiles(ID, "web");
      expect(await startWeb(sim)).toEqual({ componentKey: "web", outcome: "already_running" });
      expect(sim.appStacks.appStackMutations).toHaveLength(before);
      expect(sim.appStacks.getAppStackSnapshot(ID)?.containers.web?.state).toBe("restarting");
    }
  });

  it("an explicit restart of a looping component runs it again, and a start of a component that is not running starts it", async () => {
    const sim = simulator();
    await deploy(sim);
    sim.appStacks.loopAppStackComponent(ID, "worker");
    expect(await sim.restartAppStackComponent({ plan, componentKey: "worker", secretFileContents: [SECRET] })).toEqual({ componentKey: "worker", outcome: "restarted" });
    expect((await status(sim)).worker).toMatchObject({ state: "running", health: "healthy" });
    sim.appStacks.crashAppStackComponent(ID, "worker");
    expect(await startWorker(sim)).toEqual({ componentKey: "worker", outcome: "started" });
  });
});
