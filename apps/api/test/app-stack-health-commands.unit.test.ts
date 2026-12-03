import { randomUUID } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import {
  APP_BUILT_IN_TEMPLATES,
  APP_IMAGE_ALLOWLIST,
  ApprovedStackPlanSchema,
  type ApprovedStackPlan,
  type AppStackStatusIpcRequest,
  type AppStackStatusIpcResult,
} from "@hosting-panel/contracts";
import { appStacks, appTemplateVersions, eq, getAppStackRevision, resourceQuotas, sql } from "@hosting-panel/database";
import type { StackExecutorPort } from "@hosting-panel/executor-contracts";
import { validateAppTemplateSource, type AppTemplateValidationOptions } from "@hosting-panel/policy-engine";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { readAppStackStatus } from "../src/app-stacks/app-stack-health-commands.js";
import { APP_TEST_ALLOWLIST, startAppStackHarness, type AppStackHarness } from "./fixtures/app-stack-harness.js";

// Issue #45, the API side of a health check by a command. Guards the HARNESS rule: the command is never in a plan and
// never typed by a caller; it is read from the validated source of the template version the plan's revision was made
// from, and it goes to the executor in the status read and nowhere else. A template that no longer passes the checks
// sends no command (the component then reads as failed: nothing of it is run).

const V1 = APP_BUILT_IN_TEMPLATES[1]!.source;
const V2_EXEC = V1.replace("schemaVersion: 1", "schemaVersion: 2").replace(
  "      kind: tcp\n      port: 6379\n",
  '      kind: exec\n      command: ["valkey-cli", "ping"]\n',
);
if (V2_EXEC === V1 || !V2_EXEC.includes("kind: exec")) throw new Error("the exec template fixture did not change");
/** What the same version says after a check was added that it does not pass: a shell as the executable. */
const V2_SHELL = V2_EXEC.replace('["valkey-cli", "ping"]', '["/bin/sh", "-c", "true"]');
const COMMANDS = [{ componentKey: "storage", command: ["valkey-cli", "ping"], intervalSeconds: 10 }];

describe("the commands of the health checks in a status read (issue #45)", () => {
  let h: AppStackHarness;
  let exec: { ref: { stackId: string; organizationId: string }; plan: ApprovedStackPlan };
  let later: { ref: { stackId: string; organizationId: string }; plan: ApprovedStackPlan };
  let tcp: { ref: { stackId: string; organizationId: string }; plan: ApprovedStackPlan };
  const validation: AppTemplateValidationOptions = { allowlist: [...APP_TEST_ALLOWLIST, ...APP_IMAGE_ALLOWLIST] };
  const answer = { marker: "executor answer" } as unknown as AppStackStatusIpcResult;

  beforeAll(async () => {
    h = await startAppStackHarness({ allowlist: validation.allowlist! });
    await h.dbClient.db
      .update(resourceQuotas)
      .set({ maxServices: 1000, maxCpuMilli: 1_000_000, maxMemoryBytes: String(2 ** 50) })
      .where(eq(resourceQuotas.organizationId, h.a.orgId));
    const made = async (source: string, slug: string) => {
      const { versionId } = await h.publish(source, slug);
      const created = await h.call(
        h.a.token,
        "POST",
        `/v1/organizations/${h.a.orgId}/app-stacks`,
        { templateVersionId: versionId, name: slug, deploy: true },
        { "Idempotency-Key": randomUUID() },
      );
      expect(created.status, created.raw).toBe(202);
      const stackId = created.body.data.stackId as string;
      const ref = { stackId, organizationId: h.a.orgId };
      const [row] = await h.dbClient.db.select().from(appStacks).where(eq(appStacks.id, stackId));
      const revision = await getAppStackRevision(h.dbClient.db, { ...ref, revisionId: row!.desiredRevisionId! });
      return { ref, plan: ApprovedStackPlanSchema.parse(revision!.plan) };
    };
    exec = await made(V2_EXEC, "health-exec");
    tcp = await made(V1, "health-tcp");
    // A stored version never changes, and today's checks refuse this one: the row is put in the state a release before
    // the rule left it in, with the trigger that keeps versions immutable off for that one write.
    later = await made(V2_EXEC, "health-exec-later");
    await h.dbClient.db.execute(sql`ALTER TABLE app_template_versions DISABLE TRIGGER trg_prevent_app_template_versions_mutation`);
    try {
      await h.dbClient.db.update(appTemplateVersions).set({ source: V2_SHELL }).where(eq(appTemplateVersions.id, later.plan.templateVersionId));
    } finally {
      await h.dbClient.db.execute(sql`ALTER TABLE app_template_versions ENABLE TRIGGER trg_prevent_app_template_versions_mutation`);
    }
  }, 120_000);

  afterAll(async () => {
    await h?.close();
  });

  function executor(read: (req: AppStackStatusIpcRequest) => Promise<AppStackStatusIpcResult> = async () => answer) {
    const getAppStackStatus = vi.fn(read);
    return { port: { getAppStackStatus } as unknown as StackExecutorPort, getAppStackStatus };
  }
  const deps = (options: AppTemplateValidationOptions = validation) => ({ db: h.dbClient.db, validation: options });

  it("starts from a plan that says exec and carries no command", () => {
    const storage = exec.plan.components.find((c) => c.key === "storage")!;
    expect(storage.healthcheck).toEqual({ kind: "exec", intervalSeconds: 10, timeoutSeconds: 3 });
    expect(JSON.stringify(exec.plan)).not.toContain("valkey-cli\",\"ping");
  });

  it("sends the command of the template version of the plan's revision, with the interval, and returns the answer as it is", async () => {
    const { port, getAppStackStatus } = executor();
    expect(await readAppStackStatus(deps(), port, exec.ref, exec.plan)).toBe(answer);
    expect(getAppStackStatus.mock.calls).toEqual([[{ ...exec.ref, healthCommands: COMMANDS }]]);
  });

  it("asks for the command each time: a read is never answered from what an earlier one sent", async () => {
    const { port, getAppStackStatus } = executor();
    await readAppStackStatus(deps(), port, exec.ref, exec.plan);
    await readAppStackStatus(deps(), port, exec.ref, exec.plan);
    expect(getAppStackStatus).toHaveBeenCalledTimes(2);
    expect(getAppStackStatus.mock.calls[1]![0]).toEqual({ ...exec.ref, healthCommands: COMMANDS });
  });

  it("sends the plain reference, with no key for the commands, for a plan that checks by no command", async () => {
    const { port, getAppStackStatus } = executor();
    expect(await readAppStackStatus(deps(), port, tcp.ref, tcp.plan)).toBe(answer);
    expect(getAppStackStatus.mock.calls).toEqual([[tcp.ref]]);
    expect(Object.keys(getAppStackStatus.mock.calls[0]![0]).sort()).toEqual(["organizationId", "stackId"]);
  });

  it("sends the plain reference when there is no plan (a read that judges no health)", async () => {
    const { port, getAppStackStatus } = executor();
    await readAppStackStatus(deps(), port, exec.ref, null);
    expect(Object.keys(getAppStackStatus.mock.calls[0]![0]).sort()).toEqual(["organizationId", "stackId"]);
  });

  it("sends no command when the template version no longer passes today's checks", async () => {
    expect(validateAppTemplateSource(V2_SHELL, validation).ok).toBe(false);
    expect(validateAppTemplateSource(V2_EXEC, validation).ok).toBe(true);
    const { port, getAppStackStatus } = executor();
    await readAppStackStatus(deps(), port, later.ref, later.plan);
    expect(Object.keys(getAppStackStatus.mock.calls[0]![0]).sort()).toEqual(["organizationId", "stackId"]);
  });

  it("sends no command when the version it reads does not say what the plan says", async () => {
    const changed = (change: Record<string, unknown>) =>
      ({
        ...exec.plan,
        components: exec.plan.components.map((c) => (c.key === "storage" ? { ...c, healthcheck: { ...c.healthcheck, ...change } } : c)),
      }) as ApprovedStackPlan;
    for (const plan of [changed({ intervalSeconds: 20 }), changed({ timeoutSeconds: 5 }), changed({ kind: "tcp", port: 6379 })]) {
      const { port, getAppStackStatus } = executor();
      await readAppStackStatus(deps(), port, exec.ref, plan);
      expect(getAppStackStatus.mock.calls[0]![0], JSON.stringify(plan.components[0]!.healthcheck)).not.toHaveProperty("healthCommands");
    }
  });

  it("sends no command for a revision that is not one of this application's", async () => {
    const { port, getAppStackStatus } = executor();
    // The plan of the first application read under the reference of the second.
    await readAppStackStatus(deps(), port, tcp.ref, exec.plan);
    expect(Object.keys(getAppStackStatus.mock.calls[0]![0]).sort()).toEqual(["organizationId", "stackId"]);
  });

  it("does not catch a failed read: the caller handles it as it did", async () => {
    const failure = Object.assign(new Error("unavailable"), { code: "DOCKER_ENGINE_UNAVAILABLE" });
    const { port } = executor(async () => {
      throw failure;
    });
    await expect(readAppStackStatus(deps(), port, exec.ref, exec.plan)).rejects.toBe(failure);
  });

  it("is the only place that calls the status of the executor", () => {
    const root = fileURLToPath(new URL("../src", import.meta.url));
    const files: string[] = [];
    const walk = (dir: string): void => {
      for (const name of readdirSync(dir)) {
        const path = join(dir, name);
        if (statSync(path).isDirectory()) walk(path);
        else if (path.endsWith(".ts")) files.push(path);
      }
    };
    walk(root);
    const callers = files.filter((file) => /\.getAppStackStatus\(/.test(readFileSync(file, "utf8"))).map((file) => relative(root, file));
    expect(callers).toEqual(["app-stacks/app-stack-health-commands.ts"]);
  });
});
