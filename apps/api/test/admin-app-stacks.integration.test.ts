import { randomUUID } from "node:crypto";
import {
  APP_BUILT_IN_TEMPLATES,
  APP_IMAGE_ALLOWLIST,
  AdminAppStackRecreateAcceptedDtoSchema,
  PLATFORM_OPS_ORG_ID,
  isTerminalOperationStatus,
} from "@hosting-panel/contracts";
import {
  and,
  appStackComponents,
  appStackDeployments,
  appStackDomains,
  appStackRevisions,
  appStacks,
  auditEvents,
  eq,
  hostAllocations,
  operations,
  organizations,
  outboxEvents,
  resourceQuotas,
  sql,
} from "@hosting-panel/database";
import { computeAppStackPlanHash } from "@hosting-panel/hosting-domain";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { OutboxWorkerService } from "../src/runtime/outbox-worker.service.js";
import { APP_TEST_ALLOWLIST, startAppStackHarness, type AppStackHarness, type HarnessCustomer } from "./fixtures/app-stack-harness.js";

const ROUTE = "/v1/admin/app-stacks";
const ROW_KEYS = [
  "id",
  "name",
  "organizationName",
  "templateId",
  "templateName",
  "versionNumber",
  "status",
  "primaryHostname",
  "olderSettings",
  "hostId",
  "hostHostname",
  "nodePoolId",
  "faultDomainName",
];

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

async function deniedRows(h: AppStackHarness, userId: string): Promise<number> {
  const rows = await h.dbClient.db.select().from(auditEvents).where(eq(auditEvents.actorId, userId));
  return rows.filter((row) => (row.details as Json | null)?.outcome === "denied").length;
}

/** Inserts live (or deleted) stacks of `customer` on the published template, straight into the table. */
async function stacks(
  h: AppStackHarness,
  ids: { templateId: string; versionId: string },
  customer: HarnessCustomer,
  rows: readonly { id: string; name: string; deletedAt?: Date }[],
): Promise<void> {
  const [allocation] = await h.dbClient.db.select().from(hostAllocations).where(eq(hostAllocations.organizationId, customer.orgId));
  await h.dbClient.db.insert(appStacks).values(
    rows.map((row) => ({
      id: row.id,
      organizationId: customer.orgId,
      hostAllocationId: allocation!.id,
      templateId: ids.templateId,
      templateVersionId: ids.versionId,
      name: row.name,
      status: row.deletedAt ? ("deleted" as const) : ("running" as const),
      deletedAt: row.deletedAt ?? null,
    })),
  );
}

/** `primary` flags the row as the primary address; `createdAt` fixes its age (every row of one insert shares the instant otherwise). */
type DomainRow = readonly [hostname: string, status: "pending" | "active", options?: { readonly primary?: boolean; readonly createdAt?: Date }];

async function domains(h: AppStackHarness, customer: HarnessCustomer, stackId: string, list: readonly DomainRow[]) {
  await h.dbClient.db.insert(appStackComponents).values({ stackId, organizationId: customer.orgId, componentKey: "web" });
  await h.dbClient.db.insert(appStackDomains).values(
    list.map(([hostname, status, options], i) => ({
      id: `sdom_${stackId}_${String(i)}`,
      stackId,
      organizationId: customer.orgId,
      componentKey: "web",
      internalPort: 8080,
      hostname,
      status,
      isPrimary: options?.primary ?? false,
      ...(options?.createdAt ? { createdAt: options.createdAt } : {}),
    })),
  );
}

describe("GET /v1/admin/app-stacks", () => {
  let h: AppStackHarness;

  beforeEach(async () => {
    h = await startAppStackHarness();
  });

  afterEach(async () => {
    await h.close();
  });

  it("lists every customer's live stacks by customer, name and id, without deleted ones and without writing", async () => {
    const ids = await h.publish();
    await stacks(h, ids, h.a, [
      { id: "stk_a2", name: "Wiki" },
      { id: "stk_a1", name: "Notes" },
    ]);
    await stacks(h, ids, h.b, [
      { id: "stk_b1", name: "Shop" },
      { id: "stk_b2", name: "Gone", deletedAt: new Date() },
    ]);
    const row = (id: string, name: string, organizationName: string, hostHostname: string) => ({
      id,
      name,
      organizationName,
      templateId: ids.templateId,
      templateName: "Notes Demo",
      versionNumber: 1,
      status: "running",
      primaryHostname: null,
      olderSettings: false,
      hostId: expect.any(String),
      hostHostname,
      nodePoolId: null,
      faultDomainName: null,
    });

    const before = await h.counts();
    const res = await h.call(h.adminToken, "GET", ROUTE);
    expect(res.status, res.raw).toBe(200);
    expect(res.body.data).toEqual({
      truncated: false,
      stacks: [
        row("stk_b1", "Shop", "Bar Luigi", "host-b.test"),
        row("stk_a1", "Notes", "Hotel Mario", "panel.test"),
        row("stk_a2", "Wiki", "Hotel Mario", "panel.test"),
      ],
    });
    for (const stack of res.body.data.stacks as Json[]) expect(Object.keys(stack).sort()).toEqual([...ROW_KEYS].sort());
    expect(await h.counts()).toEqual(before);

    await h.dbClient.db.update(organizations).set({ name: "Hotel Mario" }).where(eq(organizations.id, h.b.orgId));
    await stacks(h, ids, h.b, [{ id: "stk_b0", name: "Notes" }]);
    const tied = await h.call(h.adminToken, "GET", ROUTE);
    expect((tied.body.data.stacks as Json[]).map((s) => s.id)).toEqual(["stk_a1", "stk_b0", "stk_b1", "stk_a2"]);
  });

  it("#130: shows the status the customer's page shows, here and in the usage of the template", async () => {
    const ids = await h.publish();
    const created = await h.call(h.a.token, "POST", `/v1/organizations/${h.a.orgId}/app-stacks`, { templateVersionId: ids.versionId, name: "shown", deploy: false }, { "Idempotency-Key": "key-shown" });
    expect(created.status, created.raw).toBe(201);
    const stackId = created.body.data.stackId as string;
    // Its first revision, queued by a deploy that no runtime processes here: the plan of what "runs" below.
    const secret = await h.call(h.a.token, "POST", `/v1/organizations/${h.a.orgId}/app-stacks/${stackId}/secrets`, { parameterKey: "app_secret", value: "first-value" });
    expect(secret.status, secret.raw).toBe(200);
    const deploy = await h.call(h.a.token, "POST", `/v1/organizations/${h.a.orgId}/app-stacks/${stackId}/deploy`, {}, { "Idempotency-Key": "deploy-shown" });
    expect(deploy.status, deploy.raw).toBe(202);
    const [row] = await h.dbClient.db.select().from(appStacks).where(eq(appStacks.id, stackId));
    await h.dbClient.db.update(appStacks).set({ status: "running", appliedRevisionId: row!.desiredRevisionId }).where(eq(appStacks.id, stackId));

    const cases: readonly { readings: Record<string, [string, number]>; shown: string }[] = [
      { readings: { app: ["healthy", 30_000], cache: ["healthy", 30_000] }, shown: "running" },
      { readings: { app: ["stopped", 30_000], cache: ["healthy", 30_000] }, shown: "failed" },
      { readings: { app: ["healthy", 10 * 60_000], cache: ["healthy", 30_000] }, shown: "unknown" },
    ];
    for (const { readings, shown } of cases) {
      for (const [componentKey, [health, ageMs]] of Object.entries(readings)) {
        await h.dbClient.db
          .update(appStackComponents)
          .set({ health: health as "healthy", healthObservedAt: new Date(Date.now() - ageMs) })
          .where(and(eq(appStackComponents.stackId, stackId), eq(appStackComponents.componentKey, componentKey)));
      }
      const detail = await h.call(h.adminToken, "GET", `${ROUTE}/${stackId}`);
      expect(detail.status, detail.raw).toBe(200);
      expect(detail.body.data.status, JSON.stringify(readings)).toBe(shown);
      const list = await h.call(h.adminToken, "GET", ROUTE);
      expect(list.status, list.raw).toBe(200);
      const [listed] = list.body.data.stacks as Json[];
      expect(Object.keys(listed!).sort()).toEqual([...ROW_KEYS].sort());
      expect(listed!.status, JSON.stringify(readings)).toBe(shown);
      const usage = await h.call(h.adminToken, "GET", `/v1/admin/app-templates/${ids.templateId}/usage`);
      expect(usage.status, usage.raw).toBe(200);
      expect((usage.body.data.stacks as Json[])[0]!.status, JSON.stringify(readings)).toBe(shown);
    }
  });

  it("#247: shows the failure of an application whose stored plan holds the mark of a platform feature, in the list and in the usage as on the page", async () => {
    const ids = await h.publish();
    const created = await h.call(h.a.token, "POST", `/v1/organizations/${h.a.orgId}/app-stacks`, { templateVersionId: ids.versionId, name: "marked", deploy: false }, { "Idempotency-Key": "key-marked" });
    expect(created.status, created.raw).toBe(201);
    const stackId = created.body.data.stackId as string;
    const secret = await h.call(h.a.token, "POST", `/v1/organizations/${h.a.orgId}/app-stacks/${stackId}/secrets`, { parameterKey: "app_secret", value: "first-value" });
    expect(secret.status, secret.raw).toBe(200);
    const deploy = await h.call(h.a.token, "POST", `/v1/organizations/${h.a.orgId}/app-stacks/${stackId}/deploy`, {}, { "Idempotency-Key": "deploy-marked" });
    expect(deploy.status, deploy.raw).toBe(202);
    const [row] = await h.dbClient.db.select().from(appStacks).where(eq(appStacks.id, stackId));
    await h.dbClient.db.update(appStacks).set({ status: "running", appliedRevisionId: row!.desiredRevisionId }).where(eq(appStacks.id, stackId));
    // The plan was stored before the rule that refuses the mark (issue #135): the mark is in a value of `app`. A stored
    // revision never changes, so the trigger that keeps it so is off for this one write only.
    const [revision] = await h.dbClient.db.select().from(appStackRevisions).where(eq(appStackRevisions.id, row!.desiredRevisionId!));
    const plan = structuredClone(revision!.plan) as Json;
    const app = (plan.components as Json[]).find((c) => c.key === "app")!;
    app.environment = [...(app.environment as Json[]), { name: "NOTE", value: "hello HP_TASK_RUN=srun_1" }];
    plan.planHash = computeAppStackPlanHash(plan as never);
    await h.dbClient.db.execute(sql`ALTER TABLE app_stack_revisions DISABLE TRIGGER trg_prevent_app_stack_revisions_mutation`);
    try {
      await h.dbClient.db.update(appStackRevisions).set({ plan, planHash: plan.planHash as string }).where(eq(appStackRevisions.id, revision!.id));
    } finally {
      await h.dbClient.db.execute(sql`ALTER TABLE app_stack_revisions ENABLE TRIGGER trg_prevent_app_stack_revisions_mutation`);
    }
    // A fresh reading says `app` is down: every component of this application is essential, so it fails.
    for (const [componentKey, health] of [["app", "stopped"], ["cache", "healthy"]] as const) {
      await h.dbClient.db
        .update(appStackComponents)
        .set({ health, healthObservedAt: new Date(Date.now() - 30_000) })
        .where(and(eq(appStackComponents.stackId, stackId), eq(appStackComponents.componentKey, componentKey)));
    }

    const detail = await h.call(h.adminToken, "GET", `${ROUTE}/${stackId}`);
    expect(detail.status, detail.raw).toBe(200);
    expect(detail.body.data.status).toBe("failed");
    const list = await h.call(h.adminToken, "GET", ROUTE);
    expect(list.status, list.raw).toBe(200);
    expect((list.body.data.stacks as Json[])[0]!.status).toBe("failed");
    const usage = await h.call(h.adminToken, "GET", `/v1/admin/app-templates/${ids.templateId}/usage`);
    expect(usage.status, usage.raw).toBe(200);
    expect((usage.body.data.stacks as Json[])[0]!.status).toBe("failed");
  });

  // Issue #46: an application has one primary address, the one its page marks and its template reads, whatever the state of
  // its DNS. Every list and page that names an address names that one.
  it("names the primary address, as the page of the application marks it: in both lists and on the administrator's page", async () => {
    const ids = await h.publish();
    await stacks(h, ids, h.a, [
      { id: "stk_waiting", name: "One" },
      { id: "stk_oldest", name: "Two" },
      { id: "stk_none", name: "Three" },
    ]);
    // The primary still waits for its DNS, and another live address is active: the list used to name the active one.
    await domains(h, h.a, "stk_waiting", [
      ["z-primary.example.test", "pending", { primary: true }],
      ["a-active.example.test", "active"],
    ]);
    // No address is marked: the oldest one is the primary, whatever its name or its state.
    await domains(h, h.a, "stk_oldest", [
      ["a-new.example.test", "active", { createdAt: new Date("2026-02-01T00:00:00Z") }],
      ["z-old.example.test", "pending", { createdAt: new Date("2026-01-01T00:00:00Z") }],
    ]);
    const expected = { stk_waiting: "z-primary.example.test", stk_oldest: "z-old.example.test", stk_none: null };

    const admin = await h.call(h.adminToken, "GET", ROUTE);
    expect(admin.status, admin.raw).toBe(200);
    expect(Object.fromEntries((admin.body.data.stacks as Json[]).map((s) => [s.id, s.primaryHostname]))).toEqual(expected);

    const customer = await h.call(h.a.token, "GET", `/v1/organizations/${h.a.orgId}/app-stacks`);
    expect(customer.status, customer.raw).toBe(200);
    expect(Object.fromEntries((customer.body.data as Json[]).map((s) => [s.id, s.primaryHostname]))).toEqual(expected);

    for (const [id, hostname] of Object.entries(expected)) {
      const page = await h.call(h.adminToken, "GET", `${ROUTE}/${id}`);
      expect(page.status, page.raw).toBe(200);
      expect(page.body.data.primaryHostname, id).toBe(hostname);
    }
    // What the page marks is what the lists name.
    const marked = await h.call(h.a.token, "GET", `/v1/organizations/${h.a.orgId}/app-stacks/stk_waiting/domains`);
    expect(marked.status, marked.raw).toBe(200);
    expect((marked.body.data as Json[]).filter((d) => d.isPrimary).map((d) => d.hostname)).toEqual(["z-primary.example.test"]);
  });

  it("names no address that redirects or is being removed, even one flagged as the primary", async () => {
    const ids = await h.publish();
    await stacks(h, ids, h.a, [{ id: "stk_leaving", name: "One" }]);
    await domains(h, h.a, "stk_leaving", [
      ["a-leaving.example.test", "active", { primary: true }],
      ["b-redirects.example.test", "active"],
      ["c-kept.example.test", "pending"],
    ]);
    await h.dbClient.db.update(appStackDomains).set({ removalRequestedAt: new Date() }).where(eq(appStackDomains.hostname, "a-leaving.example.test"));
    await h.dbClient.db
      .update(appStackDomains)
      .set({ redirectToDomainId: "sdom_stk_leaving_2" })
      .where(eq(appStackDomains.hostname, "b-redirects.example.test"));
    const customer = await h.call(h.a.token, "GET", `/v1/organizations/${h.a.orgId}/app-stacks`);
    expect(customer.status, customer.raw).toBe(200);
    expect((customer.body.data as Json[]).map((s) => s.primaryHostname)).toEqual(["c-kept.example.test"]);
    const admin = await h.call(h.adminToken, "GET", ROUTE);
    expect((admin.body.data.stacks as Json[]).map((s) => s.primaryHostname)).toEqual(["c-kept.example.test"]);
  });

  it("returns at most 200 stacks and says more exist", async () => {
    const ids = await h.publish();
    const n = (i: number) => String(i).padStart(3, "0");
    await stacks(
      h,
      ids,
      h.a,
      Array.from({ length: 201 }, (_, i) => ({ id: `stk_${n(i)}`, name: `s${n(i)}` })),
    );

    const res = await h.call(h.adminToken, "GET", ROUTE);
    expect(res.status, res.raw).toBe(200);
    expect(res.body.data.truncated).toBe(true);
    expect(res.body.data.stacks).toHaveLength(200);
    expect(res.body.data.stacks[199].id).toBe("stk_199");
  });

  describe("#172: the applications that run with settings of an earlier release", () => {
    const setBody = (stackId: string, componentKey: string, bodyCurrent: boolean | null) =>
      h.dbClient.db
        .insert(appStackComponents)
        .values({ stackId, organizationId: stackId.startsWith("stk_b") ? h.b.orgId : h.a.orgId, componentKey, bodyCurrent })
        .onConflictDoUpdate({ target: [appStackComponents.stackId, appStackComponents.componentKey], set: { bodyCurrent } });
    const idsOf = (res: { body: Json }) => (res.body.data.stacks as Json[]).map((s) => s.id);

    it("marks an application when any container of it is older, and lists only those with ?olderSettings=true", async () => {
      const ids = await h.publish();
      await stacks(h, ids, h.a, [
        { id: "stk_a1", name: "Current" },
        { id: "stk_a2", name: "Older" },
        { id: "stk_a3", name: "Unread" },
        { id: "stk_a4", name: "Mixed" },
      ]);
      await stacks(h, ids, h.b, [{ id: "stk_b1", name: "Other" }]);
      await setBody("stk_a1", "web", true);
      await setBody("stk_a2", "web", false);
      await setBody("stk_a3", "web", null);
      await setBody("stk_a4", "web", true);
      await setBody("stk_a4", "db", false);
      await setBody("stk_b1", "web", true);

      const all = await h.call(h.adminToken, "GET", ROUTE);
      expect(all.status, all.raw).toBe(200);
      expect(Object.fromEntries((all.body.data.stacks as Json[]).map((s) => [s.id, s.olderSettings]))).toEqual({
        stk_a1: false,
        stk_a2: true,
        stk_a3: false,
        stk_a4: true,
        stk_b1: false,
      });

      const before = await h.counts();
      const older = await h.call(h.adminToken, "GET", `${ROUTE}?olderSettings=true`);
      expect(older.status, older.raw).toBe(200);
      // In the order of the list: by customer, then name ("Mixed" before "Older").
      expect(idsOf(older)).toEqual(["stk_a4", "stk_a2"]);
      expect(older.body.data.truncated).toBe(false);
      for (const stack of older.body.data.stacks as Json[]) expect(Object.keys(stack).sort()).toEqual([...ROW_KEYS].sort());
      expect(await h.counts()).toEqual(before);

      // The reading that follows a redeploy clears it, and the list follows.
      await setBody("stk_a2", "web", true);
      await setBody("stk_a4", "db", null);
      expect(idsOf(await h.call(h.adminToken, "GET", `${ROUTE}?olderSettings=true`))).toEqual([]);
    });

    it("chooses the older applications before the cap of 200, so one past it is still found", async () => {
      const ids = await h.publish();
      const n = (i: number) => String(i).padStart(3, "0");
      await stacks(
        h,
        ids,
        h.a,
        Array.from({ length: 201 }, (_, i) => ({ id: `stk_${n(i)}`, name: `s${n(i)}` })),
      );
      await setBody("stk_200", "web", false);

      const unfiltered = await h.call(h.adminToken, "GET", ROUTE);
      expect(unfiltered.body.data.truncated).toBe(true);
      expect(idsOf(unfiltered)).not.toContain("stk_200");

      const older = await h.call(h.adminToken, "GET", `${ROUTE}?olderSettings=true`);
      expect(older.status, older.raw).toBe(200);
      expect(idsOf(older)).toEqual(["stk_200"]);
      expect(older.body.data.truncated).toBe(false);
    });

    it("takes false as the whole list, ignores other keys, and refuses any other value of the filter with 400", async () => {
      const ids = await h.publish();
      await stacks(h, ids, h.a, [
        { id: "stk_a1", name: "Current" },
        { id: "stk_a2", name: "Older" },
      ]);
      await setBody("stk_a2", "web", false);

      for (const query of ["olderSettings=false", "older=true", "olderSettings=false&x=y"]) {
        const res = await h.call(h.adminToken, "GET", `${ROUTE}?${query}`);
        expect(res.status, query).toBe(200);
        expect(idsOf(res), query).toEqual(["stk_a1", "stk_a2"]);
      }
      for (const query of ["olderSettings=1", "olderSettings=", "olderSettings=TRUE", "olderSettings=true&olderSettings=false"]) {
        const res = await h.call(h.adminToken, "GET", `${ROUTE}?${query}`);
        expect(res.status, query).toBe(400);
        expect(res.body.error.code).toBe("VALIDATION_ERROR");
      }
    });

    it("says it on the page of one application, the customer's and the administrator's", async () => {
      const ids = await h.publish();
      const created = await h.call(h.a.token, "POST", `/v1/organizations/${h.a.orgId}/app-stacks`, { templateVersionId: ids.versionId, name: "aged", deploy: false }, { "Idempotency-Key": "key-aged" });
      expect(created.status, created.raw).toBe(201);
      const stackId = created.body.data.stackId as string;
      const secret = await h.call(h.a.token, "POST", `/v1/organizations/${h.a.orgId}/app-stacks/${stackId}/secrets`, { parameterKey: "app_secret", value: "first-value" });
      expect(secret.status, secret.raw).toBe(200);
      const deploy = await h.call(h.a.token, "POST", `/v1/organizations/${h.a.orgId}/app-stacks/${stackId}/deploy`, {}, { "Idempotency-Key": "deploy-aged" });
      expect(deploy.status, deploy.raw).toBe(202);
      const [row] = await h.dbClient.db.select().from(appStacks).where(eq(appStacks.id, stackId));
      await h.dbClient.db.update(appStacks).set({ status: "running", appliedRevisionId: row!.desiredRevisionId }).where(eq(appStacks.id, stackId));
      const readings = await h.dbClient.db.select().from(appStackComponents).where(eq(appStackComponents.stackId, stackId));
      expect(readings.length).toBeGreaterThan(1);
      const own = () => h.call(h.a.token, "GET", `/v1/organizations/${h.a.orgId}/app-stacks/${stackId}`);
      const admin = () => h.call(h.adminToken, "GET", `${ROUTE}/${stackId}`);

      expect((await own()).body.data.olderSettings).toBe(false);
      expect((await admin()).body.data.olderSettings).toBe(false);

      await h.dbClient.db
        .update(appStackComponents)
        .set({ bodyCurrent: false })
        .where(and(eq(appStackComponents.stackId, stackId), eq(appStackComponents.componentKey, readings[0]!.componentKey)));
      expect((await own()).body.data.olderSettings).toBe(true);
      expect((await admin()).body.data.olderSettings).toBe(true);
      // The line is a boolean: no container name, label or id comes with it.
      for (const res of [await own(), await admin()]) expect(res.raw).not.toMatch(/io\.hostingpanel|body_?version|bodyCurrent|body_current/i);
    });
  });

  it("refuses an owner and a collaborator with 403 and one denied audit row each, and an anonymous call with 401", async () => {
    const collaborator = await h.addMember(h.a.orgId, "role_customer_collaborator");
    for (const actor of [h.a, collaborator]) {
      const res = await h.call(actor.token, "GET", ROUTE);
      expect(res.status, res.raw).toBe(403);
      expect(res.body.error.code).toBe("PERMISSION_DENIED");
      expect(await deniedRows(h, actor.userId)).toBe(1);
    }
    expect((await h.call(null, "GET", ROUTE)).status).toBe(401);
  });
});

describe("GET /v1/admin/app-stacks while the capability flags are off", () => {
  let h: AppStackHarness;

  beforeEach(async () => {
    h = await startAppStackHarness({ appFeatures: {} });
  });

  afterEach(async () => {
    await h.close();
  });

  it("answers the administrator 422 STACK_UNSUPPORTED_FEATURE and still refuses an owner with 403", async () => {
    const res = await h.call(h.adminToken, "GET", ROUTE);
    expect(res.status, res.raw).toBe(422);
    expect(res.body.error).toMatchObject({ code: "NOT_SUPPORTED", details: [{ reason: "STACK_UNSUPPORTED_FEATURE" }] });
    const owner = await h.call(h.a.token, "GET", ROUTE);
    expect(owner.status, owner.raw).toBe(403);
    expect(owner.body.error.code).toBe("PERMISSION_DENIED");
    expect(await deniedRows(h, h.a.userId)).toBe(1);
  });
});

// #352: the server administrator recreates one component of a customer's application, through HTTP, on the real worker
// and the executor simulator. What each step does is in app-stack-runtime.unit.test.ts and app-stack-recovery.unit.test.ts.
describe("POST /v1/admin/app-stacks/:stackId/components/:componentKey/recreate (#352)", () => {
  // `storage` runs the standard profile (its root is writable, so a recreation frees it); `worker` keeps the strict one and
  // depends on `storage`.
  const SOURCE = APP_BUILT_IN_TEMPLATES[1]!.source.replace("schemaVersion: 1", "schemaVersion: 2").replace("  storage:\n", "  storage:\n    x-hp-profile: standard\n");
  let h: AppStackHarness;
  let versionId: string;

  beforeAll(async () => {
    h = await startAppStackHarness({ allowlist: [...APP_TEST_ALLOWLIST, ...APP_IMAGE_ALLOWLIST] });
    await h.dbClient.db
      .update(resourceQuotas)
      .set({ maxServices: 1000, maxCpuMilli: 1_000_000, maxMemoryBytes: String(2 ** 50) })
      .where(eq(resourceQuotas.organizationId, h.a.orgId));
    versionId = (await h.publish(SOURCE)).versionId;
  }, 120_000);

  afterEach(() => {
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    await h?.close();
  });

  const db = () => h.dbClient.db;
  const idem = (key: string = randomUUID()) => ({ "Idempotency-Key": key });
  const customer = (path = "") => `/v1/organizations/${h.a.orgId}/app-stacks${path}`;
  const recreate = (stackId: string, key: string, body: unknown = { confirmComponentKey: key }, token: string | null = h.adminToken, headers: Record<string, string> = idem()) =>
    h.call(token, "POST", `${ROUTE}/${stackId}/components/${key}/recreate`, body, headers);
  const stackRow = async (stackId: string) => (await db().select().from(appStacks).where(eq(appStacks.id, stackId)))[0]!;
  const opsOf = (stackId: string) => db().select().from(operations).where(eq(operations.resourceId, stackId));
  const recreations = async (stackId: string) => (await opsOf(stackId)).filter((op) => op.kind === "stack.recreate_component");
  const audits = (action: string, stackId: string) =>
    db().select().from(auditEvents).where(and(eq(auditEvents.action, action), eq(auditEvents.targetId, stackId)));

  /** Runs the worker until no operation of the application is open. */
  async function settle(stackId: string): Promise<string> {
    const worker = h.app.nestApp.get(OutboxWorkerService);
    for (let round = 0; round < 12; round += 1) {
      await worker.processPendingOnce();
      if ((await opsOf(stackId)).every((op) => isTerminalOperationStatus(op.status))) break;
    }
    expect((await opsOf(stackId)).filter((op) => !isTerminalOperationStatus(op.status))).toEqual([]);
    return (await stackRow(stackId)).status;
  }

  async function running(): Promise<string> {
    const res = await h.call(h.a.token, "POST", customer(), { templateVersionId: versionId, name: `app-${randomUUID().slice(0, 8)}`, deploy: true }, idem());
    expect(res.status, res.raw).toBe(202);
    const stackId = res.body.data.stackId as string;
    expect(await settle(stackId)).toBe("running");
    return stackId;
  }

  it("recreates the standard component alone: 202, status updating, both audit rows, then running again, with nothing pulled", async () => {
    const stackId = await running();
    const create = vi.spyOn(h.sim.appStacks, "createAppStackComponents");
    const pull = vi.spyOn(h.sim.appStacks, "pullAppStackImage");

    const res = await recreate(stackId, "storage");
    expect(res.status, res.raw).toBe(202);
    const accepted = AdminAppStackRecreateAcceptedDtoSchema.parse(res.body.data);
    expect(accepted).toMatchObject({ stackId, componentKey: "storage" });
    expect((await stackRow(stackId)).status).toBe("updating");
    const [op] = await recreations(stackId);
    expect(op).toMatchObject({ id: accepted.operationId, organizationId: h.a.orgId, requestedByUserId: h.admin.userId });
    // The queued event names the component and nothing the executor owns.
    const event = (await db().select().from(outboxEvents)).find((e) => (e.payload as Json).operationId === accepted.operationId);
    expect(event?.payload).toMatchObject({ stackId, componentKey: "storage", kind: "stack.recreate_component" });

    // Both rows are in the customer's organisation, by the administrator, and carry ids of the panel's own rows only.
    for (const action of ["admin.app_stack.component.recreate", "app.stack.recreate_component"]) {
      const rows = await audits(action, stackId);
      expect(rows.map((r) => [r.organizationId, r.actorId]), action).toEqual([[h.a.orgId, h.admin.userId]]);
      expect(JSON.stringify(rows[0]!.details), action).toContain(accepted.operationId);
    }
    expect((await audits("admin.app_stack.component.recreate", stackId))[0]!.details).toMatchObject({ componentKey: "storage" });

    expect(await settle(stackId)).toBe("running");
    expect((await recreations(stackId))[0]!.status).toBe("succeeded");
    // One create call, naming the component; no image was downloaded for it.
    expect(create.mock.calls.map(([req]) => (req as { recreate?: string }).recreate)).toEqual(["storage"]);
    expect(pull).not.toHaveBeenCalled();
    const deployments = await db().select().from(appStackDeployments).where(eq(appStackDeployments.operationId, accepted.operationId));
    expect(deployments.map((d) => d.status)).toEqual(["succeeded"]);
    expect(deployments[0]!.revisionId).toBe((await stackRow(stackId)).appliedRevisionId);
  });

  it("answers a repeat of the same key with the same operation and writes nothing twice", async () => {
    const stackId = await running();
    const headers = idem("recreate-twice");
    const first = await recreate(stackId, "storage", undefined, h.adminToken, headers);
    expect(first.status, first.raw).toBe(202);
    const before = await h.counts();
    const again = await recreate(stackId, "storage", undefined, h.adminToken, headers);
    expect(again.status, again.raw).toBe(202);
    expect(again.body.data).toEqual(first.body.data);
    expect(await h.counts()).toEqual(before);
    expect(await recreations(stackId)).toHaveLength(1);
    expect(await audits("admin.app_stack.component.recreate", stackId)).toHaveLength(1);
    expect(await audits("app.stack.recreate_component", stackId)).toHaveLength(1);
    expect(await settle(stackId)).toBe("running");
  });

  it("refuses what it must refuse, each time with nothing written", async () => {
    const stackId = await running();
    const before = await h.counts();
    const refused = async (res: Awaited<ReturnType<typeof recreate>>, status: number, code: string, reason?: string) => {
      expect(res.status, res.raw).toBe(status);
      expect(res.body.error.code, res.raw).toBe(code);
      if (reason !== undefined) expect(res.body.error.details?.[0]?.reason, res.raw).toBe(reason);
      // A refusal writes no operation, no outbox event and no application audit row; the guard's rows are not counted.
      expect({ ...(await h.counts()), audit_events: 0 }).toEqual({ ...before, audit_events: 0 });
    };
    // A strict component has a read-only root: there is nothing to free.
    await refused(await recreate(stackId, "worker"), 422, "NOT_SUPPORTED", "component_strict");
    await refused(await recreate(stackId, "nothing"), 404, "NOT_FOUND");
    await refused(await recreate("stk_000000000000000000000000", "storage"), 404, "NOT_FOUND");
    // The administrator types the component's key: the one in the path or nothing.
    await refused(await recreate(stackId, "storage", { confirmComponentKey: "worker" }), 400, "VALIDATION_ERROR", "confirmation_mismatch");
    await refused(await recreate(stackId, "storage", {}), 400, "VALIDATION_ERROR");
    await refused(await recreate(stackId, "storage", { confirmComponentKey: "storage", force: true }), 400, "VALIDATION_ERROR");
    await refused(await recreate(stackId, "storage", undefined, h.adminToken, {}), 400, "VALIDATION_ERROR");
    // An owner, a collaborator and an anonymous caller have no such route.
    const collaborator = await h.addMember(h.a.orgId, "role_customer_collaborator");
    for (const token of [h.a.token, collaborator.token, h.b.token]) await refused(await recreate(stackId, "storage", undefined, token), 403, "PERMISSION_DENIED");
    await refused(await recreate(stackId, "storage", undefined, null), 401, "UNAUTHENTICATED");
  });

  it("refuses a stopped application and an application with an operation open, and recreates again once it runs", async () => {
    const stackId = await running();
    const open = await recreate(stackId, "storage");
    expect(open.status, open.raw).toBe(202);
    // The first one still holds the application: another key is refused, retryable later.
    const locked = await recreate(stackId, "storage");
    expect(locked.status, locked.raw).toBe(409);
    expect(locked.body.error.code).toBe("RESOURCE_LOCKED");
    expect(await settle(stackId)).toBe("running");

    const stop = await h.call(h.a.token, "POST", customer(`/${stackId}/stop`), {}, idem());
    expect(stop.status, stop.raw).toBe(202);
    expect(await settle(stackId)).toBe("stopped");
    const before = await h.counts();
    const stopped = await recreate(stackId, "storage");
    expect(stopped.status, stopped.raw).toBe(409);
    expect(stopped.body.error).toMatchObject({ code: "RESOURCE_LOCKED", details: [{ field: "status", reason: "stopped" }] });
    expect({ ...(await h.counts()), audit_events: 0 }).toEqual({ ...before, audit_events: 0 });

    const start = await h.call(h.a.token, "POST", customer(`/${stackId}/start`), {}, idem());
    expect(start.status, start.raw).toBe(202);
    expect(await settle(stackId)).toBe("running");
    const next = await recreate(stackId, "storage");
    expect(next.status, next.raw).toBe(202);
    expect(await settle(stackId)).toBe("running");
  });

  it("names the run profile of each component on the administrator's page, and offers the customer no such action", async () => {
    const stackId = await running();
    const page = await h.call(h.adminToken, "GET", `${ROUTE}/${stackId}`);
    expect(page.status, page.raw).toBe(200);
    expect(Object.fromEntries((page.body.data.components as Json[]).map((c) => [c.key, c.profile]))).toEqual({ storage: "standard", worker: "strict" });
    for (const c of page.body.data.components as Json[]) expect(Object.keys(c).sort()).toEqual(["health", "key", "profile"]);
    const own = await h.call(h.a.token, "GET", customer(`/${stackId}`));
    expect(own.status, own.raw).toBe(200);
    expect(own.body.data.allowedActions).not.toContain("stack.recreate_component");
    expect(own.raw).not.toContain("recreate");
    // The customer has no route of their own for it.
    const route = await h.call(h.a.token, "POST", customer(`/${stackId}/components/storage/recreate`), {}, idem());
    expect([403, 404]).toContain(route.status);
  });
});

describe("Admin catalog and app-stack creation (#546)", () => {
  let h: AppStackHarness;
  let plain: { templateId: string; versionId: string };
  let withSecrets: { templateId: string; versionId: string };
  const idem = (key = `adm-${randomUUID()}`) => ({ "Idempotency-Key": key });

  beforeAll(async () => {
    h = await startAppStackHarness({
      allowlist: [...APP_IMAGE_ALLOWLIST, ...APP_TEST_ALLOWLIST],
    });
    await h.dbClient.db
      .update(resourceQuotas)
      .set({ maxServices: 1000, maxCpuMilli: 1_000_000, maxMemoryBytes: String(2 ** 50) })
      .where(eq(resourceQuotas.organizationId, h.a.orgId));
    plain = await h.publish(APP_BUILT_IN_TEMPLATES[0]!.source);
    const mariadbSource = APP_BUILT_IN_TEMPLATES.find((t) => t.templateId === "atpl_mariadb")!.source;
    withSecrets = await h.publish(mariadbSource);
  }, 120_000);
  afterAll(async () => {
    await h?.close();
  });

  const settle = async (stackId: string): Promise<string> => {
    const worker = h.app.nestApp.get(OutboxWorkerService);
    for (let i = 0; i < 12; i += 1) {
      await worker.processPendingOnce();
      const [row] = await h.dbClient.db.select({ status: appStacks.status }).from(appStacks).where(eq(appStacks.id, stackId));
      if (row && ["running", "stopped", "failed", "degraded", "deleted"].includes(row.status)) return row.status;
    }
    throw new Error(`stack ${stackId} did not settle`);
  };

  it("exposes admin site-type and app-template catalogs in wizard shape", async () => {
    const siteCatalog = await h.call(h.adminToken, "GET", "/v1/admin/site-templates/catalog");
    expect(siteCatalog.status, siteCatalog.raw).toBe(200);
    expect(Array.isArray(siteCatalog.body.data.siteTypes)).toBe(true);

    const appCatalog = await h.call(h.adminToken, "GET", "/v1/admin/app-templates/catalog");
    expect(appCatalog.status, appCatalog.raw).toBe(200);
    const templates = appCatalog.body.data.templates as { id: string; versionId: string }[];
    expect(templates.map((t) => t.id)).toEqual(expect.arrayContaining([plain.templateId, withSecrets.templateId]));

    const detail = await h.call(h.adminToken, "GET", `/v1/admin/app-templates/catalog/${plain.templateId}`);
    expect(detail.status, detail.raw).toBe(200);
    expect(detail.body.data.id).toBe(plain.templateId);
    expect(detail.body.data.versionId).toBe(plain.versionId);

    const missing = await h.call(h.adminToken, "GET", "/v1/admin/app-templates/catalog/atpl_000000000000000000000000");
    expect(missing.status, missing.raw).toBe(404);
  });

  it("creates and immediately deploys an application stack for an existing customer, and replays idempotently", async () => {
    const headers = idem("admin-create-direct");
    const body = { ownerOrganizationId: h.a.orgId, templateVersionId: plain.versionId, name: "Admin Direct Stack", deploy: true };

    const first = await h.call(h.adminToken, "POST", ROUTE, body, headers);
    expect(first.status, first.raw).toBe(202);
    const stackId = first.body.data.stackId as string;
    expect(typeof first.body.data.operationId).toBe("string");

    // Idempotent replay answers with the same stack and operation without duplicating audit rows.
    const replay = await h.call(h.adminToken, "POST", ROUTE, body, headers);
    expect(replay.status, replay.raw).toBe(202);
    expect(replay.body.data).toMatchObject({ stackId, operationId: first.body.data.operationId });
    const adminAudits = await h.dbClient.db
      .select()
      .from(auditEvents)
      .where(and(eq(auditEvents.action, "admin.app_stack.create"), eq(auditEvents.targetId, stackId)));
    expect(adminAudits).toHaveLength(1);
    expect(adminAudits[0]!.organizationId).toBe(h.a.orgId);

    expect(await settle(stackId)).toBe("running");
  });

  it("supports the draft -> secret -> initial deploy flow and locks secrets/deploy once no longer a draft", async () => {
    const draftRes = await h.call(
      h.adminToken,
      "POST",
      ROUTE,
      { ownerOrganizationId: h.a.orgId, templateVersionId: withSecrets.versionId, name: "Admin MariaDB", deploy: false },
      idem(),
    );
    expect(draftRes.status, draftRes.raw).toBe(201);
    const stackId = draftRes.body.data.stackId as string;
    expect(draftRes.body.data.status).toBe("draft");

    const detail = await h.call(h.adminToken, "GET", `/v1/admin/app-templates/catalog/${withSecrets.templateId}`);
    expect(detail.status, detail.raw).toBe(200);
    const secretKeys = (detail.body.data.parameters as { key: string; type: string; customer: boolean }[])
      .filter((p) => p.type === "secret" && p.customer)
      .map((p) => p.key);
    expect(secretKeys.length).toBeGreaterThan(0);

    // Short secret is refused with value_too_short and never echoed.
    const shortRes = await h.call(h.adminToken, "POST", `${ROUTE}/${stackId}/secrets`, { parameterKey: secretKeys[0]!, value: "x9k2" });
    expect(shortRes.status, shortRes.raw).toBe(400);
    expect(shortRes.body.error.details?.[0]?.reason).toBe("value_too_short");
    expect(shortRes.raw).not.toContain("x9k2");

    // Valid secrets succeed write-only.
    for (const parameterKey of secretKeys) {
      const secretRes = await h.call(h.adminToken, "POST", `${ROUTE}/${stackId}/secrets`, { parameterKey, value: "super-strong-secret-value-1" });
      expect(secretRes.status, secretRes.raw).toBe(200);
      expect(secretRes.raw).not.toContain("super-strong-secret-value-1");
    }

    // Initial deploy queues work, and its own idempotency key replays even after status leaves draft.
    const deployHeaders = idem("admin-deploy-draft");
    const deployRes = await h.call(h.adminToken, "POST", `${ROUTE}/${stackId}/deploy`, {}, deployHeaders);
    expect(deployRes.status, deployRes.raw).toBe(202);
    const replayDeploy = await h.call(h.adminToken, "POST", `${ROUTE}/${stackId}/deploy`, {}, deployHeaders);
    expect(replayDeploy.status, replayDeploy.raw).toBe(202);
    expect(replayDeploy.body.data.operationId).toBe(deployRes.body.data.operationId);

    expect(await settle(stackId)).toBe("running");

    // Once deployed, admin cannot rotate secrets or trigger another deploy via the draft routes.
    const lockedSecret = await h.call(h.adminToken, "POST", `${ROUTE}/${stackId}/secrets`, { parameterKey: secretKeys[0]!, value: "another-secret-value-2" });
    expect(lockedSecret.status, lockedSecret.raw).toBe(409);
    expect(lockedSecret.body.error.code).toBe("RESOURCE_LOCKED");

    const lockedDeploy = await h.call(h.adminToken, "POST", `${ROUTE}/${stackId}/deploy`, {}, idem("fresh-deploy-key"));
    expect(lockedDeploy.status, lockedDeploy.raw).toBe(409);
    expect(lockedDeploy.body.error.code).toBe("RESOURCE_LOCKED");
  });

  it("refuses unassigned/platform org and unknown customer organizations", async () => {
    const platformOrg = await h.call(
      h.adminToken,
      "POST",
      ROUTE,
      { ownerOrganizationId: PLATFORM_OPS_ORG_ID, templateVersionId: plain.versionId, name: "No Owner", deploy: true },
      idem(),
    );
    expect(platformOrg.status, platformOrg.raw).toBe(400);
    expect(platformOrg.body.error.details?.[0]?.field).toBe("ownerOrganizationId");

    const missingOrg = await h.call(
      h.adminToken,
      "POST",
      ROUTE,
      { ownerOrganizationId: "org_does_not_exist", templateVersionId: plain.versionId, name: "Missing Owner", deploy: true },
      idem(),
    );
    expect(missingOrg.status, missingOrg.raw).toBe(404);
  });
});
