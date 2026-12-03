/**
 * An application that opens its first-time setup in the browser (the built-in WordPress, #51, ADR-0036 §8.11) is never
 * reachable by an address that is open to all before its owner did that setup: the install takes no address, and the
 * first address is added behind a password. Every other application takes an address as it always did.
 */
import { randomUUID } from "node:crypto";
import { APP_BUILT_IN_TEMPLATES, APP_IMAGE_ALLOWLIST, APP_ROUTE_PASSWORD_HASH_PATTERN } from "@hosting-panel/contracts";
import {
  and,
  appStackDomains,
  appStacks,
  auditEvents,
  builtInAppTemplateItems,
  ensureBuiltInAppTemplates,
  eq,
  resourceQuotas,
} from "@hosting-panel/database";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { AppStackObserverService } from "../src/app-stacks/app-stack-observer.service.js";
import { APP_TEST_ALLOWLIST, startAppStackHarness, type AppStackHarness } from "./fixtures/app-stack-harness.js";

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
type Reply = Awaited<ReturnType<AppStackHarness["call"]>>;

const WORDPRESS = APP_BUILT_IN_TEMPLATES.find((t) => t.slug === "wordpress-mariadb")!;
const PASSWORD = "Setup-Canary-Pass-0001";
const GUARD = { username: "setup", password: PASSWORD };
const OFF = { redirectToDomainId: null, compression: false, protection: null, pathRoutes: [] };

function expectRefusal(res: Reply, code: string, detail: Json): void {
  expect(res.status, res.raw).toBe(400);
  expect(res.body.error.code).toBe(code);
  expect(res.body.error.details).toContainEqual(expect.objectContaining(detail));
}

describe("the first web address of an application that opens its setup in the browser (#51)", () => {
  let h: AppStackHarness;
  let notes: string;

  beforeAll(async () => {
    h = await startAppStackHarness({ allowlist: [...APP_TEST_ALLOWLIST, ...APP_IMAGE_ALLOWLIST] });
    await ensureBuiltInAppTemplates(h.dbClient.db, builtInAppTemplateItems());
    await h.dbClient.db
      .update(resourceQuotas)
      .set({ maxServices: 1000, maxCpuMilli: 1_000_000, maxMemoryBytes: String(2 ** 50) })
      .where(eq(resourceQuotas.organizationId, h.a.orgId));
    expect((await h.call(h.adminToken, "PATCH", `/v1/admin/app-templates/${WORDPRESS.templateId}`, { enabled: true })).status).toBe(200);
    notes = (await h.publish()).versionId;
    vi.spyOn(h.app.nestApp.get(AppStackObserverService), "reconcileStack").mockResolvedValue(undefined);
  }, 120_000);

  afterAll(async () => {
    vi.restoreAllMocks();
    await h?.close();
  }, 60_000);

  const stacksPath = (tail = "") => `/v1/organizations/${h.a.orgId}/app-stacks${tail}`;
  const create = (templateVersionId: string, extra: Json = {}) =>
    h.call(h.a.token, "POST", stacksPath(), { templateVersionId, name: `app-${randomUUID().slice(0, 8)}`, deploy: false, ...extra }, { "Idempotency-Key": randomUUID() });
  const add = (stackId: string, body: Json) => h.call(h.a.token, "POST", stacksPath(`/${stackId}/domains`), body);
  const host = (label: string) => `${label}-${randomUUID().slice(0, 8)}.example.test`;
  const wordpress = (hostname: string, extra: Json = {}) => ({ hostname, componentKey: "wordpress", port: 80, ...extra });
  const rows = (stackId: string) => h.dbClient.db.select().from(appStackDomains).where(eq(appStackDomains.stackId, stackId));
  const stackCount = async () => (await h.dbClient.db.select({ id: appStacks.id }).from(appStacks)).length;
  const audits = (stackId: string, action: string) =>
    h.dbClient.db.select().from(auditEvents).where(and(eq(auditEvents.action, action), eq(auditEvents.targetId, stackId)));

  async function draft(templateVersionId: string): Promise<string> {
    const res = await create(templateVersionId);
    expect(res.status, res.raw).toBe(201);
    return res.body.data.stackId as string;
  }

  it("refuses an install that comes with an address, and creates nothing", async () => {
    const before = await stackCount();
    const res = await create(WORDPRESS.versionId, { deploy: true, domains: [wordpress(host("blog"))] });
    expectRefusal(res, "VALIDATION_ERROR", { field: "domains", reason: "address_after_install" });
    expect(await stackCount()).toBe(before);
  });

  it("installs without an address as it does for any application", async () => {
    const res = await create(WORDPRESS.versionId);
    expect(res.status, res.raw).toBe(201);
    expect(await rows(res.body.data.stackId as string)).toEqual([]);
  });

  it("refuses an address that is not behind a password, and stores nothing", async () => {
    const stackId = await draft(WORDPRESS.versionId);
    const res = await add(stackId, wordpress(host("open")));
    expectRefusal(res, "VALIDATION_ERROR", { field: "protection", reason: "protection_required" });
    expect(await rows(stackId)).toEqual([]);
    expect(await audits(stackId, "app.stack.domain.assign")).toEqual([]);
  });

  it("accepts it behind a password: the row holds the verifier, no answer or audit row holds the password", async () => {
    const stackId = await draft(WORDPRESS.versionId);
    const res = await add(stackId, wordpress(host("closed"), { protection: GUARD }));
    expect(res.status, res.raw).toBe(201);
    expect(res.body.data).toEqual([expect.objectContaining({ componentKey: "wordpress", port: 80, protection: { username: "setup" } })]);
    const [row] = await rows(stackId);
    expect(row).toMatchObject({ accessUsername: "setup" });
    expect(row!.accessPasswordHash).toMatch(APP_ROUTE_PASSWORD_HASH_PATTERN);
    const [audit] = await audits(stackId, "app.stack.domain.assign");
    expect(audit!.details).toMatchObject({ domainId: row!.id, protectedAs: "setup", passwordSet: true });
    for (const word of [PASSWORD, row!.accessPasswordHash!, "apr1"]) {
      expect(res.raw).not.toContain(word);
      expect(JSON.stringify(audit)).not.toContain(word);
    }
  });

  it("asks again for a second address while every address is behind a password, and no longer once one is open to all", async () => {
    const stackId = await draft(WORDPRESS.versionId);
    const first = await add(stackId, wordpress(host("one"), { protection: GUARD }));
    expect(first.status, first.raw).toBe(201);
    expectRefusal(await add(stackId, wordpress(host("two"))), "VALIDATION_ERROR", { reason: "protection_required" });
    expect((await add(stackId, wordpress(host("two"), { protection: GUARD }))).status).toBe(201);
    // The customer opens the first address to everyone, with the routing form: the setup is done.
    const opened = await h.call(h.a.token, "PATCH", stacksPath(`/${stackId}/domains/${first.body.data[0].id as string}`), OFF);
    expect(opened.status, opened.raw).toBe(200);
    const open = await add(stackId, wordpress(host("three")));
    expect(open.status, open.raw).toBe(201);
    expect((await rows(stackId)).filter((row) => row.accessPasswordHash === null)).toHaveLength(2);
  });

  it("asks again when every address was removed, and the refusal says why", async () => {
    const stackId = await draft(WORDPRESS.versionId);
    const first = await add(stackId, wordpress(host("only")));
    expect(first.status).toBe(400);
    const added = await add(stackId, wordpress(host("only"), { protection: GUARD }));
    const opened = await h.call(h.a.token, "PATCH", stacksPath(`/${stackId}/domains/${added.body.data[0].id as string}`), OFF);
    expect(opened.status, opened.raw).toBe(200);
    expect((await h.call(h.a.token, "DELETE", stacksPath(`/${stackId}/domains/${added.body.data[0].id as string}`))).status).toBe(200);
    expectRefusal(await add(stackId, wordpress(host("again"))), "VALIDATION_ERROR", { reason: "protection_required" });
  });

  it("keeps the password on the addresses that redirected to a removed address: none is ever open to all", async () => {
    const stackId = await draft(WORDPRESS.versionId);
    const one = await add(stackId, wordpress(host("main"), { protection: GUARD }));
    const two = await add(stackId, wordpress(host("www"), { protection: GUARD }));
    expect(one.status, one.raw).toBe(201);
    expect(two.status, two.raw).toBe(201);
    const mainId = one.body.data[0].id as string;
    const wwwId = (two.body.data as Json[]).find((d) => d.hostname !== one.body.data[0].hostname)!.id as string;
    // The routing form takes the password of an address that redirects away: the first-run rule is not asked there.
    const redirected = await h.call(h.a.token, "PATCH", stacksPath(`/${stackId}/domains/${wwwId}`), { ...OFF, redirectToDomainId: mainId });
    expect(redirected.status, redirected.raw).toBe(200);
    const [main] = (await rows(stackId)).filter((row) => row.id === mainId);
    expect((await rows(stackId)).find((row) => row.id === wwwId)).toMatchObject({ redirectToDomainId: mainId, accessUsername: null, accessPasswordHash: null });

    const removed = await h.call(h.a.token, "DELETE", stacksPath(`/${stackId}/domains/${mainId}`));
    expect(removed.status, removed.raw).toBe(200);
    // What is left is one address, behind the user name and the verifier of the one removed, and the reply says so.
    expect(removed.body.data).toEqual([expect.objectContaining({ id: wwwId, redirectToDomainId: null, protection: { username: "setup" } })]);
    const left = await rows(stackId);
    expect(left).toHaveLength(1);
    expect(left[0]).toMatchObject({ id: wwwId, redirectToDomainId: null, accessUsername: "setup", accessPasswordHash: main!.accessPasswordHash });
    expect(left.filter((row) => row.redirectToDomainId === null && row.accessPasswordHash === null)).toEqual([]);
    // The rule still sees the application as one that has no address open to all.
    expectRefusal(await add(stackId, wordpress(host("again"))), "VALIDATION_ERROR", { reason: "protection_required" });
    // No audit row, answer or reply of the removal holds the password or a verifier.
    const [audit] = await audits(stackId, "app.stack.domain.remove");
    expect(audit!.details).toMatchObject({ domainId: mainId });
    for (const word of [PASSWORD, main!.accessPasswordHash!, "apr1"]) {
      expect(removed.raw).not.toContain(word);
      expect(JSON.stringify(audit)).not.toContain(word);
    }
  });

  it("keeps the password rules of the routing form: 12 to 128 printable characters", async () => {
    const stackId = await draft(WORDPRESS.versionId);
    const res = await add(stackId, wordpress(host("short"), { protection: { username: "setup", password: "short" } }));
    expect(res.status, res.raw).toBe(400);
    expect(res.body.error.code).toBe("VALIDATION_ERROR");
    expect(res.raw).not.toContain("short");
    expect(await rows(stackId)).toEqual([]);
  });

  it("leaves an application that does not ask for it as it was: an open first address, or one behind a password", async () => {
    const stackId = await draft(notes);
    const open = await add(stackId, { hostname: host("notes"), componentKey: "app", port: 8080 });
    expect(open.status, open.raw).toBe(201);
    const guarded = await add(stackId, { hostname: host("notes-closed"), componentKey: "app", port: 8080, protection: GUARD });
    expect(guarded.status, guarded.raw).toBe(201);
    const stored = await rows(stackId);
    expect(stored.map((row) => row.accessUsername).sort()).toEqual([null, "setup"]);
  });

  it("lets an application of any other template take addresses at its install", async () => {
    const res = await create(notes, { domains: [{ hostname: host("at-install"), componentKey: "app", port: 8080 }] });
    expect(res.status, res.raw).toBe(201);
    expect(await rows(res.body.data.stackId as string)).toHaveLength(1);
  });
});
