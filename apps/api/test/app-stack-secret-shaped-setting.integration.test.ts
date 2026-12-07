import { randomUUID } from "node:crypto";
import { APP_BUILT_IN_TEMPLATES, APP_IMAGE_ALLOWLIST, type AppImageAllowlistEntry } from "@hosting-panel/contracts";
import { and, appStackParameters, appStackRevisions, appStacks, asc, eq, operations, resourceQuotas } from "@hosting-panel/database";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { OutboxWorkerService } from "../src/runtime/outbox-worker.service.js";
import { APP_TEST_ALLOWLIST, startAppStackHarness, type AppStackHarness } from "./fixtures/app-stack-harness.js";

// Issue #456: a value a customer types into a text setting is held to the shape of a key or a token, as a template's own
// text is: a setting is stored and shown in the clear, a key belongs in a private value. The check is for a value given
// now. A setting an application already stores must still deploy, upgrade and restart (the lesson of issue #135).

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
type Reply = Awaited<ReturnType<AppStackHarness["call"]>>;

/** The worker-storage built-in with a string setting that lands in an environment value of the worker. */
const SOURCE = APP_BUILT_IN_TEMPLATES[1]!.source
  .replace("services:\n", '  - key: greeting\n    label: "Messaggio"\n    type: string\n    default: hello\n    customer: true\nservices:\n')
  .replace("    depends_on:\n      - storage\n", '    depends_on:\n      - storage\n    environment:\n      - name: GREETING\n        value: "${greeting}"\n');
const NEXT_SOURCE = SOURCE.replace('label: "Messaggio"', 'label: "Messaggio del cliente"');
/** A template that reads the address of the application: a way back and a new address compile its plan again (ADR-0036 8.13). */
const DIGEST = `sha256:${"a".repeat(64)}`;
const ADDRESS_SOURCE = `x-hp-stack:
  schemaVersion: 2
  name: Address Reader
  category: productivity
  description: One component that reads the address of the application and a greeting.
x-hp-parameters:
  - key: greeting
    label: "Messaggio"
    type: string
    default: hello
    customer: true
services:
  app:
    image: registry.example.invalid/demo/app:1.2.3@${DIGEST}
    environment:
      - name: SITE_URL
        value: "\${HP_APP_URL}"
      - name: GREETING
        value: "\${greeting}"
    expose:
      - 8080
    healthcheck:
      kind: tcp
      port: 8080
      intervalSeconds: 15
      timeoutSeconds: 3
    deploy:
      resources:
        limits:
          cpus: "0.5"
          memory: 256M
x-hp-ingress:
  - service: app
    port: 8080
    protocol: http
`;
const CLEAN = "hello";
const KEY = `sk-${"a1".repeat(12)}`;
const OTHER_KEY = `ghp_${"a1B2".repeat(8)}`;
const REFUSED = { field: "parameters.greeting", reason: "STACK_PARAMETER_INVALID", message: expect.stringMatching(/^PARAM_VALUE_SECRET_LIKE: /) as unknown };
const SHAPES: [string, string][] = [
  ["a private key block", "-----BEGIN OPENSSH PRIVATE KEY-----"],
  ["an AWS access key", "AKIAIOSFODNN7EXAMPLE"],
  ["a GitHub token", OTHER_KEY],
  ["a secret key of a model provider", KEY],
  ["a bearer token", "Bearer abcdefghijklmnop12"],
];

function expectRefusal(res: Reply, status: number, code: string, detail?: Json): void {
  expect(res.status, res.raw).toBe(status);
  expect(res.body.error.code).toBe(code);
  if (detail) expect(res.body.error.details).toContainEqual(expect.objectContaining(detail));
}

describe("a key or a token typed into a text setting of an application (issue #456)", () => {
  let h: AppStackHarness;
  let worker: OutboxWorkerService;
  let templateId: string;
  let versionId: string;
  let addressVersionId: string;
  const allowlist: AppImageAllowlistEntry[] = [...APP_TEST_ALLOWLIST, ...APP_IMAGE_ALLOWLIST];

  beforeAll(async () => {
    h = await startAppStackHarness({ allowlist });
    await h.dbClient.db
      .update(resourceQuotas)
      .set({ maxServices: 1000, maxCpuMilli: 1_000_000, maxMemoryBytes: String(2 ** 50) })
      .where(eq(resourceQuotas.organizationId, h.a.orgId));
    ({ templateId, versionId } = await h.publish(SOURCE));
    addressVersionId = (await h.publish(ADDRESS_SOURCE, `address-reader-${randomUUID().slice(0, 8)}`)).versionId;
    worker = h.app.nestApp.get(OutboxWorkerService);
  }, 120_000);

  afterAll(async () => {
    await h?.close();
  });

  const stacks = (tail = "") => `/v1/organizations/${h.a.orgId}/app-stacks${tail}`;
  const get = (path: string) => h.call(h.a.token, "GET", stacks(path));
  const post = (path: string, body: Json) => h.call(h.a.token, "POST", stacks(path), body, { "Idempotency-Key": randomUUID() });
  const stackRow = async (stackId: string) => (await h.dbClient.db.select().from(appStacks).where(eq(appStacks.id, stackId)))[0]!;
  const revisions = (stackId: string) =>
    h.dbClient.db.select().from(appStackRevisions).where(eq(appStackRevisions.stackId, stackId)).orderBy(asc(appStackRevisions.revisionNumber));
  const greeting = (value: string): Json[] => [{ key: "greeting", value }];
  const install = (deploy: boolean, value: string, version = versionId) =>
    post("", { templateVersionId: version, name: `app-${randomUUID().slice(0, 8)}`, deploy, parameters: greeting(value) });

  async function untilRunning(stackId: string): Promise<void> {
    for (let round = 0; round < 10 && (await stackRow(stackId)).status !== "running"; round += 1) await worker.processPendingOnce();
    expect((await stackRow(stackId)).status).toBe("running");
  }

  /** Runs the queued work until no operation of the stack is open. */
  async function settle(stackId: string): Promise<void> {
    for (let round = 0; round < 12; round += 1) {
      await worker.processPendingOnce();
      const open = (await h.dbClient.db.select().from(operations).where(eq(operations.resourceId, stackId))).filter((o) =>
        ["queued", "running", "processing"].includes(o.status),
      );
      if (open.length === 0) return;
    }
    throw new Error("the operations never settled");
  }

  /** An installed application that runs, with the setting "hello". */
  async function installed(version = versionId): Promise<string> {
    const res = await install(true, CLEAN, version);
    expect(res.status, res.raw).toBe(202);
    const stackId = res.body.data.stackId as string;
    await untilRunning(stackId);
    return stackId;
  }

  /** The setting is stored as a release before the rule left it: the rows are written under the rule of that day. */
  async function storedKey(stackId: string, value = KEY): Promise<void> {
    await h.dbClient.db
      .update(appStackParameters)
      .set({ publicValue: value })
      .where(and(eq(appStackParameters.stackId, stackId), eq(appStackParameters.parameterKey, "greeting")));
  }

  describe("a value that is given now", () => {
    it.each(SHAPES)("refuses %s at install, as a draft and as a deploy, on the setting, and writes nothing", async (_name, value) => {
      const before = await h.counts();
      for (const deploy of [false, true]) {
        const res = await install(deploy, value);
        expectRefusal(res, 400, "VALIDATION_ERROR", REFUSED);
        // The answer names the setting and never repeats what was typed.
        expect(res.raw).not.toContain(value);
      }
      expect(await h.counts()).toEqual(before);
    });

    it("refuses it in a deploy and in the review of a deploy of a running application, and writes nothing", async () => {
      const stackId = await installed();
      const before = await h.counts();
      expectRefusal(await post(`/${stackId}/deploy`, { parameters: greeting(KEY) }), 400, "VALIDATION_ERROR", REFUSED);
      expectRefusal(await post(`/${stackId}/plan`, { parameters: greeting(KEY) }), 400, "VALIDATION_ERROR", REFUSED);
      expect(await h.counts()).toEqual(before);
      expect(await stackRow(stackId)).toMatchObject({ status: "running" });
    });

    it("accepts ordinary text that only looks a little like one (a task name, a sentence that starts with Basic)", async () => {
      for (const value of [`task-${"abc123".repeat(5)}`, "Basic well-known-hyphenated-compound-word."]) {
        const res = await install(false, value);
        expect(res.status, res.raw).toBe(201);
      }
    });
  });

  describe("an application that stores a setting with the shape of a key", () => {
    it("shows its page, and reviews a deploy that keeps the value, sent again or not", async () => {
      const stackId = await installed();
      await storedKey(stackId);

      const page = await get(`/${stackId}`);
      expect(page.status, page.raw).toBe(200);
      for (const body of [{}, { parameters: greeting(KEY) }]) {
        const review = await post(`/${stackId}/plan`, body);
        expect(review.status, review.raw).toBe(200);
        expect(review.body.data).toMatchObject({ newRevision: true });
      }
    });

    it("deploys: the value it stores goes into the new revision, whether the deploy sends it again or not", async () => {
      const stackId = await installed();
      await storedKey(stackId);

      const queued = await post(`/${stackId}/deploy`, {});
      expect(queued.status, queued.raw).toBe(202);
      await untilRunning(stackId);
      const sent = await post(`/${stackId}/deploy`, { parameters: greeting(KEY) });
      expect(sent.status, sent.raw).toBe(202);
      await untilRunning(stackId);
      const [, second] = await revisions(stackId);
      expect(second).toBeDefined();
      expect(second!.parameters).toEqual(greeting(KEY));
      expect(JSON.stringify(second!.plan)).toContain(KEY);
    });

    it("still refuses another value of that shape, which is a value given now", async () => {
      const stackId = await installed();
      await storedKey(stackId);
      const before = await h.counts();
      expectRefusal(await post(`/${stackId}/deploy`, { parameters: greeting(OTHER_KEY) }), 400, "VALIDATION_ERROR", REFUSED);
      expectRefusal(await post(`/${stackId}/plan`, { parameters: greeting(`${KEY}x`) }), 400, "VALIDATION_ERROR", REFUSED);
      expect(await h.counts()).toEqual(before);
    });

    it("lets the person replace it with an ordinary value", async () => {
      const stackId = await installed();
      await storedKey(stackId);
      const queued = await post(`/${stackId}/deploy`, { parameters: greeting("welcome") });
      expect(queued.status, queued.raw).toBe(202);
      await untilRunning(stackId);
      const page = await get(`/${stackId}`);
      expect(page.body.data.parameters).toContainEqual(expect.objectContaining({ key: "greeting", value: "welcome" }));
    });

    it("restarts", async () => {
      const stackId = await installed();
      await storedKey(stackId);
      const res = await post(`/${stackId}/restart`, {});
      expect(res.status, res.raw).toBe(202);
      await untilRunning(stackId);
    });

    // A template that reads the address of the application compiles its plan again for a way back and for a new address,
    // from the parameters it stores: those paths take the stored value too (issue #456).
    it.each([
      ["a template that does not read the address", () => versionId],
      ["a template that reads the address", () => addressVersionId],
    ])("goes back to a revision that holds the value, and offers it as the way back: %s", async (_name, version) => {
      const stackId = await installed(version());
      await storedKey(stackId);
      // Revision 2 runs with the stored value, revision 3 with an ordinary one.
      for (const body of [{}, { parameters: greeting("welcome") }]) {
        expect((await post(`/${stackId}/deploy`, body)).status).toBe(202);
        await settle(stackId);
      }
      const [, rev2, rev3] = await revisions(stackId);
      expect(rev3).toBeDefined();
      expect(rev2!.parameters).toEqual(greeting(KEY));
      expect((await get(`/${stackId}`)).body.data.rollback).toMatchObject({ revisionId: rev2!.id });

      const review = await post(`/${stackId}/plan`, { revisionId: rev2!.id });
      expect(review.status, review.raw).toBe(200);
      const back = await post(`/${stackId}/rollback`, { revisionId: rev2!.id, planHash: review.body.data.planHash as string });
      expect(back.status, back.raw).toBe(202);
      await settle(stackId);
      expect((await stackRow(stackId)).status).toBe("running");
      expect((await get(`/${stackId}`)).body.data.parameters).toContainEqual(expect.objectContaining({ key: "greeting", value: KEY }));
    });

    it("follows the address of the application when it gets one, with the value it stores", async () => {
      const stackId = await installed(addressVersionId);
      await storedKey(stackId);
      const added = await h.call(h.a.token, "POST", stacks(`/${stackId}/domains`), { hostname: "greet.reader.test", componentKey: "app", port: 8080 });
      expect(added.status, added.raw).toBe(201);
      await settle(stackId);
      const all = await revisions(stackId);
      expect(all).toHaveLength(2);
      expect(all[1]!.parameters).toEqual(greeting(KEY));
      expect(JSON.stringify(all[1]!.plan)).toContain("https://greet.reader.test");
      expect((await stackRow(stackId)).status).toBe("running");
    });

    it("upgrades to a newer version, with or without the setting sent again", async () => {
      const stackId = await installed();
      await storedKey(stackId);
      const added = await h.call(h.adminToken, "POST", `/v1/admin/app-templates/${templateId}/versions`, { source: NEXT_SOURCE, makeDefault: true });
      expect(added.status, added.raw).toBe(201);
      const next = added.body.data.versionId as string;

      for (const parameters of [undefined, greeting(KEY)]) {
        const review = await post(`/${stackId}/plan`, { templateVersionId: next, ...(parameters ? { parameters } : {}) });
        expect(review.status, review.raw).toBe(200);
      }
      const review = await post(`/${stackId}/plan`, { templateVersionId: next });
      const upgraded = await post(`/${stackId}/upgrade`, { templateVersionId: next, planHash: review.body.data.planHash as string });
      expect(upgraded.status, upgraded.raw).toBe(202);
      await untilRunning(stackId);
      const [, second] = await revisions(stackId);
      expect(second!.parameters).toEqual(greeting(KEY));
    });
  });
});
