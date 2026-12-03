import { and, appStackComponents, appStackDomains, appStackRevisions, appStacks, auditEvents, eq, hostAllocations, organizations, sql } from "@hosting-panel/database";
import { computeAppStackPlanHash } from "@hosting-panel/hosting-domain";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { startAppStackHarness, type AppStackHarness, type HarnessCustomer } from "./fixtures/app-stack-harness.js";

const ROUTE = "/v1/admin/app-stacks";
const ROW_KEYS = ["id", "name", "organizationName", "templateId", "templateName", "versionNumber", "status", "primaryHostname", "olderSettings"];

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
    const row = (id: string, name: string, organizationName: string) => ({
      id,
      name,
      organizationName,
      templateId: ids.templateId,
      templateName: "Notes Demo",
      versionNumber: 1,
      status: "running",
      primaryHostname: null,
      olderSettings: false,
    });

    const before = await h.counts();
    const res = await h.call(h.adminToken, "GET", ROUTE);
    expect(res.status, res.raw).toBe(200);
    expect(res.body.data).toEqual({
      truncated: false,
      stacks: [row("stk_b1", "Shop", "Bar Luigi"), row("stk_a1", "Notes", "Hotel Mario"), row("stk_a2", "Wiki", "Hotel Mario")],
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
