import { randomUUID } from "node:crypto";
import { APP_BUILT_IN_TEMPLATES, APP_IMAGE_ALLOWLIST, type AppImageAllowlistEntry } from "@hosting-panel/contracts";
import {
  and,
  appStackComponents,
  appStackDeployments,
  appStackParameters,
  appStackRevisions,
  appStacks,
  appTemplateVersions,
  asc,
  eq,
  resourceQuotas,
  sql,
} from "@hosting-panel/database";
import { computeAppStackPlanHash } from "@hosting-panel/hosting-domain";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { OutboxWorkerService } from "../src/runtime/outbox-worker.service.js";
import { APP_TEST_ALLOWLIST, startAppStackHarness, type AppStackHarness } from "./fixtures/app-stack-harness.js";

// Issue #135, ADR-0041: the mark a clean-up of the platform looks for ("HP_TASK_RUN=" and "HP_TERMINAL_SESSION=") is
// refused in every value of an application from the day the rule was written, but a setting stored before that day may
// hold one, and so may the plan that was made from it. The page of that application, its health and a redeploy with a
// new value must still work (they only show the plan, or compare it with the new one); the doors that run the
// application or reach the executor (a start, a restart, the way back to that revision) stay shut on today's rule.

// The sources the template check was asked about, to count how often a page read runs it (issue #271).
const checked = vi.hoisted(() => ({ sources: [] as string[] }));
vi.mock("@hosting-panel/policy-engine", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@hosting-panel/policy-engine")>();
  return {
    ...actual,
    validateAppTemplateSource: (...args: Parameters<typeof actual.validateAppTemplateSource>) => {
      checked.sources.push(args[0]);
      return actual.validateAppTemplateSource(...args);
    },
  };
});

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
type Reply = Awaited<ReturnType<AppStackHarness["call"]>>;

/** The worker-storage built-in with a string setting that lands in an environment value of the worker. */
const SOURCE = APP_BUILT_IN_TEMPLATES[1]!.source
  .replace("services:\n", '  - key: greeting\n    label: "Messaggio"\n    type: string\n    default: hello\n    customer: true\nservices:\n')
  .replace("    depends_on:\n      - storage\n", '    depends_on:\n      - storage\n    environment:\n      - name: GREETING\n        value: "${greeting}"\n');
const CLEAN = "hello";
const NEW_VALUE = "welcome";
const MARKS = ["HP_TASK_RUN=srun_1", "HP_TERMINAL_SESSION=term_1"] as const;
const REFUSED_SETTING = { field: "parameters.greeting", reason: "STACK_PARAMETER_INVALID" };
/** A version stored before the address rule grew: an environment value that holds credentials in an address, which today's template check refuses. */
const REFUSED_SOURCE = SOURCE.replace('value: "${greeting}"', 'value: "smtp://me@example.org:password@mail:587"');
const TEMPLATE_INVALID = { field: "templateVersionId", reason: "STACK_TEMPLATE_INVALID" };

function expectRefusal(res: Reply, status: number, code: string, detail?: Json): void {
  expect(res.status, res.raw).toBe(status);
  expect(res.body.error.code).toBe(code);
  if (detail) expect(res.body.error.details).toContainEqual(expect.objectContaining(detail));
}

describe("an application whose stored setting holds the mark of a platform feature (issue #135)", () => {
  let h: AppStackHarness;
  let worker: OutboxWorkerService;
  let versionId: string;
  const allowlist: AppImageAllowlistEntry[] = [...APP_TEST_ALLOWLIST, ...APP_IMAGE_ALLOWLIST];

  beforeAll(async () => {
    h = await startAppStackHarness({ allowlist });
    await h.dbClient.db
      .update(resourceQuotas)
      .set({ maxServices: 1000, maxCpuMilli: 1_000_000, maxMemoryBytes: String(2 ** 50) })
      .where(eq(resourceQuotas.organizationId, h.a.orgId));
    versionId = (await h.publish(SOURCE)).versionId;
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

  async function untilRunning(stackId: string): Promise<void> {
    for (let round = 0; round < 10 && (await stackRow(stackId)).status !== "running"; round += 1) await worker.processPendingOnce();
    expect((await stackRow(stackId)).status).toBe("running");
  }

  /** An installed application that runs, with the setting "hello". */
  async function installed(): Promise<string> {
    const res = await post("", { templateVersionId: versionId, name: `app-${randomUUID().slice(0, 8)}`, deploy: true, parameters: greeting(CLEAN) });
    expect(res.status, res.raw).toBe(202);
    const stackId = res.body.data.stackId as string;
    await untilRunning(stackId);
    return stackId;
  }

  /**
   * A stored revision never changes, and the rule that refuses the mark came after this one was stored: the revision is
   * put in the state a release before the rule left it in (the mark in the value of the worker, the plan hash made
   * again from it), and the trigger that keeps revisions immutable is off for that one write only. `setting`: the
   * stored setting of the application holds it too, as it does when the customer typed it. `was`: the value the
   * revision was made with.
   */
  async function storedWithMark(stackId: string, revisionId: string, mark: string, setting: boolean, was = CLEAN): Promise<void> {
    const db = h.dbClient.db;
    const [row] = await db.select().from(appStackRevisions).where(eq(appStackRevisions.id, revisionId));
    const value = `${was} ${mark}`;
    const plan = structuredClone(row!.plan) as Json;
    const component = (plan.components as Json[]).find((c) => c.key === "worker")!;
    expect(component.environment).toEqual([{ name: "GREETING", value: was }]);
    component.environment = [{ name: "GREETING", value }];
    plan.planHash = computeAppStackPlanHash(plan as never);
    const parameters = (row!.parameters as Json[]).map((entry) => (entry.key === "greeting" ? { ...entry, value } : entry));
    expect(parameters).toEqual([{ key: "greeting", value }]);
    await db.execute(sql`ALTER TABLE app_stack_revisions DISABLE TRIGGER trg_prevent_app_stack_revisions_mutation`);
    try {
      await db
        .update(appStackRevisions)
        .set({ plan, planHash: plan.planHash as string, parameters: parameters as never })
        .where(eq(appStackRevisions.id, revisionId));
    } finally {
      await db.execute(sql`ALTER TABLE app_stack_revisions ENABLE TRIGGER trg_prevent_app_stack_revisions_mutation`);
    }
    if (setting) {
      await db
        .update(appStackParameters)
        .set({ publicValue: value })
        .where(and(eq(appStackParameters.stackId, stackId), eq(appStackParameters.parameterKey, "greeting")));
    }
  }

  describe.each(MARKS)("the stored setting holds %s", (mark) => {
    it("shows the page of the application, its health, the preview of a deploy with a new value and the list", async () => {
      const stackId = await installed();
      const [rev1] = await revisions(stackId);
      await storedWithMark(stackId, rev1!.id, mark, true);

      const page = await get(`/${stackId}`);
      expect(page.status, page.raw).toBe(200);
      expect(page.body.data.status).toBe("running");
      expect(page.body.data.components.map((c: Json) => c.key)).toEqual(["storage", "worker"]);
      // What the page shows of what is stored: the setting as the customer typed it (so that they know which value to
      // replace), never the environment of a component: a component is its key, its links and its figures.
      expect(page.body.data.parameters).toContainEqual(expect.objectContaining({ key: "greeting", value: `${CLEAN} ${mark}` }));
      expect(JSON.stringify(page.body.data.components)).not.toMatch(/HP_|GREETING/);

      const health = await get(`/${stackId}/components/worker/health`);
      expect(health.status, health.raw).toBe(200);
      expect(health.body.data.componentKey).toBe("worker");

      const before = await h.counts();
      const preview = await post(`/${stackId}/plan`, { parameters: greeting(NEW_VALUE) });
      expect(preview.status, preview.raw).toBe(200);
      expect(preview.body.data).toMatchObject({ fromRevisionId: rev1!.id, newRevision: true });
      expect(preview.body.data.components).toContainEqual(expect.objectContaining({ key: "worker", change: "updated" }));
      // A preview names the settings that change and never returns a value of one, nor a value of an environment.
      expect(preview.raw).not.toContain("HP_");
      expect(await h.counts()).toEqual(before);

      const list = await get("");
      expect(list.status, list.raw).toBe(200);
      expect((list.body.data as Json[]).map((s) => s.id)).toContain(stackId);
    });

    it("shows the same status on the list as on the page when a component is unhealthy (issue #247)", async () => {
      const stackId = await installed();
      const [rev1] = await revisions(stackId);
      await storedWithMark(stackId, rev1!.id, mark, true);
      // A fresh reading says the worker is down. Every component of this application is essential (it has no address).
      await h.dbClient.db
        .update(appStackComponents)
        .set({ health: "unhealthy", healthObservedAt: new Date() })
        .where(and(eq(appStackComponents.stackId, stackId), eq(appStackComponents.componentKey, "worker")));

      const page = await get(`/${stackId}`);
      expect(page.status, page.raw).toBe(200);
      expect(page.body.data.status).toBe("failed");
      const list = await get("");
      expect(list.status, list.raw).toBe(200);
      // The list reads the plan as the page does: a mark in the plan hides neither the failure nor the health of the application.
      expect((list.body.data as Json[]).find((s) => s.id === stackId)?.status).toBe("failed");
    });

    it("refuses a deploy that keeps the stored value, on the setting, and replaces it with a deploy that gives a new one", async () => {
      const stackId = await installed();
      const [rev1] = await revisions(stackId);
      await storedWithMark(stackId, rev1!.id, mark, true);

      const before = await h.counts();
      expectRefusal(await post(`/${stackId}/deploy`, {}), 400, "VALIDATION_ERROR", REFUSED_SETTING);
      expectRefusal(await post(`/${stackId}/plan`, {}), 400, "VALIDATION_ERROR", REFUSED_SETTING);
      expectRefusal(await post(`/${stackId}/deploy`, { parameters: greeting(`${CLEAN} ${mark}`) }), 400, "VALIDATION_ERROR", REFUSED_SETTING);
      expect(await h.counts()).toEqual(before);

      const queued = await post(`/${stackId}/deploy`, { parameters: greeting(NEW_VALUE) });
      expect(queued.status, queued.raw).toBe(202);
      await untilRunning(stackId);
      const [first, second] = await revisions(stackId);
      expect(first!.id).toBe(rev1!.id);
      expect(second).toBeDefined();
      expect(JSON.stringify(second!.plan)).toContain(NEW_VALUE);
      expect(JSON.stringify(second!.plan)).not.toContain("HP_");
      expect(await stackRow(stackId)).toMatchObject({ desiredRevisionId: second!.id, appliedRevisionId: second!.id });
      const page = await get(`/${stackId}`);
      expect(page.status, page.raw).toBe(200);
      expect(page.body.data.parameters).toContainEqual(expect.objectContaining({ key: "greeting", value: NEW_VALUE }));
    });

    it("keeps a start shut: the plan that would run holds a mark, so the runtime answers STACK_TEMPLATE_INVALID and starts nothing", async () => {
      const stackId = await installed();
      const [rev1] = await revisions(stackId);
      await storedWithMark(stackId, rev1!.id, mark, true);
      await h.dbClient.db.update(appStacks).set({ status: "stopped" }).where(eq(appStacks.id, stackId));

      const started = await post(`/${stackId}/start`, {});
      expect(started.status, started.raw).toBe(202);
      for (let round = 0; round < 6; round += 1) await worker.processPendingOnce();
      const [deployment] = await h.dbClient.db
        .select()
        .from(appStackDeployments)
        .where(and(eq(appStackDeployments.stackId, stackId), eq(appStackDeployments.operationId, started.body.data.operationId as string)));
      expect(deployment).toMatchObject({ status: "failed", problem: "STACK_TEMPLATE_INVALID" });
      expect((await stackRow(stackId)).status).not.toBe("running");
    });

    it("answers a way back to that revision with a named refusal on the revision, not with a damaged application", async () => {
      const stackId = await installed();
      const [rev1] = await revisions(stackId);
      // A way back needs another revision to be the current one: a deploy with a new value makes revision 2.
      expect((await post(`/${stackId}/deploy`, { parameters: greeting(NEW_VALUE) })).status).toBe(202);
      await untilRunning(stackId);
      // Before the mark is there, the way back is planned, and the page offers it.
      const allowed = await post(`/${stackId}/plan`, { revisionId: rev1!.id });
      expect(allowed.status, allowed.raw).toBe(200);
      expect((await get(`/${stackId}`)).body.data.rollback).toMatchObject({ revisionId: rev1!.id });

      await storedWithMark(stackId, rev1!.id, mark, false);
      // The page no longer offers a button that the review would refuse (issue #246): no earlier revision is left to offer.
      const page = await get(`/${stackId}`);
      expect(page.status, page.raw).toBe(200);
      expect(page.body.data.rollback).toBeNull();
      const before = await h.counts();
      const refused = { field: "revisionId", reason: "revision_unusable" };
      expectRefusal(await post(`/${stackId}/plan`, { revisionId: rev1!.id }), 400, "VALIDATION_ERROR", refused);
      const [marked] = await revisions(stackId);
      expectRefusal(await post(`/${stackId}/rollback`, { revisionId: rev1!.id, planHash: marked!.planHash }), 400, "VALIDATION_ERROR", refused);
      expect(await h.counts()).toEqual(before);
      // The current revision is clean and its page opens.
      expect((await get(`/${stackId}`)).status).toBe(200);
    });

    it("offers the newest earlier revision that the way back accepts, skipping the marked one (issue #246)", async () => {
      const stackId = await installed();
      const [rev1] = await revisions(stackId);
      // Revision 2 runs with another value, revision 3 is the current one.
      for (const value of [NEW_VALUE, `${NEW_VALUE}-again`]) {
        expect((await post(`/${stackId}/deploy`, { parameters: greeting(value) })).status).toBe(202);
        await untilRunning(stackId);
      }
      const [, rev2, rev3] = await revisions(stackId);
      expect(rev3).toBeDefined();
      expect((await get(`/${stackId}`)).body.data.rollback).toMatchObject({ revisionId: rev2!.id });

      await storedWithMark(stackId, rev2!.id, mark, false, NEW_VALUE);

      const page = await get(`/${stackId}`);
      expect(page.status, page.raw).toBe(200);
      expect(page.body.data.rollback).toMatchObject({ revisionId: rev1!.id, revisionNumber: 1 });
      // The offer is one the way back takes.
      expect((await post(`/${stackId}/plan`, { revisionId: rev1!.id })).status).toBe(200);
    });
  });

  it("does not offer a way back to a revision whose image the allowlist no longer accepts (issue #246)", async () => {
    const stackId = await installed();
    const [rev1] = await revisions(stackId);
    expect((await post(`/${stackId}/deploy`, { parameters: greeting(NEW_VALUE) })).status).toBe(202);
    await untilRunning(stackId);
    expect((await get(`/${stackId}`)).body.data.rollback).toMatchObject({ revisionId: rev1!.id });

    // The repository stays listed but must now run as another user: the way back refuses the revision's software.
    const row = allowlist.findIndex((entry) => entry.repository === "valkey/valkey");
    expect(row).toBeGreaterThanOrEqual(0);
    const saved = [...allowlist];
    try {
      allowlist[row] = { ...allowlist[row]!, runAsUser: "1000:1000" };
      const refused = await post(`/${stackId}/plan`, { revisionId: rev1!.id });
      expectRefusal(refused, 400, "VALIDATION_ERROR", { field: "revisionId", reason: "STACK_IMAGE_NOT_ALLOWED" });
      expect((await get(`/${stackId}`)).body.data.rollback).toBeNull();
    } finally {
      allowlist.splice(0, allowlist.length, ...saved);
    }
  });

  // Issue #271: the page offers a way back only when the review accepts it, and the review also checks the template
  // version of the revision with today's rules, which a version stored before a rule grew may no longer pass.
  describe("the way back the page offers is one the review accepts", () => {
    let storedVersions = 1;

    /**
     * A stored template version never changes, and the rule that refuses this one came after it was stored: the version is
     * stored as a release before the rule left it (a copy of the clean one whose source holds credentials in an address),
     * and the revision is pointed at it with the trigger that keeps revisions immutable off for that one write.
     */
    async function ranFromRefusedVersion(revisionId: string): Promise<void> {
      const db = h.dbClient.db;
      const [clean] = await db.select().from(appTemplateVersions).where(eq(appTemplateVersions.id, versionId));
      storedVersions += 1;
      const refusedId = `atv_${randomUUID().replaceAll("-", "").slice(0, 24)}`;
      await db.insert(appTemplateVersions).values({ ...clean!, id: refusedId, versionNumber: storedVersions, source: REFUSED_SOURCE });
      await db.execute(sql`ALTER TABLE app_stack_revisions DISABLE TRIGGER trg_prevent_app_stack_revisions_mutation`);
      try {
        await db.update(appStackRevisions).set({ templateVersionId: refusedId }).where(eq(appStackRevisions.id, revisionId));
      } finally {
        await db.execute(sql`ALTER TABLE app_stack_revisions ENABLE TRIGGER trg_prevent_app_stack_revisions_mutation`);
      }
    }

    const wayBack = async (stackId: string): Promise<Json | null> => {
      const page = await get(`/${stackId}`);
      expect(page.status, page.raw).toBe(200);
      return page.body.data.rollback as Json | null;
    };
    async function deployedWith(stackId: string, value: string): Promise<void> {
      expect((await post(`/${stackId}/deploy`, { parameters: greeting(value) })).status).toBe(202);
      await untilRunning(stackId);
    }
    /** Revisions 1 (clean version), 2 (the refused version, once pointed at it) and 3 (current), all of which ran. */
    async function threeRevisions(): Promise<{ stackId: string; first: string; second: string }> {
      const stackId = await installed();
      await deployedWith(stackId, NEW_VALUE);
      await deployedWith(stackId, "welcome again");
      const [first, second, third] = await revisions(stackId);
      expect(third).toBeDefined();
      return { stackId, first: first!.id, second: second!.id };
    }

    it("offers no way back when the only earlier revision ran from a version today's checks refuse", async () => {
      const stackId = await installed();
      const [first] = await revisions(stackId);
      await deployedWith(stackId, NEW_VALUE);
      // A clean earlier revision is offered, with the number of its version.
      expect(await wayBack(stackId)).toEqual({ revisionId: first!.id, revisionNumber: 1, templateVersionNumber: 1 });

      await ranFromRefusedVersion(first!.id);
      // The review refuses that revision for its version, so the page does not offer it.
      expectRefusal(await post(`/${stackId}/plan`, { revisionId: first!.id }), 400, "VALIDATION_ERROR", TEMPLATE_INVALID);
      expect(await wayBack(stackId)).toBeNull();
    });

    it("offers the older revision the review accepts, not the newer one it refuses", async () => {
      const { stackId, first, second } = await threeRevisions();
      await ranFromRefusedVersion(second);

      expect(await wayBack(stackId)).toEqual({ revisionId: first, revisionNumber: 1, templateVersionNumber: 1 });
      // What the page offers the review accepts, and what it passed over the review refuses.
      expect((await post(`/${stackId}/plan`, { revisionId: first })).status).toBe(200);
      expectRefusal(await post(`/${stackId}/plan`, { revisionId: second }), 400, "VALIDATION_ERROR", TEMPLATE_INVALID);
    });

    it("runs the template check once for a version, however many times the page is read", async () => {
      const { stackId, second } = await threeRevisions();
      await ranFromRefusedVersion(second);

      const runs = () => checked.sources.filter((source) => source === REFUSED_SOURCE).length;
      const before = runs();
      expect((await get(`/${stackId}`)).status).toBe(200);
      expect(runs() - before).toBe(1);
      for (let read = 0; read < 3; read += 1) expect((await get(`/${stackId}`)).status).toBe(200);
      expect(runs() - before).toBe(1);
    });
  });
});
