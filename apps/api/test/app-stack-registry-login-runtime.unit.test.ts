import { createHash, randomBytes } from "node:crypto";
import {
  ApprovedStackPlanSchema,
  appStackImageRegistryHost,
  type AppStackPlanComponentV2,
  type AppStackPullIpcRequest,
  type ApprovedStackPlan,
} from "@hosting-panel/contracts";
import {
  appStackDeployments,
  createAppStackTransactional,
  createAppTemplate,
  createDatabaseClient,
  createRegistryLogin,
  deleteRegistryLogin,
  eq,
  hostAllocations,
  hosts,
  listRegistryLogins,
  newAppEntityId,
  operations,
  operationSteps,
  organizations,
  platformInstallations,
  sql,
  transitionOperation,
  updateAppTemplate,
  type AppStackWriteResult,
  type DatabaseClient,
  type NewAppStackRevision,
} from "@hosting-panel/database";
import { computeAppStackPlanHash } from "@hosting-panel/hosting-domain";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { AppStackRuntime } from "../src/app-stacks/app-stack-runtime.js";
import { ControlPlaneError } from "../src/common/control-plane.error.js";
import type { ControlPlaneRuntimeConfig } from "../src/tokens.js";
import { FakeStackExecutor } from "./support/fake-stack-executor.js";

// ADR-0036 §8.12: the pull step of a deploy asks for the login of the host of each image, and gives the executor that one
// login for that one pull. AppStackRuntime is called directly on PGlite with the scripted fake executor.

const ORG = "org_rl48";
const ALLOC = "alloc_rl48";
const TOKEN = "SENTINEL-REGISTRY-TOKEN-7d41e0c3a9";
const HUB_TOKEN = "SENTINEL-HUB-TOKEN-2b8f6a1c55";
const START = Date.UTC(2026, 11, 3, 12);
const hex = (seed: string) => createHash("sha256").update(seed).digest("hex");
const WEB_IMAGE = `ghcr.io/owner/web@sha256:${"a".repeat(64)}`;
const CACHE_IMAGE = `memcached@sha256:${"b".repeat(64)}`;
const WORKER_IMAGE = `quay.io/owner/worker@sha256:${"c".repeat(64)}`;
const SECOND_WEB_IMAGE = `ghcr.io/owner/other@sha256:${"d".repeat(64)}`;

function component(key: string, image: string, dependsOn: string[] = []): AppStackPlanComponentV2 {
  return {
    key,
    image,
    runAsUser: null,
    argv: null,
    environment: [],
    secretFiles: [],
    resources: { cpuMilli: 250, memoryBytes: "134217728" },
    expose: [8080],
    dependsOn,
    volumes: [],
    healthcheck: { kind: "tcp", port: 8080, intervalSeconds: 10, timeoutSeconds: 3 },
    profile: "strict",
    secretEnvironment: [],
  };
}

describe("AppStackRuntime: the login of the registry host, for each pull of a deploy (#48)", () => {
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

  function revision(stackId: string, components: AppStackPlanComponentV2[]): NewAppStackRevision {
    const revisionId = newAppEntityId("srev");
    const base = {
      schemaVersion: 2 as const,
      stackId,
      organizationId: ORG,
      hostAllocationId: ALLOC,
      templateVersionId: versionId,
      revisionId,
      components,
      volumes: [],
      ingress: [],
    };
    const plan: ApprovedStackPlan = { ...base, planHash: computeAppStackPlanHash(base) };
    expect(ApprovedStackPlanSchema.safeParse(plan).success).toBe(true);
    return {
      revisionId,
      templateVersionId: versionId,
      plan,
      planHash: plan.planHash,
      componentKeys: components.map((c) => c.key),
      volumeKeys: [],
      cpuMilli: 250 * components.length,
      memoryBytes: 134217728 * components.length,
      parameters: [],
    };
  }

  async function create(components: AppStackPlanComponentV2[]) {
    n += 1;
    const stackId = newAppEntityId("stk");
    return createAppStackTransactional(db(), {
      stackId,
      organizationId: ORG,
      hostAllocationId: ALLOC,
      templateVersionId: versionId,
      name: `Stack ${String(n)}`,
      createdBy: null,
      idempotencyKey: `rl48-${String(n)}`,
      requestHash: hex(`create ${String(n)}`),
      deploy: revision(stackId, components),
    });
  }

  /** What the worker does around apply: processing first, then the handler; returns what it threw. */
  async function run(write: AppStackWriteResult, rt = new AppStackRuntime(dbClient, fake, config, clock)): Promise<unknown> {
    const op = write.operation!;
    await transitionOperation(db(), op.id, "processing");
    try {
      await rt.apply(op, { operationId: op.id, stackId: write.stack.id, deploymentId: write.deployment!.id, revisionId: write.deployment!.revisionId });
      return undefined;
    } catch (err) {
      return err;
    }
  }

  const pulls = (): AppStackPullIpcRequest[] => fake.calls.filter((c) => c.method === "pullAppStackImage").map((c) => c.request as AppStackPullIpcRequest);
  const pulled = (): Record<string, unknown> => Object.fromEntries(pulls().map((request) => [request.image, request.registryAuth ?? null]));
  const clearLogins = async () => {
    for (const login of await listRegistryLogins(db())) await deleteRegistryLogin(db(), login.id);
  };
  const login = (host: string, token = TOKEN) => createRegistryLogin(db(), config.secretsMasterKey, { host, username: `user-of-${host}`, token, actorId: null });

  beforeAll(async () => {
    dbClient = createDatabaseClient({ mode: "pglite" });
    await dbClient.migrate();
    await db().insert(platformInstallations).values({ id: "pin_rl48", name: "Platform" });
    await db().insert(hosts).values({
      id: "hst_rl48",
      platformInstallationId: "pin_rl48",
      name: "rl48-host",
      hostname: "panel.rl48.example",
      ipv4Address: "10.0.0.48",
      totalCpuMilli: 4000,
      totalMemoryBytes: "4000000000",
      totalStorageBytes: "100000000000",
    });
    await db().insert(organizations).values({ id: ORG, platformInstallationId: "pin_rl48", name: ORG, slug: "org-rl48" });
    await db().insert(hostAllocations).values({ id: ALLOC, hostId: "hst_rl48", organizationId: ORG, status: "active" });
    const template = await createAppTemplate(db(), {
      slug: "rl48-demo",
      name: "rl48-demo",
      description: null,
      category: "web",
      createdBy: null,
      firstVersion: { source: "source rl48", specVersion: 1, compiledSchema: {}, specHash: hex("rl48") },
    });
    await updateAppTemplate(db(), { templateId: template.template.id, enabled: true });
    versionId = template.version.id;
  }, 120_000);

  afterAll(async () => {
    await dbClient.close();
  });

  beforeEach(async () => {
    fake = FakeStackExecutor.create();
    let t = START;
    clock = {
      now: () => t,
      sleep: async (ms) => {
        t += ms;
      },
      elapsed: () => t - START,
    };
    await clearLogins();
  });

  it("gives each pull the login of the host of its image, and the pull of a host without a login none", async () => {
    await login("ghcr.io");
    await login("docker.io", HUB_TOKEN);
    const write = await create([component("cache", CACHE_IMAGE), component("web", WEB_IMAGE, ["cache"]), component("worker", WORKER_IMAGE)]);
    expect(await run(write)).toBeUndefined();

    expect(pulled()).toEqual({
      [WEB_IMAGE]: { host: "ghcr.io", username: "user-of-ghcr.io", token: TOKEN },
      [CACHE_IMAGE]: { host: "docker.io", username: "user-of-docker.io", token: HUB_TOKEN },
      [WORKER_IMAGE]: null,
    });
    // The host of each login is the host of the image it travels with.
    for (const request of pulls()) {
      if (request.registryAuth !== undefined) expect(request.registryAuth.host).toBe(appStackImageRegistryHost(request.image));
    }
    // A pull of a host without a login is the request it always was: no key, not an undefined one.
    expect(Object.keys(pulls().find((request) => request.image === WORKER_IMAGE)!).sort()).toEqual(["image", "plan"]);
  });

  it("asks once per distinct image, and gives the login to no other call of the deploy", async () => {
    await login("ghcr.io");
    const write = await create([component("web", WEB_IMAGE), component("api", WEB_IMAGE), component("jobs", SECOND_WEB_IMAGE)]);
    expect(await run(write)).toBeUndefined();
    expect(pulls().map((request) => request.image)).toEqual([WEB_IMAGE, SECOND_WEB_IMAGE]);
    expect(pulls().map((request) => request.registryAuth?.token)).toEqual([TOKEN, TOKEN]);
    for (const call of fake.calls.filter((c) => c.method !== "pullAppStackImage")) {
      expect(JSON.stringify(call.request), call.method).not.toContain(TOKEN);
      expect(JSON.stringify(call.request), call.method).not.toContain("registryAuth");
    }
  });

  it("leaves the token out of the operation, its steps, the deployment and the plan that was stored", async () => {
    await login("ghcr.io");
    const write = await create([component("web", WEB_IMAGE)]);
    expect(await run(write)).toBeUndefined();
    const rows = await db().execute(sql`
      SELECT row_to_json(o)::text AS j FROM operations o
      UNION ALL SELECT row_to_json(s)::text FROM operation_steps s
      UNION ALL SELECT row_to_json(d)::text FROM app_stack_deployments d
      UNION ALL SELECT row_to_json(r)::text FROM app_stack_revisions r
      UNION ALL SELECT row_to_json(c)::text FROM app_stack_components c
      UNION ALL SELECT row_to_json(e)::text FROM audit_events e
      UNION ALL SELECT row_to_json(x)::text FROM outbox_events x`);
    const text = JSON.stringify(rows.rows);
    expect(text).toContain("ghcr.io/owner/web");
    expect(text).not.toContain(TOKEN);
    expect(text).not.toContain("user-of-ghcr.io");
    // Nothing the tables above hold was read from the repository by accident: the operation and the deployment exist.
    expect((await db().select().from(operations).where(eq(operations.id, write.operation!.id))).length).toBe(1);
    expect((await db().select().from(operationSteps).where(eq(operationSteps.operationId, write.operation!.id))).length).toBeGreaterThan(0);
    expect((await db().select().from(appStackDeployments).where(eq(appStackDeployments.id, write.deployment!.id))).length).toBe(1);
  });

  it("deploys as before when the installation holds no login", async () => {
    const write = await create([component("web", WEB_IMAGE), component("cache", CACHE_IMAGE)]);
    expect(await run(write)).toBeUndefined();
    expect(pulled()).toEqual({ [WEB_IMAGE]: null, [CACHE_IMAGE]: null });
  });

  it("uses the login as it is when the pull starts: a login removed before the deploy gives the pull none", async () => {
    const stored = await login("ghcr.io");
    const write = await create([component("web", WEB_IMAGE)]);
    await deleteRegistryLogin(db(), stored.id);
    expect(await run(write)).toBeUndefined();
    expect(pulled()).toEqual({ [WEB_IMAGE]: null });
  });

  it("fails the pull with the closed error when the login cannot be read, and the error says nothing of the login", async () => {
    await login("ghcr.io");
    const write = await create([component("web", WEB_IMAGE)]);
    // The secrets key of this runtime is another one: the token does not decrypt.
    const other = new AppStackRuntime(dbClient, fake, { ...config, secretsMasterKey: randomBytes(32) }, clock);
    const err = await run(write, other);

    expect(err).toBeInstanceOf(ControlPlaneError);
    expect((err as ControlPlaneError).code).toBe("DOCKER_ENGINE_UNAVAILABLE");
    expect(JSON.stringify([(err as ControlPlaneError).message, (err as ControlPlaneError).details])).not.toContain(TOKEN);
    expect(pulls()).toEqual([]);
    const deployment = (await db().select().from(appStackDeployments).where(eq(appStackDeployments.id, write.deployment!.id)))[0]!;
    expect(deployment.status).toBe("failed");
    expect(JSON.stringify(deployment)).not.toContain(TOKEN);
  });
});
