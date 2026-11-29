/**
 * An upgrade to a version that brings a required private value the customer types (issue #89): the review names it, the
 * upgrade request carries it, it is stored as version 1 in the transaction that queues the upgrade and it travels nowhere
 * else. Original templates with invented values.
 */
import { randomUUID } from "node:crypto";
import {
  APP_BUILT_IN_TEMPLATES,
  APP_IMAGE_ALLOWLIST,
  APP_STACK_SECRET_ENV_LIMITS,
  APP_STACK_SECRET_MIN_LENGTH,
  ApprovedStackPlanSchema,
  appStackPlanSecretRefs,
} from "@hosting-panel/contracts";
import {
  and,
  appStackDeployments,
  appStackRevisions,
  appStackSecrets,
  appStacks,
  asc,
  auditEvents,
  desc,
  eq,
  insertGeneratedAppStackSecrets,
  operationSteps,
  operations,
  outboxEvents,
  readAppStackSecretFiles,
  resourceQuotas,
} from "@hosting-panel/database";
import type { InMemoryDockerSimulatorAdapter } from "@hosting-panel/docker-executor";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { OutboxWorkerService } from "../src/runtime/outbox-worker.service.js";
import { DOCKER_EXECUTOR_TOKEN } from "../src/tokens.js";
import { APP_TEST_ALLOWLIST, APP_TEST_MASTER_KEY, startAppStackHarness, type AppStackHarness } from "./fixtures/app-stack-harness.js";

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
type Reply = Awaited<ReturnType<AppStackHarness["call"]>>;

/** Version 1: a periodic job with no private value at all. */
const JOB_V1 = APP_BUILT_IN_TEMPLATES[1]!.source;
/**
 * Version 2, in the extended format: a required mail password the customer types (in the worker's environment), an
 * optional token, and a session key the platform generates and nobody sees.
 */
const JOB_V2 = JOB_V1.replace("schemaVersion: 1", "schemaVersion: 2")
  .replace(
    "services:\n",
    [
      "  - key: mail_password",
      "    label: Mail password",
      "    type: secret",
      "    required: true",
      "    customer: true",
      "  - key: api_token",
      "    label: API token",
      "    type: secret",
      "    required: false",
      "    customer: true",
      "  - key: session_key",
      "    label: Session key",
      "    type: secret",
      "    required: true",
      "    customer: false",
      "    generate:",
      "      kind: base64",
      "      length: 32",
      "services:",
      "",
    ].join("\n"),
  )
  .replace(
    "    depends_on:\n      - storage\n",
    [
      "    depends_on:",
      "      - storage",
      "    environment:",
      "      - name: MAIL_PASSWORD",
      "        secret: mail_password",
      "      - name: API_TOKEN",
      "        secret: api_token",
      "      - name: SESSION_KEY",
      "        secret: session_key",
      "",
    ].join("\n"),
  );
if (!JOB_V2.includes("MAIL_PASSWORD") || !JOB_V2.includes("mail_password\n    label")) throw new Error("the job template fixture lost its secret");
/** Version 2 with the mail password delivered as a file: no environment limit, only the bound of the store. */
const JOB_V2_FILE = JOB_V2.replace("      - name: MAIL_PASSWORD\n", "      - name: MAIL_PASSWORD_FILE\n");
if (JOB_V2_FILE === JOB_V2) throw new Error("the job template fixture lost its file secret");
/** Version 1 with the optional token already, so an application can have it set long before version 2 is reviewed. */
const JOB_V1_TOKEN = JOB_V1.replace("schemaVersion: 1", "schemaVersion: 2")
  .replace("services:\n", ["  - key: api_token", "    label: API token", "    type: secret", "    required: false", "    customer: true", "services:", ""].join("\n"))
  .replace(
    "    depends_on:\n      - storage\n",
    ["    depends_on:", "      - storage", "    environment:", "      - name: API_TOKEN", "        secret: api_token", ""].join("\n"),
  );
if (!JOB_V1_TOKEN.includes("API_TOKEN")) throw new Error("the job template fixture lost its token");

/**
 * A version in the first format that declares the mail password, delivered as a file. That format needs its image on the
 * list of allowed images, so the version stops passing the checks once the list is empty (a rule tightened later).
 */
const JOB_V3_FIRST_FORMAT = JOB_V1.replace(
  "services:\n",
  ["  - key: mail_password", "    label: Mail password", "    type: secret", "    required: true", "    customer: true", "services:", ""].join("\n"),
).replace(
  "    depends_on:\n      - storage\n",
  ["    depends_on:", "      - storage", "    environment:", "      - name: MAIL_PASSWORD_FILE", "        secret: mail_password", ""].join("\n"),
);
if (!JOB_V3_FIRST_FORMAT.includes("MAIL_PASSWORD_FILE") || !JOB_V3_FIRST_FORMAT.includes("schemaVersion: 1")) throw new Error("the job template fixture lost its secret");

const MAIL_PASSWORD = "Upgrade-typed mail password 7f3a";
const json = (value: unknown): string => JSON.stringify(value, (_key, v: unknown) => (typeof v === "bigint" ? v.toString() : v));
const spellings = (value: string): string[] => [value, Buffer.from(value).toString("base64"), Buffer.from(value).toString("hex"), encodeURIComponent(value)];
function expectNoValue(text: string, value: string, what: string): void {
  for (const form of new Set(spellings(value))) expect(text.includes(form), `${what} holds a secret value`).toBe(false);
}
function expectRefusal(res: Reply, status: number, detail: Json): void {
  expect(res.status, res.raw).toBe(status);
  expect(res.body.error.details).toContainEqual(expect.objectContaining(detail));
}

describe("an upgrade to a version that adds a required private value (issue #89)", () => {
  let h: AppStackHarness;
  let sim: InMemoryDockerSimulatorAdapter;
  const printed: string[] = [];
  /** The list the application validates with: one test empties it for a moment, like a rule tightened after a version was stored. */
  const allowlist = [...APP_TEST_ALLOWLIST, ...APP_IMAGE_ALLOWLIST];

  beforeAll(async () => {
    h = await startAppStackHarness({ allowlist });
    await h.dbClient.db
      .update(resourceQuotas)
      .set({ maxServices: 1000, maxCpuMilli: 1_000_000, maxMemoryBytes: String(2 ** 50) })
      .where(eq(resourceQuotas.organizationId, h.a.orgId));
    sim = h.app.nestApp.get<InMemoryDockerSimulatorAdapter>(DOCKER_EXECUTOR_TOKEN);
  }, 120_000);

  afterEach(() => {
    vi.restoreAllMocks();
    printed.length = 0;
  });

  afterAll(async () => {
    await h?.close();
  });

  const stacks = () => `/v1/organizations/${h.a.orgId}/app-stacks`;
  const idem = (key: string = randomUUID()) => ({ "Idempotency-Key": key });
  const worker = () => h.app.nestApp.get(OutboxWorkerService);
  const stackRow = async (stackId: string) => (await h.dbClient.db.select().from(appStacks).where(eq(appStacks.id, stackId)))[0]!;
  const secretRows = (stackId: string) =>
    h.dbClient.db
      .select()
      .from(appStackSecrets)
      .where(eq(appStackSecrets.stackId, stackId))
      .orderBy(asc(appStackSecrets.parameterKey), asc(appStackSecrets.version));
  const versionsOf = async (stackId: string) => (await secretRows(stackId)).map((row) => `${row.parameterKey}:${String(row.version)}`);
  const audits = (action: string, targetId: string) =>
    h.dbClient.db.select().from(auditEvents).where(and(eq(auditEvents.action, action), eq(auditEvents.targetId, targetId)));
  const envOf = (stackId: string, component: string): string[] =>
    [...((sim.appStacks.getAppStackSnapshot(stackId)!.containers[component]!.payload as { Env?: readonly string[] }).Env ?? [])];
  const plan = (stackId: string, templateVersionId: string) => h.call(h.a.token, "POST", `${stacks()}/${stackId}/plan`, { templateVersionId });
  const upgrade = (stackId: string, body: Json, key?: string) => h.call(h.a.token, "POST", `${stacks()}/${stackId}/upgrade`, body, idem(key));
  const upgradeOps = async (stackId: string) =>
    (await h.dbClient.db.select().from(operations).where(eq(operations.resourceId, stackId)).orderBy(asc(operations.submittedAt)))
      .filter((o) => o.kind === "stack.upgrade")
      .map((o) => o.status);

  async function valueOf(stackId: string, parameterKey: string, version = 1): Promise<string> {
    const [file] = await readAppStackSecretFiles(h.dbClient.db, {
      organizationId: h.a.orgId,
      stackId,
      masterKey: APP_TEST_MASTER_KEY,
      refs: [{ parameterKey, version }],
    });
    return file!.content;
  }

  function capture(): void {
    for (const method of ["log", "info", "warn", "error", "debug"] as const) {
      vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
        printed.push(args.map(String).join(" "));
      });
    }
  }

  async function runUntilSettled(stackId: string): Promise<void> {
    const open = async () =>
      (await h.dbClient.db.select().from(operations).where(eq(operations.resourceId, stackId))).filter((o) => !["succeeded", "failed"].includes(o.status));
    for (let round = 0; round < 10 && (await open()).length > 0; round += 1) await worker().processPendingOnce();
    expect((await open()).map((o) => o.status)).toEqual([]);
    expect((await stackRow(stackId)).status).toBe("running");
  }

  /** Version 1 installed and running, version 2 published as the default. */
  async function installed(name: string, next = JOB_V2, first = JOB_V1): Promise<{ stackId: string; v1: string; v2: string }> {
    const { templateId, versionId: v1 } = await h.publish(first);
    const created = await h.call(
      h.a.token,
      "POST",
      stacks(),
      { templateVersionId: v1, name, deploy: true, parameters: [{ key: "worker_interval_seconds", value: 15 }] },
      idem(),
    );
    expect(created.status, created.raw).toBe(202);
    const stackId = created.body.data.stackId as string;
    await runUntilSettled(stackId);
    const added = await h.call(h.adminToken, "POST", `/v1/admin/app-templates/${templateId}/versions`, { source: next, makeDefault: true });
    expect(added.status, added.raw).toBe(201);
    return { stackId, v1, v2: added.body.data.versionId as string };
  }

  it("the review names the private value the new version needs, by key and label, and writes nothing", async () => {
    const { stackId, v2 } = await installed("job-review");
    const before = await h.counts();
    const diff = await plan(stackId, v2);
    expect(diff.status, diff.raw).toBe(200);
    // Only the required value the customer types: not the optional token, not the generated key.
    expect(diff.body.data.newSecrets).toEqual([{ key: "mail_password", label: "Mail password" }]);
    expect(diff.raw).not.toContain("session_key");
    const again = await plan(stackId, v2);
    expect(again.body.data.planHash).toBe(diff.body.data.planHash);
    expect(await h.counts()).toEqual(before);
    // The detail offers the upgrade; nothing is set yet.
    expect(await versionsOf(stackId)).toEqual([]);
  }, 120_000);

  it("an upgrade without the value is refused at the request, next to that value, and stores nothing", async () => {
    const { stackId, v2 } = await installed("job-missing");
    const diff = await plan(stackId, v2);
    expect(diff.status, diff.raw).toBe(200);
    const before = await h.counts();
    const res = await upgrade(stackId, { templateVersionId: v2, planHash: diff.body.data.planHash as string });
    expectRefusal(res, 400, { field: "secrets.mail_password", reason: "STACK_SECRET_MISSING" });
    expect(await h.counts()).toEqual(before);
    expect(await stackRow(stackId)).toMatchObject({ status: "running" });
  }, 120_000);

  it("refuses a value the upgrade does not need, one too short to mask or too long for the environment and a repeated key, storing nothing", async () => {
    const { stackId, v2 } = await installed("job-refusals");
    const diff = await plan(stackId, v2);
    const planHash = diff.body.data.planHash as string;
    const before = await h.counts();
    const withValues = (secrets: Json[]) => upgrade(stackId, { templateVersionId: v2, planHash, secrets });
    const mail = { parameterKey: "mail_password", value: MAIL_PASSWORD };
    const other = "Another typed value 9c";

    // A key the version does not declare and a generated one the customer never sees: the same answer.
    const unknown = await withValues([mail, { parameterKey: "no_such_key", value: other }]);
    expectRefusal(unknown, 400, { field: "secrets.no_such_key", reason: "STACK_PARAMETER_INVALID" });
    const hidden = await withValues([mail, { parameterKey: "session_key", value: other }]);
    expectRefusal(hidden, 400, { field: "secrets.session_key", reason: "STACK_PARAMETER_INVALID" });
    const strip = (res: Reply) => (res.body.error.details as Json[]).map((d) => ({ ...d, field: String(d.field).replace(/^secrets\.\w+$/, "secrets.*") }));
    expect(strip(hidden)).toEqual(strip(unknown));
    // An optional value is set after the upgrade, among the private values.
    expectRefusal(await withValues([mail, { parameterKey: "api_token", value: other }]), 400, {
      field: "secrets.api_token",
      reason: "secret_not_needed",
    });
    // Shorter than the log reader masks (BUG-43): the private values route's refusal, next to that value, never echoed.
    const short = await withValues([{ parameterKey: "mail_password", value: "Zq9ab" }]);
    expectRefusal(short, 400, { field: "secrets.mail_password", reason: "value_too_short" });
    expect(short.body.error.message).toBe(`This value is too short: at least ${String(APP_STACK_SECRET_MIN_LENGTH)} characters.`);
    expect(short.raw).not.toContain("Zq9ab");
    // Long enough as counted raw, shorter once the characters a log line does not show are taken out (#229).
    const unshown = await withValues([{ parameterKey: "mail_password", value: "\u202E".repeat(5) + "ab" }]);
    expectRefusal(unshown, 400, { field: "secrets.mail_password", reason: "value_too_short" });
    expect(unshown.body.error.message).toBe(short.body.error.message);
    expect(unshown.raw).not.toContain("\u202E");
    // The environment limit of the extended format, with the reason the page explains and the bound it names.
    const long = await withValues([{ parameterKey: "mail_password", value: "x".repeat(APP_STACK_SECRET_ENV_LIMITS.secretBytes + 1) }]);
    expectRefusal(long, 400, { field: "secrets.mail_password", reason: "value_too_long", limit: "environment" });
    expect((await withValues([mail, mail])).status).toBe(400);
    expect((await withValues([{ parameterKey: "mail_password", value: "" }])).status).toBe(400);
    expect((await withValues([{ parameterKey: "mail_password", value: "a\u0000b" }])).status).toBe(400);

    expect(await h.counts()).toEqual(before);
    expect(await versionsOf(stackId)).toEqual([]);
  }, 120_000);

  it("with the value the upgrade is queued, the value is version 1 of an ordinary private value, and it travels only to the executor", async () => {
    const { stackId, v2 } = await installed("job-upgrade");
    const diff = await plan(stackId, v2);
    expect(diff.status, diff.raw).toBe(200);
    capture();
    const key = randomUUID();
    const body = { templateVersionId: v2, planHash: diff.body.data.planHash as string, secrets: [{ parameterKey: "mail_password", value: MAIL_PASSWORD }] };
    const queued = await upgrade(stackId, body, key);
    expect(queued.status, queued.raw).toBe(202);
    expect(await versionsOf(stackId)).toEqual(["mail_password:1", "session_key:1"]);
    expect(await valueOf(stackId, "mail_password")).toBe(MAIL_PASSWORD);

    // The same request again replays it: the same operation, nothing stored twice, even with another value typed.
    const replay = await upgrade(stackId, body, key);
    expect(replay.status, replay.raw).toBe(202);
    expect(replay.body.data.operationId).toBe(queued.body.data.operationId);
    const retyped = await upgrade(stackId, { ...body, secrets: [{ parameterKey: "mail_password", value: "another value" }] }, key);
    expect(retyped.status, retyped.raw).toBe(202);
    expect(retyped.body.data.operationId).toBe(queued.body.data.operationId);
    expect(await versionsOf(stackId)).toEqual(["mail_password:1", "session_key:1"]);
    expect(await valueOf(stackId, "mail_password")).toBe(MAIL_PASSWORD);

    // The audit names the key and its version, as the private values route does.
    const rotated = await audits("app.stack.secret.rotate", stackId);
    expect(rotated.map((row) => row.details)).toEqual([expect.objectContaining({ parameterKey: "mail_password", version: 1 })]);
    expect(Object.keys(rotated[0]!.details as Json).sort()).toEqual(["outcome", "parameterKey", "requestId", "version"]);
    expect(await audits("app.stack.upgrade", stackId)).toHaveLength(1);

    await runUntilSettled(stackId);
    expect(await upgradeOps(stackId)).toEqual(["succeeded"]);
    const [revision] = await h.dbClient.db
      .select()
      .from(appStackRevisions)
      .where(eq(appStackRevisions.stackId, stackId))
      .orderBy(desc(appStackRevisions.revisionNumber))
      .limit(1);
    expect(appStackPlanSecretRefs(ApprovedStackPlanSchema.parse(revision!.plan))).toEqual([
      { parameterKey: "mail_password", version: 1 },
      { parameterKey: "session_key", version: 1 },
    ]);
    expect(envOf(stackId, "worker")).toContain(`MAIL_PASSWORD=${MAIL_PASSWORD}`);
    expect(envOf(stackId, "worker").some((entry) => entry.startsWith("API_TOKEN="))).toBe(false);

    // The private values section now lists it as set, and the page can replace it as usual.
    const detail = await h.call(h.a.token, "GET", `${stacks()}/${stackId}`);
    expect(detail.status, detail.raw).toBe(200);
    expect((detail.body.data.secretParameters as Json[]).map((s) => [s.key, s.isSet, s.version])).toEqual([
      ["mail_password", true, 1],
      ["api_token", false, null],
    ]);

    const db = h.dbClient.db;
    for (const [what, rows] of [
      ["operations", await db.select().from(operations).where(eq(operations.resourceId, stackId))],
      ["operation_steps", await db.select().from(operationSteps)],
      ["outbox_events", await db.select().from(outboxEvents)],
      ["audit_events", await db.select().from(auditEvents)],
      ["app_stack_revisions", await db.select().from(appStackRevisions).where(eq(appStackRevisions.stackId, stackId))],
      ["app_stack_deployments", await db.select().from(appStackDeployments).where(eq(appStackDeployments.stackId, stackId))],
    ] as const) {
      expect(rows.length, `${what} has rows to search`).toBeGreaterThan(0);
      expectNoValue(json(rows), MAIL_PASSWORD, what);
    }
    for (const res of [diff, queued, replay, retyped, detail]) expectNoValue(res.raw, MAIL_PASSWORD, "an answer");
    expectNoValue(printed.join("\n"), MAIL_PASSWORD, "console output");
    for (const row of await secretRows(stackId)) expectNoValue(json(row), MAIL_PASSWORD, "an app_stack_secrets row");
  }, 120_000);

  it("the key the platform generated for the upgrade uses no place of the customer's ten an hour, the value the customer typed in it uses one", async () => {
    const { stackId, v2 } = await installed("job-hourly");
    const diff = await plan(stackId, v2);
    const secrets = [{ parameterKey: "mail_password", value: MAIL_PASSWORD }];
    const queued = await upgrade(stackId, { templateVersionId: v2, planHash: diff.body.data.planHash as string, secrets });
    expect(queued.status, queued.raw).toBe(202);
    await runUntilSettled(stackId);
    const save = (n: number) => h.call(h.a.token, "POST", `${stacks()}/${stackId}/secrets`, { parameterKey: "api_token", value: `token number ${String(n)}` });
    // Nine places are left: the mail password took one, the session key none.
    for (let n = 1; n <= 9; n += 1) {
      const res = await save(n);
      expect(res.status, `save ${String(n)}: ${res.raw}`).toBe(200);
      expect(res.raw).not.toContain("generated");
    }
    const refused = await save(10);
    expect(refused.status, refused.raw).toBe(429);
    expect(refused.body.error.code).toBe("RATE_LIMITED");
    expect(await versionsOf(stackId)).toHaveLength(11);
    expect((await secretRows(stackId)).filter((row) => row.generated).map((row) => row.parameterKey)).toEqual(["session_key"]);
    for (const res of [queued, await h.call(h.a.token, "GET", `${stacks()}/${stackId}`)]) expect(res.raw).not.toContain("generated");
  }, 120_000);

  it("an upgrade taken back before create keeps the value: the review no longer asks for it and the next attempt needs none", async () => {
    const { stackId, v1, v2 } = await installed("job-retry");
    // Two tabs review the same upgrade, which asks both for the value.
    const diff = await plan(stackId, v2);
    const planHash = diff.body.data.planHash as string;
    const otherTab = await plan(stackId, v2);
    expect(otherTab.body.data.newSecrets).toEqual([{ key: "mail_password", label: "Mail password" }]);

    sim.appStacks.failNextAppStackStep("pull", "pull_failed");
    const failed = await upgrade(stackId, { templateVersionId: v2, planHash, secrets: [{ parameterKey: "mail_password", value: MAIL_PASSWORD }] });
    expect(failed.status, failed.raw).toBe(202);
    await runUntilSettled(stackId);
    expect(await upgradeOps(stackId)).toEqual(["failed"]);
    expect(await stackRow(stackId)).toMatchObject({ templateVersionId: v1 });
    expect(await versionsOf(stackId)).toEqual(["mail_password:1", "session_key:1"]);

    // The other tab confirms its review with a value: the plan hash is the same, but the review asked for a value the
    // application has now, so it is stale. The page reviews again instead of showing a field it can never send without.
    const before = await h.counts();
    const stale = await upgrade(stackId, {
      templateVersionId: v2,
      planHash: otherTab.body.data.planHash as string,
      secrets: [{ parameterKey: "mail_password", value: "typed in the other tab" }],
    });
    expect(stale.status, stale.raw).toBe(400);
    expect(stale.body.error.details).toEqual([expect.objectContaining({ field: "planHash", reason: "plan_changed" })]);
    // A generated value the application has keeps the answer of a key that does not exist.
    const hidden = await upgrade(stackId, { templateVersionId: v2, planHash, secrets: [{ parameterKey: "session_key", value: "typed by hand 4e" }] });
    expectRefusal(hidden, 400, { field: "secrets.session_key", reason: "STACK_PARAMETER_INVALID" });
    expect(await h.counts()).toEqual(before);
    expect(await valueOf(stackId, "mail_password")).toBe(MAIL_PASSWORD);

    const again = await plan(stackId, v2);
    expect(again.status, again.raw).toBe(200);
    expect(again.body.data.newSecrets).toEqual([]);
    expect(again.body.data.planHash).toBe(planHash);
    const retried = await upgrade(stackId, { templateVersionId: v2, planHash });
    expect(retried.status, retried.raw).toBe(202);
    expect(await versionsOf(stackId)).toEqual(["mail_password:1", "session_key:1"]);
    expect(await audits("app.stack.secret.rotate", stackId)).toHaveLength(1);
    await runUntilSettled(stackId);
    expect(await upgradeOps(stackId)).toEqual(["failed", "succeeded"]);
    expect(envOf(stackId, "worker")).toContain(`MAIL_PASSWORD=${MAIL_PASSWORD}`);
  }, 120_000);

  describe("a private value kept after an upgrade taken back (issue #193)", () => {
    const REPLACED = "Replaced mail password 3c9d";
    const secrets = (stackId: string) => `${stacks()}/${stackId}/secrets`;
    const save = (stackId: string, parameterKey: string, value: string, token = h.a.token, base = secrets(stackId)) =>
      h.call(token, "POST", base, { parameterKey, value });
    const detailOf = (stackId: string) => h.call(h.a.token, "GET", `${stacks()}/${stackId}`);
    const rotations = async (stackId: string) =>
      (await audits("app.stack.secret.rotate", stackId))
        .map((row) => `${String((row.details as Json).parameterKey)}:${String((row.details as Json).version)}`)
        .sort();

    /** Version 1 runs; the upgrade to version 2 was taken back before create and the application keeps the mail password it was given. */
    async function takenBack(name: string, first = JOB_V1): Promise<{ stackId: string; v1: string; v2: string; planHash: string }> {
      const made = await installed(name, JOB_V2, first);
      const reviewed = await plan(made.stackId, made.v2);
      const planHash = reviewed.body.data.planHash as string;
      sim.appStacks.failNextAppStackStep("pull", "pull_failed");
      const failed = await upgrade(made.stackId, {
        templateVersionId: made.v2,
        planHash,
        secrets: [{ parameterKey: "mail_password", value: MAIL_PASSWORD }],
      });
      expect(failed.status, failed.raw).toBe(202);
      await runUntilSettled(made.stackId);
      expect(await stackRow(made.stackId)).toMatchObject({ templateVersionId: made.v1 });
      expect(await versionsOf(made.stackId)).toEqual(["mail_password:1", "session_key:1"]);
      return { ...made, planHash };
    }

    it("the kept value is replaced as the next version, and the next review of the upgrade pins it", async () => {
      capture();
      const { stackId, v2, planHash } = await takenBack("job-kept");
      const replaced = await save(stackId, "mail_password", REPLACED);
      expect(replaced.status, replaced.raw).toBe(200);
      expect(replaced.body.data).toEqual({ key: "mail_password", isSet: true, version: 2, setAt: expect.any(String) });
      expect(await versionsOf(stackId)).toEqual(["mail_password:1", "mail_password:2", "session_key:1"]);
      expect(await valueOf(stackId, "mail_password", 2)).toBe(REPLACED);
      expect(await valueOf(stackId, "mail_password", 1)).toBe(MAIL_PASSWORD);
      // The audit row of any save: the key and the version, never the value.
      expect(await rotations(stackId)).toEqual(["mail_password:1", "mail_password:2"]);

      // The review the customer had pins version 1: it is stale now, and the next one pins version 2 by itself.
      const stale = await upgrade(stackId, { templateVersionId: v2, planHash });
      expectRefusal(stale, 400, { field: "planHash", reason: "plan_changed" });
      const again = await plan(stackId, v2);
      expect(again.status, again.raw).toBe(200);
      expect(again.body.data.newSecrets).toEqual([]);
      expect(again.body.data.planHash).not.toBe(planHash);
      const queued = await upgrade(stackId, { templateVersionId: v2, planHash: again.body.data.planHash as string });
      expect(queued.status, queued.raw).toBe(202);
      await runUntilSettled(stackId);
      expect(await upgradeOps(stackId)).toEqual(["failed", "succeeded"]);
      expect(await versionsOf(stackId)).toEqual(["mail_password:1", "mail_password:2", "session_key:1"]);
      expect(envOf(stackId, "worker")).toContain(`MAIL_PASSWORD=${REPLACED}`);
      expect(envOf(stackId, "worker")).not.toContain(`MAIL_PASSWORD=${MAIL_PASSWORD}`);
      for (const text of [replaced.raw, again.raw, queued.raw, (await detailOf(stackId)).raw, printed.join("\n"), json(await audits("app.stack.secret.rotate", stackId))]) {
        expectNoValue(text, REPLACED, "an answer, an audit row or the console");
      }
      for (const row of await secretRows(stackId)) expectNoValue(json(row), REPLACED, "an app_stack_secrets row");
    }, 120_000);

    it("the page lists the kept value for the update, without its value, and lists nothing for an application that kept none", async () => {
      const { stackId } = await takenBack("job-kept-page");
      const listed = await detailOf(stackId);
      expect(listed.status, listed.raw).toBe(200);
      const offered = listed.body.data.upgrade as { versionNumber: number };
      expect(listed.body.data.secretParameters).toEqual([
        { key: "mail_password", label: "Mail password", required: true, isSet: true, version: 1, setAt: expect.any(String), forUpgradeVersion: offered.versionNumber },
      ]);
      expectNoValue(listed.raw, MAIL_PASSWORD, "the detail");
      expect(listed.raw).not.toContain("session_key");
      const replaced = await save(stackId, "mail_password", REPLACED);
      expect(replaced.status, replaced.raw).toBe(200);
      expect((await detailOf(stackId)).body.data.secretParameters).toEqual([
        { key: "mail_password", label: "Mail password", required: true, isSet: true, version: 2, setAt: expect.any(String), forUpgradeVersion: offered.versionNumber },
      ]);

      // No upgrade was ever tried: version 2 is offered, it asks for its required value, and the page lists no private value.
      const fresh = await installed("job-nothing-kept");
      const untouched = await detailOf(fresh.stackId);
      expect(untouched.body.data.upgrade).toMatchObject({ templateVersionId: fresh.v2 });
      expect(untouched.body.data.secretParameters).toEqual([]);
    }, 120_000);

    it("a key with no stored value, a generated key, an unknown key and another customer's application are refused as before, and store nothing", async () => {
      const { stackId } = await takenBack("job-kept-refused");
      const before = await h.counts();
      for (const key of ["api_token", "session_key", "no_such_key"]) {
        const refused = await save(stackId, key, "typed by hand 4e1d");
        expectRefusal(refused, 400, { field: "parameterKey", reason: "STACK_PARAMETER_INVALID" });
      }
      const stranger = await save(stackId, "mail_password", REPLACED, h.b.token, `/v1/organizations/${h.b.orgId}/app-stacks/${stackId}/secrets`);
      expect(stranger.status, stranger.raw).toBe(404);
      expect(await h.counts()).toEqual(before);
      expect(await versionsOf(stackId)).toEqual(["mail_password:1", "session_key:1"]);
    }, 120_000);

    it("a kept key the offered version no longer has is refused as before, and the page lists no row for it", async () => {
      const { stackId } = await takenBack("job-kept-dropped");
      const { templateId } = await stackRow(stackId);
      // The default version is now one with the token only: the mail password is a key of no version on offer.
      const added = await h.call(h.adminToken, "POST", `/v1/admin/app-templates/${templateId}/versions`, { source: JOB_V1_TOKEN, makeDefault: true });
      expect(added.status, added.raw).toBe(201);
      const before = await h.counts();
      const refused = await save(stackId, "mail_password", REPLACED);
      expectRefusal(refused, 400, { field: "parameterKey", reason: "STACK_PARAMETER_INVALID" });
      expect(await h.counts()).toEqual(before);
      const listed = await detailOf(stackId);
      expect(listed.body.data.secretParameters).toEqual([]);
    }, 120_000);

    it("the page lists a kept value only when the route would accept the key: an offered version that no longer passes today's checks lists none", async () => {
      const { stackId } = await takenBack("job-kept-invalid");
      const { templateId } = await stackRow(stackId);
      const added = await h.call(h.adminToken, "POST", `/v1/admin/app-templates/${templateId}/versions`, { source: JOB_V3_FIRST_FORMAT, makeDefault: true });
      expect(added.status, added.raw).toBe(201);
      const v3 = added.body.data.versionId as string;
      const keptRows = async () => ((await detailOf(stackId)).body.data.secretParameters as Json[]).map((row) => `${String(row.key)}:${String(row.forUpgradeVersion)}`);
      expect(await keptRows()).toEqual(["mail_password:3"]);
      // The stored spec of version 3 still declares the mail password, but its source fails the checks of today: no image is allowed.
      const kept = allowlist.splice(0);
      try {
        const listed = await detailOf(stackId);
        expect(listed.status, listed.raw).toBe(200);
        // Nothing else on the page changes: the update is still offered.
        expect(listed.body.data.upgrade).toMatchObject({ templateVersionId: v3, versionNumber: 3 });
        expect(listed.body.data.secretParameters).toEqual([]);
      } finally {
        allowlist.push(...kept);
      }
      expect(await keptRows()).toEqual(["mail_password:3"]);
    }, 120_000);

    it("with only the offered version failing today's checks, the page lists no kept value and the route refuses the key, yet takes the installed version's own", async () => {
      // Installed: version 1 in the extended format, which does not depend on the list of images and declares the token.
      const { stackId } = await takenBack("job-kept-offered-invalid", JOB_V1_TOKEN);
      const { templateId } = await stackRow(stackId);
      const added = await h.call(h.adminToken, "POST", `/v1/admin/app-templates/${templateId}/versions`, { source: JOB_V3_FIRST_FORMAT, makeDefault: true });
      expect(added.status, added.raw).toBe(201);
      const v3 = added.body.data.versionId as string;
      const listedKeys = async () => ((await detailOf(stackId)).body.data.secretParameters as Json[]).map((row) => `${String(row.key)}:${String(row.forUpgradeVersion)}`);
      expect(await listedKeys()).toEqual(["api_token:undefined", "mail_password:3"]);
      // The offered version is in the first format, which needs its image on the list: with the list empty it fails, the installed one passes.
      const kept = allowlist.splice(0);
      try {
        const listed = await detailOf(stackId);
        expect(listed.status, listed.raw).toBe(200);
        expect(listed.body.data.upgrade).toMatchObject({ templateVersionId: v3, versionNumber: 3 });
        // The installed version's own value is listed as ever; the kept value of the offered version is not.
        expect(await listedKeys()).toEqual(["api_token:undefined"]);

        const before = await h.counts();
        const refused = await save(stackId, "mail_password", REPLACED);
        expectRefusal(refused, 400, { field: "parameterKey", reason: "STACK_PARAMETER_INVALID" });
        expect(await h.counts()).toEqual(before);
        expect(await versionsOf(stackId)).toEqual(["mail_password:1", "session_key:1"]);

        // Not everything is refused: a value of the installed version goes through in the same state.
        const accepted = await save(stackId, "api_token", "typed for the installed version 8b2e");
        expect(accepted.status, accepted.raw).toBe(200);
        expect(accepted.body.data).toEqual({ key: "api_token", isSet: true, version: 1, setAt: expect.any(String) });
        expect(await versionsOf(stackId)).toEqual(["api_token:1", "mail_password:1", "session_key:1"]);
      } finally {
        allowlist.push(...kept);
      }
      // The refusal came from the offered version: once it passes again, the same key is taken as the next version.
      const again = await save(stackId, "mail_password", REPLACED);
      expect(again.status, again.raw).toBe(200);
      expect(again.body.data).toMatchObject({ key: "mail_password", version: 2 });
    }, 120_000);
  });

  it("an optional value the application has had since before the review is not needed, however often it is reviewed again", async () => {
    const { stackId, v2 } = await installed("job-optional", JOB_V2, JOB_V1_TOKEN);
    const set = await h.call(h.a.token, "POST", `${stacks()}/${stackId}/secrets`, { parameterKey: "api_token", value: "token set long before" });
    expect(set.status, set.raw).toBe(200);
    const before = await h.counts();
    const mail = { parameterKey: "mail_password", value: MAIL_PASSWORD };
    const token = { parameterKey: "api_token", value: "token sent with the update" };
    // No review could have asked for it: a review again would change nothing, so the answer is not plan_changed.
    for (const secrets of [[mail, token], [token], [mail, token]]) {
      const diff = await plan(stackId, v2);
      expect(diff.body.data.newSecrets).toEqual([{ key: "mail_password", label: "Mail password" }]);
      const res = await upgrade(stackId, { templateVersionId: v2, planHash: diff.body.data.planHash as string, secrets });
      expect(res.status, res.raw).toBe(400);
      expect(res.body.error.details).toEqual([expect.objectContaining({ field: "secrets.api_token", reason: "secret_not_needed" })]);
    }
    expect(await h.counts()).toEqual(before);
    expect(await versionsOf(stackId)).toEqual(["api_token:1"]);
    expect(await valueOf(stackId, "api_token")).toBe("token set long before");

    const diff = await plan(stackId, v2);
    const queued = await upgrade(stackId, { templateVersionId: v2, planHash: diff.body.data.planHash as string, secrets: [mail] });
    expect(queued.status, queued.raw).toBe(202);
    expect(await versionsOf(stackId)).toEqual(["api_token:1", "mail_password:1", "session_key:1"]);
  }, 120_000);

  it("a value stored after the review is refused inside the transaction: nothing is written, and the same key works once reviewed again", async () => {
    const { stackId, v2 } = await installed("job-race");
    const diff = await plan(stackId, v2);
    const planHash = diff.body.data.planHash as string;
    const key = randomUUID();
    const db = h.dbClient.db;
    const transaction = db.transaction.bind(db);
    let inside: unknown;
    // Another request stores the value after this one read the stack and before its transaction.
    vi.spyOn(db, "transaction").mockImplementationOnce(async (work, config) => {
      await insertGeneratedAppStackSecrets(db, {
        organizationId: h.a.orgId,
        stackId,
        masterKey: APP_TEST_MASTER_KEY,
        values: [{ parameterKey: "mail_password", value: "stored meanwhile" }],
        generated: false,
      });
      return transaction(work, config).catch((error: unknown) => {
        inside = error;
        throw error;
      });
    });
    const refused = await upgrade(stackId, { templateVersionId: v2, planHash, secrets: [{ parameterKey: "mail_password", value: MAIL_PASSWORD }] }, key);
    expect(refused.status, refused.raw).toBe(400);
    expect(refused.body.error.details).toEqual([expect.objectContaining({ field: "planHash", reason: "plan_changed" })]);
    expect(inside).toBeDefined();
    // Only the other request's row: no generated key, no operation, no audit row.
    expect(await versionsOf(stackId)).toEqual(["mail_password:1"]);
    expect(await valueOf(stackId, "mail_password")).toBe("stored meanwhile");
    expect(await upgradeOps(stackId)).toEqual([]);
    expect(await audits("app.stack.upgrade", stackId)).toHaveLength(0);
    expect(await audits("app.stack.secret.rotate", stackId)).toHaveLength(0);
    expectNoValue(refused.raw, MAIL_PASSWORD, "the refusal");

    // The page reviews again, which asks for nothing now, and sends the same Idempotency-Key.
    const again = await plan(stackId, v2);
    expect(again.body.data.newSecrets).toEqual([]);
    const retried = await upgrade(stackId, { templateVersionId: v2, planHash: again.body.data.planHash as string }, key);
    expect(retried.status, retried.raw).toBe(202);
    expect(await versionsOf(stackId)).toEqual(["mail_password:1", "session_key:1"]);
    await runUntilSettled(stackId);
    expect(await upgradeOps(stackId)).toEqual(["succeeded"]);
    expect(envOf(stackId, "worker")).toContain("MAIL_PASSWORD=stored meanwhile");
  }, 120_000);

  it("a value delivered as a file is bounded by the bytes the store keeps, refused next to its field before anything is written", async () => {
    const { stackId, v2 } = await installed("job-file", JOB_V2_FILE);
    const diff = await plan(stackId, v2);
    expect(diff.body.data.newSecrets).toEqual([{ key: "mail_password", label: "Mail password" }]);
    const planHash = diff.body.data.planHash as string;
    const withValue = (value: string) => upgrade(stackId, { templateVersionId: v2, planHash, secrets: [{ parameterKey: "mail_password", value }] });
    // 12 289 characters, within the request's limit; 24 578 UTF-8 bytes, over the 24 576 the store keeps.
    const over = "é".repeat(12_289);
    const before = await h.counts();
    // The detail says which bound, so the page does not name the number of characters of the other one.
    expectRefusal(await withValue(over), 400, { field: "secrets.mail_password", reason: "value_too_long", limit: "store" });
    expect(await h.counts()).toEqual(before);
    expect(await versionsOf(stackId)).toEqual([]);

    const fits = "é".repeat(12_288);
    const queued = await withValue(fits);
    expect(queued.status, queued.raw).toBe(202);
    await runUntilSettled(stackId);
    expect(await valueOf(stackId, "mail_password")).toBe(fits);

    // The private values route answers the same reason, on the field of its body that holds the value.
    const replaced = await h.call(h.a.token, "POST", `${stacks()}/${stackId}/secrets`, { parameterKey: "mail_password", value: over });
    expectRefusal(replaced, 400, { field: "value", reason: "value_too_long", limit: "store" });
    expect(await versionsOf(stackId)).toEqual(["mail_password:1", "session_key:1"]);
  }, 120_000);

  it("a rollback and a redeploy take no private value", async () => {
    const { stackId, v2 } = await installed("job-back");
    const diff = await plan(stackId, v2);
    const queued = await upgrade(stackId, {
      templateVersionId: v2,
      planHash: diff.body.data.planHash as string,
      secrets: [{ parameterKey: "mail_password", value: MAIL_PASSWORD }],
    });
    expect(queued.status, queued.raw).toBe(202);
    await runUntilSettled(stackId);
    const deploy = await h.call(h.a.token, "POST", `${stacks()}/${stackId}/deploy`, { secrets: [] }, idem());
    expect(deploy.status, deploy.raw).toBe(400);
    const detail = await h.call(h.a.token, "GET", `${stacks()}/${stackId}`);
    const { revisionId } = detail.body.data.rollback as Json;
    const back = await h.call(h.a.token, "POST", `${stacks()}/${stackId}/plan`, { revisionId });
    expect(back.status, back.raw).toBe(200);
    expect(back.body.data.newSecrets).toEqual([]);
    const refused = await h.call(
      h.a.token,
      "POST",
      `${stacks()}/${stackId}/rollback`,
      { revisionId, planHash: back.body.data.planHash, secrets: [] },
      idem(),
    );
    expect(refused.status, refused.raw).toBe(400);
  }, 120_000);
});
