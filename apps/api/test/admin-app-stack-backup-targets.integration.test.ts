import {
  AppStackBackupTargetsDtoSchema,
  AppStackDetailDtoSchema,
} from "@hosting-panel/contracts";
import {
  and,
  appStackBackupTargets,
  appStacks,
  archiveBackupTarget,
  auditEvents,
  eq,
  hostAllocations,
  insertS3Target,
} from "@hosting-panel/database";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { APP_TEST_MASTER_KEY, startAppStackHarness, type AppStackHarness, type HarnessCustomer } from "./fixtures/app-stack-harness.js";

// ADR-0038 K14 through HTTP: the server administrator chooses the destinations of one application, and only the server
// administrator. The choice is ids and nothing else; the customer's own page does not change.

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

const ACTION = "app_stack.backup_targets.update";
const route = (stackId: string): string => `/v1/admin/app-stacks/${stackId}/backup-targets`;
const MISSING = `bkt_${"e".repeat(32)}`;

describe("the backup destinations of one application (ADR-0038 K14)", () => {
  let h: AppStackHarness;
  let counter = 0;

  beforeEach(async () => {
    counter = 0;
    h = await startAppStackHarness();
  });

  afterEach(async () => {
    await h.close();
  });

  const db = () => h.dbClient.db;

  /** A destination made for the test that asks: a server holds one local destination only, so these are S3 ones. */
  async function remote(): Promise<string> {
    counter += 1;
    return (
      await insertS3Target(db(), APP_TEST_MASTER_KEY, {
        name: `Remoto-${String(counter)}`,
        endpoint: "https://s3.k13.example",
        region: "eu-1",
        bucket: "k13",
        prefix: `scelta-${String(counter)}`,
        accessKeyId: "key",
        secretAccessKey: "secret",
        customerSelectable: false,
        actorId: null,
      })
    ).id;
  }

  /** A live stack of `customer`, straight into the table (this test needs the row, not a deployed application). */
  async function stack(id: string, customer: HarnessCustomer = h.a): Promise<string> {
    const ids = await h.publish();
    const [allocation] = await db().select().from(hostAllocations).where(eq(hostAllocations.organizationId, customer.orgId));
    await db().insert(appStacks).values({
      id,
      organizationId: customer.orgId,
      hostAllocationId: allocation!.id,
      templateId: ids.templateId,
      templateVersionId: ids.versionId,
      name: id,
      status: "running",
    });
    return id;
  }

  const rows = async (stackId: string) =>
    (await db().select().from(appStackBackupTargets).where(eq(appStackBackupTargets.stackId, stackId))).map((row) => [row.priority, row.targetId]);
  const audits = async (stackId: string) =>
    await db().select().from(auditEvents).where(and(eq(auditEvents.action, ACTION), eq(auditEvents.targetId, stackId)));
  const denied = async (userId: string) =>
    (await db().select().from(auditEvents).where(eq(auditEvents.actorId, userId))).filter((row) => (row.details as Json | null)?.outcome === "denied").length;

  it("answers null for an application that has no choice of its own, and writes nothing to read it", async () => {
    const stackId = await stack("stk_none");
    const before = await h.counts();
    const res = await h.call(h.adminToken, "GET", route(stackId));
    expect(res.status, res.raw).toBe(200);
    expect(res.body.data).toEqual({ targetIds: null });
    expect(AppStackBackupTargetsDtoSchema.parse(res.body.data)).toEqual({ targetIds: null });
    expect(await h.counts()).toEqual(before);
  });

  it("chooses one or two destinations, keeps their order, answers what is stored and writes one audit row of ids", async () => {
    const stackId = await stack("stk_pick");
    const [first, second] = [await remote(), await remote()];

    const one = await h.call(h.adminToken, "PUT", route(stackId), { targetIds: [second] });
    expect(one.status, one.raw).toBe(200);
    expect(one.body.data).toEqual({ targetIds: [second] });
    expect(await rows(stackId)).toEqual([[1, second]]);

    const two = await h.call(h.adminToken, "PUT", route(stackId), { targetIds: [second, first] });
    expect(two.status, two.raw).toBe(200);
    expect(two.body.data).toEqual({ targetIds: [second, first] });
    expect((await h.call(h.adminToken, "GET", route(stackId))).body.data).toEqual({ targetIds: [second, first] });
    expect(await rows(stackId)).toEqual([
      [1, second],
      [2, first],
    ]);

    // The order is the priority: swapped, the other one comes first.
    const swapped = await h.call(h.adminToken, "PUT", route(stackId), { targetIds: [first, second] });
    expect(swapped.status, swapped.raw).toBe(200);
    expect(await rows(stackId)).toEqual([
      [1, first],
      [2, second],
    ]);

    const written = await audits(stackId);
    expect(written).toHaveLength(3);
    const last = written.at(-1)!;
    expect(last).toMatchObject({ actorId: h.admin.userId, actorType: "user", organizationId: h.a.orgId, targetType: "app_stack", targetId: stackId });
    expect(last.details).toMatchObject({ outcome: "succeeded", targetIds: [first, second] });
    // Ids only: no name, endpoint, bucket, prefix or key of a destination reaches the audit row.
    const text = JSON.stringify(written.map((row) => row.details));
    expect(text).not.toMatch(/Remoto|s3\.k13|k13|scelta-|accessKey|secret/i);
  });

  it("goes back to the default destinations with null, and a repeat of it is not an error", async () => {
    const stackId = await stack("stk_back");
    const target = await remote();
    expect((await h.call(h.adminToken, "PUT", route(stackId), { targetIds: [target] })).status).toBe(200);

    const cleared = await h.call(h.adminToken, "PUT", route(stackId), { targetIds: null });
    expect(cleared.status, cleared.raw).toBe(200);
    expect(cleared.body.data).toEqual({ targetIds: null });
    expect(await rows(stackId)).toEqual([]);
    const again = await h.call(h.adminToken, "PUT", route(stackId), { targetIds: null });
    expect(again.status, again.raw).toBe(200);
    expect(again.body.data).toEqual({ targetIds: null });
    expect((await audits(stackId)).map((row) => (row.details as Json).targetIds)).toEqual([[target], null, null]);
  });

  it("refuses a destination that does not exist or is archived with 404, and changes nothing", async () => {
    const stackId = await stack("stk_gone");
    const [kept, archived] = [await remote(), await remote()];
    expect((await h.call(h.adminToken, "PUT", route(stackId), { targetIds: [kept] })).status).toBe(200);
    await archiveBackupTarget(db(), archived);
    const before = await h.counts();

    for (const targetIds of [[MISSING], [archived], [kept, MISSING], [archived, kept]]) {
      const res = await h.call(h.adminToken, "PUT", route(stackId), { targetIds });
      expect(res.status, res.raw).toBe(404);
      expect(res.body.error).toMatchObject({ code: "NOT_FOUND", message: "Backup destination not found" });
    }
    expect(await h.counts()).toEqual(before);
    expect(await rows(stackId)).toEqual([[1, kept]]);
    expect(await audits(stackId)).toHaveLength(1);
  });

  it("refuses a body that is not a choice with 400, and changes nothing", async () => {
    const stackId = await stack("stk_bad");
    const [a, b, c] = [await remote(), await remote(), await remote()];
    const before = await h.counts();
    const bad: unknown[] = [{}, { targetIds: [] }, { targetIds: [a, b, c] }, { targetIds: [a, a] }, { targetIds: ["local"] }, { targetIds: [a], retentionDays: 3 }, { targetIds: "all" }, "{not json"];
    for (const body of bad) {
      const res = await h.call(h.adminToken, "PUT", route(stackId), body);
      expect(res.status, JSON.stringify(body) + res.raw).toBe(400);
      expect(res.body.error.code).toBe("VALIDATION_ERROR");
    }
    expect(await h.counts()).toEqual(before);
    expect(await rows(stackId)).toEqual([]);
  });

  it("is 404 for an application that does not exist, one that is deleted, and an id that is not one", async () => {
    const ids = await h.publish();
    const [allocation] = await db().select().from(hostAllocations).where(eq(hostAllocations.organizationId, h.a.orgId));
    await db().insert(appStacks).values({
      id: "stk_deleted",
      organizationId: h.a.orgId,
      hostAllocationId: allocation!.id,
      templateId: ids.templateId,
      templateVersionId: ids.versionId,
      name: "Gone",
      status: "deleted",
      deletedAt: new Date(),
    });
    const target = await remote();
    for (const id of ["stk_unknown", "stk_deleted", "not-a-stack"]) {
      for (const [method, body] of [["GET", undefined], ["PUT", { targetIds: [target] }]] as const) {
        const res = await h.call(h.adminToken, method, route(id), body);
        expect(res.status, `${method} ${id} ${res.raw}`).toBe(404);
      }
    }
    expect(await db().select().from(appStackBackupTargets)).toEqual([]);
  });

  it("keeps showing a destination that was archived after it was chosen: the choice stays, the administrator changes it", async () => {
    const stackId = await stack("stk_archived");
    const [first, second] = [await remote(), await remote()];
    expect((await h.call(h.adminToken, "PUT", route(stackId), { targetIds: [first, second] })).status).toBe(200);
    await archiveBackupTarget(db(), first);
    const res = await h.call(h.adminToken, "GET", route(stackId));
    expect(res.status, res.raw).toBe(200);
    expect(res.body.data).toEqual({ targetIds: [first, second] });
    // Chosen again with the archived one in it: refused. Without it: accepted.
    expect((await h.call(h.adminToken, "PUT", route(stackId), { targetIds: [first, second] })).status).toBe(404);
    expect((await h.call(h.adminToken, "PUT", route(stackId), { targetIds: [second] })).status).toBe(200);
  });

  it("refuses an owner and a collaborator with 403 and one denied audit row each, and an anonymous call with 401, without touching the choice", async () => {
    const stackId = await stack("stk_guard");
    const target = await remote();
    expect((await h.call(h.adminToken, "PUT", route(stackId), { targetIds: [target] })).status).toBe(200);
    const collaborator = await h.addMember(h.a.orgId, "role_customer_collaborator");
    const other = await h.addMember(h.b.orgId, "role_customer_owner");

    for (const actor of [h.a, collaborator, other]) {
      for (const [method, body] of [["GET", undefined], ["PUT", { targetIds: null }]] as const) {
        const res = await h.call(actor.token, method, route(stackId), body);
        expect(res.status, `${method} ${res.raw}`).toBe(403);
        expect(res.body.error.code).toBe("PERMISSION_DENIED");
      }
      expect(await denied(actor.userId)).toBe(2);
    }
    for (const [method, body] of [["GET", undefined], ["PUT", { targetIds: null }]] as const) {
      expect((await h.call(null, method, route(stackId), body)).status).toBe(401);
    }
    expect(await rows(stackId)).toEqual([[1, target]]);
    expect(await audits(stackId)).toHaveLength(1);
  });

  it("does not change what the customer reads: the page of the application has no destination in it", async () => {
    const stackId = await stack("stk_customer");
    const target = await remote();
    const own = () => h.call(h.a.token, "GET", `/v1/organizations/${h.a.orgId}/app-stacks/${stackId}`);
    const before = await own();
    expect(before.status, before.raw).toBe(200);
    expect((await h.call(h.adminToken, "PUT", route(stackId), { targetIds: [target] })).status).toBe(200);
    const after = await own();
    expect(after.status, after.raw).toBe(200);
    expect(after.body.data).toEqual(before.body.data);
    expect(after.raw).not.toContain(target);
    expect(Object.keys(AppStackDetailDtoSchema.parse(after.body.data)).sort()).toEqual(Object.keys(AppStackDetailDtoSchema.parse(before.body.data)).sort());
  });
});

// The targets page and its Delete exist only where backups do (the linux-systemd backend).
describe("the destinations an application chose count as in use on the backup destinations page (ADR-0038 K14)", () => {
  let h: AppStackHarness;
  let counter = 0;

  beforeEach(async () => {
    counter = 0;
    h = await startAppStackHarness({ runtimeBackend: "linux-systemd" });
  });

  afterEach(async () => {
    await h.close();
  });

  const db = () => h.dbClient.db;

  async function remote(): Promise<string> {
    counter += 1;
    return (
      await insertS3Target(db(), APP_TEST_MASTER_KEY, {
        name: `Remoto-${String(counter)}`,
        endpoint: "https://s3.k13.example",
        region: "eu-1",
        bucket: "k13",
        prefix: `usata-${String(counter)}`,
        accessKeyId: "key",
        secretAccessKey: "secret",
        customerSelectable: false,
        actorId: null,
      })
    ).id;
  }

  async function stack(id: string): Promise<string> {
    const ids = await h.publish();
    const [allocation] = await db().select().from(hostAllocations).where(eq(hostAllocations.organizationId, h.a.orgId));
    await db().insert(appStacks).values({
      id,
      organizationId: h.a.orgId,
      hostAllocationId: allocation!.id,
      templateId: ids.templateId,
      templateVersionId: ids.versionId,
      name: id,
      status: "running",
    });
    return id;
  }

  const rows = async (stackId: string) =>
    (await db().select().from(appStackBackupTargets).where(eq(appStackBackupTargets.stackId, stackId))).map((row) => [row.priority, row.targetId]);

  it("counts a destination an application chose as in use: the targets page has no Delete for it, and deleting it is refused", async () => {
    const stackId = await stack("stk_chosen");
    const [chosen, free] = [await remote(), await remote()];
    expect((await h.call(h.adminToken, "PUT", route(stackId), { targetIds: [chosen] })).status).toBe(200);
    const usageOf = async (id: string): Promise<Json> =>
      (await h.call(h.adminToken, "GET", "/v1/admin/backup-targets")).body.data.targets.find((t: Json) => t.id === id).usage;
    expect(await usageOf(chosen)).toEqual({ policies: [], copies: 0, applications: 1 });
    expect(await usageOf(free)).toEqual({ policies: [], copies: 0, applications: 0 });
    const refused = await h.call(h.adminToken, "DELETE", `/v1/admin/backup-targets/${chosen}`);
    expect(refused.status, refused.raw).toBe(409);
    expect(refused.body.error.code).toBe("BACKUP_TARGET_IN_USE");
    // Archiving keeps the choice (and the count): the application has no backups until it is given others.
    expect((await h.call(h.adminToken, "PATCH", `/v1/admin/backup-targets/${chosen}`, { archived: true })).status).toBe(200);
    expect(await usageOf(chosen)).toMatchObject({ applications: 1 });
    expect(await rows(stackId)).toEqual([[1, chosen]]);
    // The choice is dropped: the destination is free again.
    expect((await h.call(h.adminToken, "PUT", route(stackId), { targetIds: null })).status).toBe(200);
    expect(await usageOf(chosen)).toMatchObject({ applications: 0 });
    expect((await h.call(h.adminToken, "DELETE", `/v1/admin/backup-targets/${chosen}`)).status).toBe(204);
  });

  it("does not count the choice of an application that is deleted, and deleting the destination clears what a delete left behind", async () => {
    const stackId = await stack("stk_gone");
    const target = await remote();
    expect((await h.call(h.adminToken, "PUT", route(stackId), { targetIds: [target] })).status).toBe(200);
    // The state a delete settled by an earlier release left: the application is deleted, its choice is still stored.
    await db().update(appStacks).set({ status: "deleted", deletedAt: new Date() }).where(eq(appStacks.id, stackId));
    const usage = (await h.call(h.adminToken, "GET", "/v1/admin/backup-targets")).body.data.targets.find((t: Json) => t.id === target).usage;
    expect(usage).toEqual({ policies: [], copies: 0, applications: 0 });
    expect((await h.call(h.adminToken, "DELETE", `/v1/admin/backup-targets/${target}`)).status).toBe(204);
    expect(await rows(stackId)).toEqual([]);
  });
});

describe("the backup destinations of one application while the capability flags are off", () => {
  let h: AppStackHarness;

  beforeEach(async () => {
    h = await startAppStackHarness({ appFeatures: {} });
  });

  afterEach(async () => {
    await h.close();
  });

  it("answers the administrator 422 STACK_UNSUPPORTED_FEATURE and still refuses an owner with 403", async () => {
    for (const [method, body] of [["GET", undefined], ["PUT", { targetIds: null }]] as const) {
      const res = await h.call(h.adminToken, method, route("stk_any"), body);
      expect(res.status, res.raw).toBe(422);
      expect(res.body.error).toMatchObject({ code: "NOT_SUPPORTED", details: [{ reason: "STACK_UNSUPPORTED_FEATURE" }] });
      expect((await h.call(h.a.token, method, route("stk_any"), body)).status).toBe(403);
    }
  });
});
