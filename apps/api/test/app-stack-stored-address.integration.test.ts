import { randomUUID } from "node:crypto";
import { APP_BUILT_IN_TEMPLATES, APP_IMAGE_ALLOWLIST, type AppImageAllowlistEntry } from "@hosting-panel/contracts";
import {
  appStackRevisions,
  appStacks,
  appStackTaskRuns,
  appStackTaskSchedules,
  appTemplateVersions,
  asc,
  eq,
  resourceQuotas,
  sql,
} from "@hosting-panel/database";
import { computeAppTemplateSpecHash } from "@hosting-panel/hosting-domain";
import { validateAppTemplateSource } from "@hosting-panel/policy-engine";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AppStackTaskSchedulerService } from "../src/app-stacks/app-stack-task-scheduler.service.js";
import { OutboxWorkerService } from "../src/runtime/outbox-worker.service.js";
import { APP_TEST_ALLOWLIST, startAppStackHarness, type AppStackHarness } from "./fixtures/app-stack-harness.js";

// Issue #110, ADR-0036 section 8.4: an address whose user holds an "@" and a password is refused from now on, in a
// default and in a task command. A version a release before this rule accepted is stored with it. The application
// installed from that version is shown with the reading it was stored under: the page of the application, every
// plan, the health of a draft and the figures of the template stay readable, while every door that decides
// (install, redeploy, the way back, a private value, the tasks) stays shut on today's check.

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
type Reply = Awaited<ReturnType<AppStackHarness["call"]>>;

/** The rule before this change (issue #110): the address below was accepted. */
const OLD_RULE = /:\/\/[^/\s:@]*:[^/\s@]+@/;
const ADDRESS = "smtp://me@example.org:password@mail:587";
const PLACEHOLDER = "https://alerts.example.org/hook";
const PLAIN = APP_BUILT_IN_TEMPLATES[1]!.source;
const HOUR = 3_600_000;

/** The same template twice: the address sits in a default of a parameter, or in the command of a task. */
const SOURCES = {
  "a string default": PLAIN.replace(
    "services:\n",
    `  - key: alert_address\n    label: "Indirizzo degli avvisi"\n    type: string\n    default: "${PLACEHOLDER}"\n    customer: true\nservices:\n`,
  ),
  "a task command": `${PLAIN.trimEnd()}\nx-hp-tasks:\n  - key: ping\n    label: Controlla l'archivio\n    service: storage\n    command: ["valkey-cli", "-u", "${PLACEHOLDER}", "PING"]\n`,
} as const;
/** What a customer changes in a redeploy, for each. */
const CHANGES = {
  "a string default": { key: "alert_address", value: "https://alerts.example.org/other" },
  "a task command": { key: "worker_interval_seconds", value: 45 },
} as const;

function expectRefusal(res: Reply, status: number, code: string, detail?: Json): void {
  expect(res.status, res.raw).toBe(status);
  expect(res.body.error.code).toBe(code);
  if (detail) expect(res.body.error.details).toContainEqual(expect.objectContaining(detail));
}

describe("an application installed from a version whose address the rule now refuses (issue #110)", () => {
  let h: AppStackHarness;
  let worker: OutboxWorkerService;
  let scheduler: AppStackTaskSchedulerService;
  const allowlist: AppImageAllowlistEntry[] = [...APP_TEST_ALLOWLIST, ...APP_IMAGE_ALLOWLIST];

  beforeAll(async () => {
    h = await startAppStackHarness({ allowlist });
    await h.dbClient.db
      .update(resourceQuotas)
      .set({ maxServices: 1000, maxCpuMilli: 1_000_000, maxMemoryBytes: String(2 ** 50) })
      .where(eq(resourceQuotas.organizationId, h.a.orgId));
    worker = h.app.nestApp.get(OutboxWorkerService);
    scheduler = h.app.nestApp.get(AppStackTaskSchedulerService);
  }, 120_000);

  afterAll(async () => {
    await h?.close();
  });

  const stacks = (tail = "") => `/v1/organizations/${h.a.orgId}/app-stacks${tail}`;
  const idem = () => ({ "Idempotency-Key": randomUUID() });
  const get = (path: string) => h.call(h.a.token, "GET", stacks(path));
  const post = (path: string, body: Json) => h.call(h.a.token, "POST", stacks(path), body, idem());
  const stackRow = async (stackId: string) => (await h.dbClient.db.select().from(appStacks).where(eq(appStacks.id, stackId)))[0]!;
  const revisions = (stackId: string) =>
    h.dbClient.db.select().from(appStackRevisions).where(eq(appStackRevisions.stackId, stackId)).orderBy(asc(appStackRevisions.revisionNumber));

  async function create(versionId: string, deploy: boolean, parameters: Json[] = []): Promise<string> {
    const res = await post("", { templateVersionId: versionId, name: `app-${randomUUID().slice(0, 8)}`, deploy, parameters });
    expect(res.status, res.raw).toBe(deploy ? 202 : 201);
    const stackId = res.body.data.stackId as string;
    if (deploy) {
      for (let round = 0; round < 10 && (await stackRow(stackId)).status !== "running"; round += 1) await worker.processPendingOnce();
      expect((await stackRow(stackId)).status).toBe("running");
    }
    return stackId;
  }

  /**
   * A stored version never changes, and today's validator will not make this one: the row is put in the state a
   * release before the rule left it in, the address in the source and in the compiled form, and the trigger that keeps
   * versions immutable is off for that one write only.
   */
  async function storedBefore(versionId: string): Promise<{ source: string }> {
    const db = h.dbClient.db;
    const [row] = await db.select().from(appTemplateVersions).where(eq(appTemplateVersions.id, versionId));
    const source = row!.source.replaceAll(PLACEHOLDER, ADDRESS);
    const spec = JSON.parse(JSON.stringify(row!.compiledSchema).replaceAll(PLACEHOLDER, ADDRESS)) as Record<string, unknown>;
    expect(source).not.toBe(row!.source);
    expect(JSON.stringify(spec)).toContain(ADDRESS);
    await db.execute(sql`ALTER TABLE app_template_versions DISABLE TRIGGER trg_prevent_app_template_versions_mutation`);
    try {
      await db
        .update(appTemplateVersions)
        .set({ source, compiledSchema: spec, specHash: computeAppTemplateSpecHash(spec as never) })
        .where(eq(appTemplateVersions.id, versionId));
    } finally {
      await db.execute(sql`ALTER TABLE app_template_versions ENABLE TRIGGER trg_prevent_app_template_versions_mutation`);
    }
    return { source };
  }

  describe.each(Object.entries(SOURCES) as [keyof typeof SOURCES, string][])("%s", (kind, source) => {
    const newer = source.replace("memory: 32M", "memory: 48M");
    const given = kind === "a string default" ? [{ key: "alert_address", value: PLACEHOLDER }] : [];
    // First template: a newer version follows the stored one, so that an upgrade is offered.
    let upgradable: { templateId: string; versionId: string; newerId: string };
    let deployed: string;
    let draft: string;
    // Second template: the stored version is the only one and the default; its application also has a schedule.
    let only: { templateId: string; versionId: string };
    let installed: string;
    let storedSource: string;

    beforeAll(async () => {
      const first = await h.publish(source);
      const second = await h.publish(source);
      // The applications are installed while the version is valid, as they were; then the row becomes what it was.
      deployed = await create(first.versionId, true, given);
      draft = await create(first.versionId, false, given);
      installed = await create(second.versionId, true, given);
      // A version added later is the one to install now: the one the applications run is offered as an upgrade.
      const added = await h.call(h.adminToken, "POST", `/v1/admin/app-templates/${first.templateId}/versions`, { source: newer, makeDefault: true });
      expect(added.status, added.raw).toBe(201);
      if (kind === "a task command") {
        const scheduled = await h.call(h.a.token, "PUT", stacks(`/${installed}/tasks/ping/schedule`), { frequency: "hourly" });
        expect(scheduled.status, scheduled.raw).toBe(200);
      }
      upgradable = { ...first, newerId: added.body.data.versionId as string };
      only = second;
      await storedBefore(upgradable.versionId);
      storedSource = (await storedBefore(only.versionId)).source;
    }, 240_000);

    it("is a version a release before the rule stored: it passed then, and today's check refuses it", () => {
      expect(OLD_RULE.test(ADDRESS)).toBe(false);
      expect(validateAppTemplateSource(source).ok).toBe(true);
      expect(validateAppTemplateSource(storedSource).ok).toBe(false);
    });

    it("shows the page of the installed application, and the page of a draft that was never deployed", async () => {
      const page = await get(`/${deployed}`);
      expect(page.status, page.raw).toBe(200);
      expect(page.body.data.components.map((c: Json) => c.key)).toEqual(["storage", "worker"]);
      // The newer version that follows it is offered as an upgrade.
      expect(page.body.data.upgrade).toEqual({ templateVersionId: upgradable.newerId, versionNumber: 2 });
      const unfinished = await get(`/${draft}`);
      expect(unfinished.status, unfinished.raw).toBe(200);
      // A draft has no plan: its components, figures and labels are the ones of the stored spec.
      expect(unfinished.body.data).toMatchObject({ cpuMilli: 600, components: [{ key: "storage" }, { key: "worker" }] });
      if (kind === "a string default") {
        expect(unfinished.body.data.parameters).toEqual([{ key: "alert_address", label: "Indirizzo degli avvisi", value: PLACEHOLDER }]);
      }
    });

    it("answers the health of a draft from the stored spec, and the one of an installed application from its plan", async () => {
      const unfinished = await get(`/${draft}/components/storage/health`);
      expect(unfinished.status, unfinished.raw).toBe(200);
      expect(unfinished.body.data).toEqual({ componentKey: "storage", health: "unknown", observedAt: null, stale: true, source: "tcp" });
      const running = await get(`/${deployed}/components/storage/health`);
      expect(running.status, running.raw).toBe(200);
    });

    it("gives the administrator the figures of a template whose default version is the stored one", async () => {
      const list = await h.call(h.adminToken, "GET", "/v1/admin/app-templates");
      expect(list.status, list.raw).toBe(200);
      const row = (list.body.data as Json[]).find((t) => t.id === only.templateId);
      expect(row).toMatchObject({ defaultVersionId: only.versionId, installations: 1, componentCount: 2, hasIngress: false, hasVolumes: true });
      const page = await h.call(h.adminToken, "GET", `/v1/admin/app-templates/${only.templateId}`);
      expect(page.status, page.raw).toBe(200);
      expect(page.body.data).toMatchObject({ componentCount: 2, hasVolumes: true });
    });

    it("plans the upgrade of the installed application to a new valid version, and the upgrade goes through", async () => {
      const toNewer = { templateVersionId: upgradable.newerId };
      const before = await h.counts();
      const diff = await post(`/${deployed}/plan`, toNewer);
      expect(diff.status, diff.raw).toBe(200);
      expect(diff.body.data).toMatchObject({ fromVersionNumber: 1, toTemplateVersionId: upgradable.newerId, toVersionNumber: 2, newRevision: true });
      expect(diff.body.data.planHash).toMatch(/^[0-9a-f]{64}$/);
      expect(await h.counts()).toEqual(before);
      expect(((await post(`/${deployed}/plan`, toNewer)).body.data as Json).planHash).toBe(diff.body.data.planHash);

      const upgraded = await post(`/${deployed}/upgrade`, { ...toNewer, planHash: diff.body.data.planHash });
      expect(upgraded.status, upgraded.raw).toBe(202);
      expect((await revisions(deployed)).map((r) => r.templateVersionId)).toEqual([upgradable.versionId, upgradable.newerId]);
    });

    it("keeps the doors that decide shut: no install, no redeploy with or without a change, no way back, no private value, nothing written", async () => {
      const before = await h.counts();
      const stale = { reason: "STACK_TEMPLATE_INVALID" };
      expectRefusal(await post("", { templateVersionId: only.versionId, name: "again", deploy: false, parameters: [] }), 400, "VALIDATION_ERROR", stale);
      // A redeploy compiles the source of the installed version again, whatever it changes.
      expectRefusal(await post(`/${installed}/deploy`, {}), 400, "VALIDATION_ERROR", stale);
      expectRefusal(await post(`/${installed}/deploy`, { parameters: [CHANGES[kind]] }), 400, "VALIDATION_ERROR", stale);
      expectRefusal(await post(`/${installed}/plan`, {}), 400, "VALIDATION_ERROR", stale);
      // A way back to a revision of the stored version plans that version's source again (the upgrade above left it earlier
      // than the current one, so it is not "the current version").
      const [oldest, current] = await revisions(deployed);
      expect(current, "the upgrade above made a second revision").toBeDefined();
      expect(oldest!.templateVersionId).toBe(upgradable.versionId);
      expectRefusal(await post(`/${deployed}/plan`, { revisionId: oldest!.id }), 400, "VALIDATION_ERROR", stale);
      // A private value is written under the rule of the installed version's source, as it is today.
      expectRefusal(await post(`/${installed}/secrets`, { parameterKey: "alert_token", value: "a-private-value-long-enough-0123456789" }), 400, "VALIDATION_ERROR", stale);
      expect(await h.counts()).toEqual(before);
      // What needs no template runs from the plan that was approved.
      expect((await post(`/${installed}/restart`, {})).status).toBe(202);
      for (let round = 0; round < 10 && (await stackRow(installed)).status !== "running"; round += 1) await worker.processPendingOnce();
      expect((await stackRow(installed)).status).toBe("running");
    });

    if (kind === "a task command") {
      it("has no task any more: none is listed or run, and the schedule passes in silence, once each hour", async () => {
        const listed = await get(`/${installed}/tasks`);
        expect(listed.status, listed.raw).toBe(200);
        expect(listed.body.data).toEqual({ tasks: [], run: { allowed: true, reason: null } });
        expect((await post(`/${installed}/tasks/ping/runs`, {})).status).toBe(404);

        const [schedule] = await h.dbClient.db.select().from(appStackTaskSchedules).where(eq(appStackTaskSchedules.stackId, installed));
        expect(schedule).toMatchObject({ taskKey: "ping", servedSlotAt: null });
        // The first hour after the change the database stamped, not one read later from this process's clock.
        const slot = (Math.floor(schedule!.changedAt.getTime() / HOUR) + 1) * HOUR;
        const none = { queued: 0, refused: 0, skipped: 0 };
        expect(await scheduler.tick(new Date(slot + 60_000))).toEqual(none);
        expect((await h.dbClient.db.select().from(appStackTaskSchedules).where(eq(appStackTaskSchedules.stackId, installed)))[0]!.servedSlotAt).toEqual(
          new Date(slot),
        );
        // The time was closed: the next pass of the same hour does nothing, and the next hour closes its own time.
        expect(await scheduler.tick(new Date(slot + 120_000))).toEqual(none);
        expect(await scheduler.tick(new Date(slot + HOUR + 60_000))).toEqual(none);
        expect((await h.dbClient.db.select().from(appStackTaskSchedules).where(eq(appStackTaskSchedules.stackId, installed)))[0]!.servedSlotAt).toEqual(
          new Date(slot + HOUR),
        );
        expect(await h.dbClient.db.select().from(appStackTaskRuns).where(eq(appStackTaskRuns.stackId, installed))).toEqual([]);
      });
    }
  });
});
