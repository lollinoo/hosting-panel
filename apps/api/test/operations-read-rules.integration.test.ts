import { randomUUID } from "node:crypto";
import {
  appStacks,
  auditEvents,
  eq,
  hostAllocations,
  operations,
  resourceGrants,
  serviceInstances,
  serviceTemplates,
  sites,
  sql,
} from "@hosting-panel/database";
import type { PermissionKey } from "@hosting-panel/contracts";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { startAppStackHarness, type AppStackHarness, type HarnessCustomer } from "./fixtures/app-stack-harness.js";

// Issue #198: a collaborator who may read only one site reads the operations of that site (and of its services), not
// those of every site of the customer; the same for an application, the operation's own permission being all the host,
// allocation, quota and domain rows ask for. List, total, cursor and detail answer from one rule.

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

describe("an operation is read by a caller who may read the resource it is about (issue #198)", () => {
  let h: AppStackHarness;
  let orgId: string;
  const ids = {
    siteA: "site_read_a",
    siteB: "site_read_b",
    svcA: "svc_read_a",
    svcB: "svc_read_b",
    stkA: "stk_read_a",
    stkB: "stk_read_b",
    stkDeleted: "stk_read_deleted",
  };
  // Newest first, as the list orders them. The "gone" resources have no row: the history of a deleted site, service or
  // application stays with the customer. `legacy` is a type this version no longer writes.
  const SEEDED = [
    { id: "op_site_a_new", resourceType: "site", resourceId: ids.siteA },
    { id: "op_site_b", resourceType: "site", resourceId: ids.siteB },
    { id: "op_svc_a", resourceType: "service", resourceId: ids.svcA },
    { id: "op_svc_b", resourceType: "service", resourceId: ids.svcB },
    { id: "op_stk_a", resourceType: "stack", resourceId: ids.stkA },
    { id: "op_stk_b", resourceType: "stack", resourceId: ids.stkB },
    { id: "op_host", resourceType: "host", resourceId: "host_x" },
    { id: "op_site_gone", resourceType: "site", resourceId: "site_read_gone" },
    { id: "op_svc_gone", resourceType: "service", resourceId: "svc_read_gone" },
    { id: "op_stk_gone", resourceType: "stack", resourceId: "stk_read_gone" },
    { id: "op_stk_deleted", resourceType: "stack", resourceId: ids.stkDeleted },
    { id: "op_legacy", resourceType: "app_stack", resourceId: ids.stkA },
    { id: "op_quota", resourceType: "quota", resourceId: "quota_x" },
    { id: "op_site_a_old", resourceType: "site", resourceId: ids.siteA },
  ] as const;
  const ALL: readonly string[] = SEEDED.map((op) => op.id);
  const without = (...hidden: string[]) => ALL.filter((id) => !hidden.includes(id));

  let siteReader: HarnessCustomer; // allow site.read on site A
  let appReader: HarnessCustomer; // allow app.read on application A and on the deleted one
  let bare: HarnessCustomer; // a collaborator with no grant at all

  const get = (as: string, path: string) => h.call(as, "GET", `/v1/organizations/${orgId}/operations${path}`);
  const listIds = async (as: string, query = "") => ((await get(as, query)).body.data as Json[]).map((op) => op.id as string);
  const detail = (as: string, opId: string) => get(as, `/${opId}`);
  const grant = (userId: string, resourceId: string, permission: PermissionKey, effect: "allow" | "deny" = "allow") =>
    h.dbClient.db.insert(resourceGrants).values({
      id: `rg_${randomUUID()}`,
      organizationId: orgId,
      principalUserId: userId,
      resourceId,
      permission,
      effect,
    });
  const auditRows = async () => (await h.dbClient.db.select({ n: sql<number>`count(*)::int` }).from(auditEvents))[0]!.n;

  beforeAll(async () => {
    h = await startAppStackHarness();
    orgId = h.a.orgId;
    const template = await h.publish();
    const [allocation] = await h.dbClient.db.select().from(hostAllocations).where(eq(hostAllocations.organizationId, orgId));
    for (const [id, name] of [[ids.siteA, "Site A"], [ids.siteB, "Site B"]] as const) {
      await h.dbClient.db
        .insert(sites)
        .values({ id, organizationId: orgId, hostAllocationId: allocation!.id, name, slug: `slug-${id}`, phpVersion: "8.4", siteType: "wordpress" });
    }
    await h.dbClient.db
      .insert(serviceTemplates)
      .values({ id: "svt_read", name: "Read", slug: "read-rules", category: "test", defaultImage: "example/image:1" });
    for (const [id, siteId] of [[ids.svcA, ids.siteA], [ids.svcB, ids.siteB]] as const) {
      await h.dbClient.db.insert(serviceInstances).values({ id, siteId, organizationId: orgId, serviceTemplateId: "svt_read", name: id });
    }
    for (const [id, deletedAt] of [[ids.stkA, null], [ids.stkB, null], [ids.stkDeleted, new Date()]] as const) {
      await h.dbClient.db.insert(appStacks).values({
        id,
        organizationId: orgId,
        hostAllocationId: allocation!.id,
        templateId: template.templateId,
        templateVersionId: template.versionId,
        name: id,
        status: deletedAt ? "deleted" : "running",
        deletedAt,
      });
    }
    const base = Date.parse("2026-11-20T10:00:00.000Z");
    await h.dbClient.db.insert(operations).values(
      SEEDED.map((op, i) => ({
        ...op,
        resourceType: op.resourceType as never,
        organizationId: orgId,
        kind: "service.deploy" as const,
        status: "succeeded" as const,
        submittedAt: new Date(base - i * 1_000),
      })),
    );

    siteReader = await h.addMember(orgId, "role_customer_collaborator");
    await grant(siteReader.userId, ids.siteA, "site.read");
    appReader = await h.addMember(orgId, "role_customer_collaborator");
    await grant(appReader.userId, ids.stkA, "app.read");
    await grant(appReader.userId, ids.stkDeleted, "app.read");
    bare = await h.addMember(orgId, "role_customer_collaborator");
  });

  afterEach(async () => {
    // Only the owner's denials are made inside a test.
    await h.dbClient.db.delete(resourceGrants).where(eq(resourceGrants.principalUserId, h.a.userId));
  });

  afterAll(async () => {
    await h.close();
  });

  it("a collaborator who may read site A reads the operations of site A and of its services, not those of site B or of a site that is gone", async () => {
    const expected = ["op_site_a_new", "op_svc_a", "op_host", "op_quota", "op_site_a_old"];
    expect(await listIds(siteReader.token)).toEqual(expected);
    const all = await get(siteReader.token, "");
    expect(all.body.meta.total).toBe(expected.length);
    expect(all.body.page).toEqual({ nextCursor: null, hasMore: false });
    for (const opId of expected) expect((await detail(siteReader.token, opId)).status, opId).toBe(200);
  });

  it("the page, the total and the cursor of that collaborator count and follow only what is read", async () => {
    const expected = ["op_site_a_new", "op_svc_a", "op_host", "op_quota", "op_site_a_old"];
    const first = await get(siteReader.token, "?limit=2");
    expect(first.body.data.map((op: Json) => op.id)).toEqual(expected.slice(0, 2));
    expect(first.body.meta.total).toBe(expected.length);
    expect(first.body.page).toEqual({ nextCursor: "op_svc_a", hasMore: true });
    const second = await get(siteReader.token, "?limit=2&cursor=op_svc_a");
    expect(second.body.data.map((op: Json) => op.id)).toEqual(expected.slice(2, 4));
    expect(second.body.page).toEqual({ nextCursor: "op_quota", hasMore: true });
    const third = await get(siteReader.token, "?limit=2&cursor=op_quota");
    expect(third.body.data.map((op: Json) => op.id)).toEqual(["op_site_a_old"]);
    expect(third.body.page).toEqual({ nextCursor: null, hasMore: false });

    // A cursor that names a row the caller does not read is an unknown cursor, whatever the row is.
    const unknown = await get(siteReader.token, "?cursor=op_nope");
    expect(unknown.body.data).toEqual([]);
    for (const hidden of without(...expected)) {
      const res = await get(siteReader.token, `?cursor=${hidden}`);
      expect(res.status, hidden).toBe(200);
      expect(res.body.data, hidden).toEqual([]);
      expect(res.body.page, hidden).toEqual(unknown.body.page);
      expect(res.body.meta.total, hidden).toBe(unknown.body.meta.total);
    }
  });

  it("an operation of site B, of a service of site B and of a site that is gone is 404 with the body of an unknown one", async () => {
    const unknown = await detail(siteReader.token, "op_nope");
    expect(unknown.status).toBe(404);
    for (const opId of ["op_site_b", "op_svc_b", "op_site_gone", "op_svc_gone", "op_stk_a", "op_legacy"]) {
      const res = await detail(siteReader.token, opId);
      expect(res.status, opId).toBe(404);
      expect(res.body.error.code, opId).toBe("NOT_FOUND");
      expect(res.body.error.message, opId).toBe(`Operation '${opId}' not found.`);
      expect(Object.keys(res.body), opId).toEqual(Object.keys(unknown.body));
    }
  });

  it("a collaborator who may read application A reads the operations of A (and of the deleted one it holds a grant on), not those of B", async () => {
    const expected = ["op_stk_a", "op_host", "op_stk_deleted", "op_quota"];
    expect(await listIds(appReader.token)).toEqual(expected);
    expect((await get(appReader.token, "")).body.meta.total).toBe(expected.length);
    for (const opId of expected) expect((await detail(appReader.token, opId)).status, opId).toBe(200);
    for (const opId of ["op_stk_b", "op_stk_gone", "op_site_a_new", "op_svc_a", "op_legacy"]) {
      expect((await detail(appReader.token, opId)).status, opId).toBe(404);
    }
    const page = await get(appReader.token, "?limit=2&cursor=op_stk_a");
    expect(page.body.data.map((op: Json) => op.id)).toEqual(["op_host", "op_stk_deleted"]);
    expect((await get(appReader.token, "?cursor=op_stk_b")).body.data).toEqual([]);
  });

  it("a collaborator with no grant reads the operations whose rule is operation.read alone: host, allocation, quota and domain", async () => {
    expect(await listIds(bare.token)).toEqual(["op_host", "op_quota"]);
    expect((await get(bare.token, "")).body.meta.total).toBe(2);
    expect((await detail(bare.token, "op_host")).status).toBe(200);
    expect((await detail(bare.token, "op_site_a_new")).status).toBe(404);
  });

  it("the owner reads every operation, a gone resource's and an unlisted type's too; a denial on a site or an application hides its operations from the owner as well", async () => {
    expect(await listIds(h.a.token)).toEqual(ALL);
    const everything = await get(h.a.token, "");
    expect(everything.body.meta.total).toBe(ALL.length);
    for (const opId of ALL) expect((await detail(h.a.token, opId)).status, opId).toBe(200);

    await grant(h.a.userId, ids.siteB, "site.read", "deny");
    await grant(h.a.userId, ids.stkB, "app.read", "deny");
    const hidden = ["op_site_b", "op_svc_b", "op_stk_b"];
    expect(await listIds(h.a.token)).toEqual(without(...hidden));
    expect((await get(h.a.token, "")).body.meta.total).toBe(ALL.length - hidden.length);
    for (const opId of hidden) expect((await detail(h.a.token, opId)).status, opId).toBe(404);
    expect((await get(h.a.token, "?cursor=op_site_b")).body.data).toEqual([]);
    const paged = await get(h.a.token, "?limit=2&cursor=op_site_a_new");
    expect(paged.body.data.map((op: Json) => op.id)).toEqual(["op_svc_a", "op_stk_a"]);
    for (const opId of without(...hidden)) expect((await detail(h.a.token, opId)).status, opId).toBe(200);
  });

  it("a filter by resource or kind narrows what the caller reads and never reveals a row the rule hides: rows, total and cursor (issue #337)", async () => {
    const sites = `resourceId=${ids.siteA}&resourceId=${ids.siteB}&resourceId=${ids.svcA}&resourceId=${ids.svcB}`;
    // Site B and its service are named by the filter and still left out.
    expect(await listIds(siteReader.token, `?${sites}`)).toEqual(["op_site_a_new", "op_svc_a", "op_site_a_old"]);
    const named = await get(siteReader.token, `?${sites}`);
    expect(named.body.meta.total).toBe(3);
    for (const hidden of ["site_read_b", "svc_read_b", "site_read_gone", "stk_read_a"]) {
      const res = await get(siteReader.token, `?resourceId=${hidden}`);
      expect(res.body.data, hidden).toEqual([]);
      expect(res.body.meta.total, hidden).toBe(0);
    }
    // The cursor row is read with the same condition: a hidden row, or a readable one the filter leaves out, is an unknown cursor.
    for (const cursor of ["op_site_b", "op_svc_b", "op_host"]) {
      const res = await get(siteReader.token, `?${sites}&cursor=${cursor}`);
      expect(res.status, cursor).toBe(200);
      expect(res.body.data, cursor).toEqual([]);
      expect(res.body.page, cursor).toEqual({ nextCursor: null, hasMore: false });
    }
    const first = await get(siteReader.token, `?${sites}&limit=2`);
    expect(first.body.data.map((op: Json) => op.id)).toEqual(["op_site_a_new", "op_svc_a"]);
    expect(first.body.page).toEqual({ nextCursor: "op_svc_a", hasMore: true });
    const second = await get(siteReader.token, `?${sites}&limit=2&cursor=op_svc_a`);
    expect(second.body.data.map((op: Json) => op.id)).toEqual(["op_site_a_old"]);
    expect(second.body.page).toEqual({ nextCursor: null, hasMore: false });

    // The kind narrows the same way; one that matches nothing reads nothing.
    expect(await listIds(siteReader.token, "?kind=service.deploy")).toEqual(["op_site_a_new", "op_svc_a", "op_host", "op_quota", "op_site_a_old"]);
    const none = await get(siteReader.token, "?kind=site.deploy&kind=site.provision");
    expect(none.body.data).toEqual([]);
    expect(none.body.meta.total).toBe(0);
    // The owner, whom a denial on site A hides it from, does not read it by naming it either.
    await grant(h.a.userId, ids.siteA, "site.read", "deny");
    expect(await listIds(h.a.token, `?resourceId=${ids.siteA}`)).toEqual([]);
    expect((await get(h.a.token, `?resourceId=${ids.siteA}`)).body.meta.total).toBe(0);
    expect(await listIds(h.a.token, `?resourceId=${ids.siteB}&resourceId=${ids.siteA}`)).toEqual(["op_site_b"]);
    // A gone site's operations stay the owner's.
    await h.dbClient.db.delete(resourceGrants).where(eq(resourceGrants.principalUserId, h.a.userId));
    expect(await listIds(h.a.token, "?resourceId=site_read_gone")).toEqual(["op_site_gone"]);
  });

  it("another customer's owner reads none of these operations, and the questions asked write no audit row", async () => {
    const before = await auditRows();
    expect((await get(h.b.token, "")).status).toBe(404);
    for (const token of [siteReader.token, appReader.token, bare.token, h.a.token]) {
      await get(token, "");
      await get(token, "?limit=1&cursor=op_site_b");
      await detail(token, "op_site_b");
    }
    expect(await auditRows()).toBe(before);
  });
});
