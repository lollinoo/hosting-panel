import { randomUUID } from "node:crypto";
import { APP_BUILT_IN_TEMPLATES, APP_IMAGE_ALLOWLIST, type PermissionKey } from "@hosting-panel/contracts";
import {
  and,
  appStackLinks,
  appStacks,
  auditEvents,
  builtInAppTemplateItems,
  ensureBuiltInAppTemplates,
  eq,
  inArray,
  isNull,
  organizations,
  resourceGrants,
  resourceQuotas,
} from "@hosting-panel/database";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { AppStackLinksService, LINK_CANDIDATES_LIMIT, LINK_CANDIDATES_SEARCH_MAX } from "../src/app-stacks/app-stack-links.service.js";
import { AuthzContextService } from "../src/auth/authz-context.service.js";
import { OutboxWorkerService } from "../src/runtime/outbox-worker.service.js";
import { APP_TEST_ALLOWLIST, startAppStackHarness, type AppStackHarness, type HarnessCustomer } from "./fixtures/app-stack-harness.js";

// Issue #142: a grant or a denial given on one application decides what the caller may do with that application, on
// every route that names it. The application routes asked the organisation-wide question only, so a denial on one
// application was ignored and an allow on one application was not enough.

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
type Reply = Awaited<ReturnType<AppStackHarness["call"]>>;
type AuditRow = typeof auditEvents.$inferSelect;

const HASH = "a".repeat(64);
const ZERO = (prefix: string) => `${prefix}_${"0".repeat(24)}`;
const APP_PERMISSIONS: readonly PermissionKey[] = ["app.read", "app.update", "app.control", "app.delete"];
const WEB = APP_BUILT_IN_TEMPLATES[0]!;
const VALKEY = APP_BUILT_IN_TEMPLATES.find((t) => t.slug === "valkey")!;

/** [method, path after the application id, body, the permission the route asks]. One row per route that names an application. */
const ROUTES: readonly (readonly [string, string, unknown, PermissionKey])[] = [
  // app-stacks.controller.ts
  ["GET", "", undefined, "app.read"],
  ["POST", "/plan", {}, "app.update"],
  ["POST", "/deploy", {}, "app.control"],
  ["POST", "/start", {}, "app.control"],
  ["POST", "/stop", {}, "app.control"],
  ["POST", "/restart", {}, "app.control"],
  ["POST", "/upgrade", { templateVersionId: ZERO("atv"), planHash: HASH }, "app.update"],
  ["POST", "/rollback", { revisionId: ZERO("srev"), planHash: HASH }, "app.update"],
  ["DELETE", "", { confirmName: "x", destroyData: false }, "app.delete"],
  ["GET", "/deployments", undefined, "app.read"],
  ["GET", "/components/app/logs", undefined, "app.read"],
  ["GET", "/components/app/health", undefined, "app.read"],
  ["POST", "/secrets", { parameterKey: "app_secret", value: "v" }, "app.update"],
  ["GET", "/backups", undefined, "app.read"],
  ["POST", "/backups", {}, "app.control"],
  ["POST", `/backups/${ZERO("sbak")}/restore`, { confirmName: "x" }, "app.control"],
  // app-stack-domains.controller.ts
  ["GET", "/domains", undefined, "app.read"],
  ["POST", "/domains", { hostname: "grants-x.example.test", componentKey: "app", port: 8080 }, "app.update"],
  ["PATCH", `/domains/${ZERO("adm")}`, {}, "app.update"],
  ["DELETE", `/domains/${ZERO("adm")}`, {}, "app.update"],
  ["POST", `/domains/${ZERO("adm")}/check`, {}, "app.read"],
  // app-stack-tasks.controller.ts
  ["GET", "/tasks", undefined, "app.read"],
  ["GET", "/tasks/save/runs", undefined, "app.read"],
  ["POST", "/tasks/save/runs", {}, "app.control"],
  ["PUT", "/tasks/save/schedule", {}, "app.control"],
  // app-stack-links.controller.ts
  ["GET", "/links", undefined, "app.read"],
  ["POST", "/links", { databaseStackId: ZERO("stk") }, "app.update"],
  ["DELETE", `/links/${ZERO("lnk")}`, {}, "app.update"],
];

describe("a grant or a denial on one application decides what the caller may do with it (issue #142)", () => {
  let h: AppStackHarness;
  let notes: string;
  let web: string;
  let valkey: string;

  beforeAll(async () => {
    h = await startAppStackHarness({ allowlist: [...APP_TEST_ALLOWLIST, ...APP_IMAGE_ALLOWLIST] });
    // The harness injects its own database client, so the app skipped its boot seeding: run the call a boot makes.
    await ensureBuiltInAppTemplates(h.dbClient.db, builtInAppTemplateItems());
    for (const template of [WEB, VALKEY]) {
      const enabled = await h.call(h.adminToken, "PATCH", `/v1/admin/app-templates/${template.templateId}`, { enabled: true });
      expect(enabled.status, enabled.raw).toBe(200);
    }
    for (const c of [h.a, h.b]) {
      await h.dbClient.db
        .update(resourceQuotas)
        .set({ maxServices: 1000, maxCpuMilli: 1_000_000, maxMemoryBytes: String(2 ** 50) })
        .where(eq(resourceQuotas.organizationId, c.orgId));
    }
    notes = (await h.publish()).versionId;
    web = WEB.versionId;
    valkey = VALKEY.versionId;
  }, 120_000);

  afterEach(async () => {
    await h.dbClient.db.delete(resourceGrants);
    (h.app.nestApp.get(AuthzContextService) as unknown as { deniedWindows: Map<string, unknown> }).deniedWindows.clear();
  });

  afterAll(async () => {
    await h?.close();
  });

  const root = (c: HarnessCustomer = h.a) => `/v1/organizations/${c.orgId}/app-stacks`;
  const idem = () => ({ "Idempotency-Key": randomUUID() });
  const get = (c: HarnessCustomer, stackId: string, tail = "") => h.call(c.token, "GET", `${root(c)}/${stackId}${tail}`);

  async function draft(versionId = notes): Promise<string> {
    const res = await h.call(h.a.token, "POST", root(), { templateVersionId: versionId, name: `grt-${randomUUID().slice(0, 8)}`, deploy: false }, idem());
    expect(res.status, res.raw).toBe(201);
    return res.body.data.stackId as string;
  }

  async function grant(userId: string, stackId: string, permissions: readonly PermissionKey[], effect: "allow" | "deny"): Promise<void> {
    for (const permission of permissions) {
      await h.dbClient.db
        .insert(resourceGrants)
        .values({ id: `rg_${randomUUID()}`, organizationId: h.a.orgId, principalUserId: userId, resourceId: stackId, permission, effect });
    }
  }

  const auditIds = async () => new Set((await h.dbClient.db.select({ id: auditEvents.id }).from(auditEvents)).map((r) => r.id));
  const auditSince = async (seen: ReadonlySet<string>): Promise<AuditRow[]> =>
    (await h.dbClient.db.select().from(auditEvents)).filter((row) => !seen.has(row.id));
  const code = (res: Reply) => (res.body.error?.code as string | undefined) ?? "";

  /** Sends every route at one application as `c`; each answer with the audit rows it wrote. */
  async function sweep(c: HarnessCustomer, stackId: string): Promise<Array<{ label: string; permission: PermissionKey; res: Reply; rows: AuditRow[] }>> {
    const out = [];
    for (const [method, suffix, body, permission] of ROUTES) {
      const seen = await auditIds();
      const res = await h.call(c.token, method, `${root(c)}/${stackId}${suffix}`, body, idem());
      out.push({ label: `${method} ${suffix || "/"} (${permission})`, permission, res, rows: await auditSince(seen) });
    }
    return out;
  }

  /** The routes that are not a 403 PERMISSION_DENIED with one denied row for `stackId` and the permission the route asks. */
  const notRefused = (answers: Awaited<ReturnType<typeof sweep>>, c: HarnessCustomer, stackId: string) =>
    answers
      .filter((a) => {
        const row = a.rows[0];
        const refused = a.res.status === 403 && code(a.res) === "PERMISSION_DENIED" && a.rows.length === 1;
        return !(
          refused &&
          row !== undefined &&
          row.action === a.permission &&
          row.targetType === "app_stack" &&
          row.targetId === stackId &&
          row.organizationId === c.orgId &&
          row.actorId === c.userId &&
          (row.details as Json).outcome === "denied"
        );
      })
      .map((a) => `${a.label}: ${a.res.status} ${code(a.res)} audit+${a.rows.length}`);

  it("a denial on one application refuses every route that names it, with one denied row each, and writes nothing else; its sibling answers", async () => {
    const [denied, sibling] = [await draft(), await draft()];
    await grant(h.a.userId, denied, APP_PERMISSIONS, "deny");

    const before = await h.counts();
    const refused = await sweep(h.a, denied);
    expect(notRefused(refused, h.a, denied).join("\n")).toBe("");
    const after = await h.counts();
    expect(after.audit_events).toBe(before.audit_events! + ROUTES.length);
    expect({ ...after, audit_events: 0 }).toEqual({ ...before, audit_events: 0 });

    // The sibling, asked the same way, is not refused for its permissions.
    const open = await sweep(h.a, sibling);
    expect(open.filter((a) => code(a.res) === "PERMISSION_DENIED" || a.rows.some((r) => (r.details as Json).outcome === "denied")).map((a) => a.label)).toEqual([]);
    for (const tail of ["", "/domains", "/links", "/tasks"]) {
      const res = await get(h.a, sibling, tail);
      expect(res.status, `${tail}: ${res.raw}`).toBe(200);
    }
  });

  it("an allow on one application lets a caller without the role's permission through on that application and no other", async () => {
    const collaborator = await h.addMember(h.a.orgId, "role_customer_collaborator");
    const [granted, other] = [await draft(), await draft()];
    await grant(collaborator.userId, granted, ["app.read", "app.update"], "allow");

    // The grant opens the routes of its two permissions.
    for (const tail of ["", "/domains", "/links", "/tasks", "/deployments"]) {
      const res = await get(collaborator, granted, tail);
      expect(res.status, `${tail}: ${res.raw}`).toBe(200);
    }
    const added = await h.call(collaborator.token, "POST", `${root()}/${granted}/domains`, { hostname: "grants-ok.example.test", componentKey: "app", port: 8080 });
    expect(added.status, added.raw).toBe(201);
    // ... and only those: the permissions it does not give stay refused on the same application.
    const control = await h.call(collaborator.token, "POST", `${root()}/${granted}/deploy`, {}, idem());
    expect([control.status, code(control)]).toEqual([403, "PERMISSION_DENIED"]);
    const removal = await h.call(collaborator.token, "DELETE", `${root()}/${granted}`, { confirmName: "x", destroyData: false }, idem());
    expect([removal.status, code(removal)]).toEqual([403, "PERMISSION_DENIED"]);

    // The other application, which no grant names, is refused on every route the grant would have opened.
    const seen = await auditIds();
    const refused = await sweep(collaborator, other);
    expect(notRefused(refused, collaborator, other).join("\n")).toBe("");
    expect((await auditSince(seen)).filter((r) => r.targetId === other)).toHaveLength(ROUTES.length);
    // The list asks the organisation-wide question: one application's grant does not open it.
    const list = await h.call(collaborator.token, "GET", root());
    expect([list.status, code(list)]).toEqual([403, "PERMISSION_DENIED"]);
  });

  it("the page of an application offers the buttons the grants give on that application, as the routes will answer", async () => {
    const collaborator = await h.addMember(h.a.orgId, "role_customer_collaborator");
    const [noControl, noDelete, plain, granted] = [await draft(), await draft(), await draft(), await draft()];
    // The template asks for a secret before a deploy is accepted; the owner sets it before any grant exists.
    for (const stackId of [noControl, noDelete, plain, granted]) {
      const secret = await h.call(h.a.token, "POST", `${root()}/${stackId}/secrets`, { parameterKey: "app_secret", value: "first-value" }, idem());
      expect(secret.status, secret.raw).toBe(200);
    }
    await grant(h.a.userId, noControl, ["app.control"], "deny");
    await grant(h.a.userId, noDelete, ["app.delete"], "deny");
    await grant(collaborator.userId, granted, ["app.read", "app.control"], "allow");

    const actions = async (c: HarnessCustomer, stackId: string) => {
      const res = await get(c, stackId);
      expect(res.status, res.raw).toBe(200);
      return (res.body.data.allowedActions as string[]).slice().sort();
    };
    // A draft can be deployed (app.control) and deleted (app.delete).
    expect(await actions(h.a, plain)).toEqual(["stack.delete", "stack.deploy"]);
    expect(await actions(h.a, noControl)).toEqual(["stack.delete"]);
    expect(await actions(h.a, noDelete)).toEqual(["stack.deploy"]);
    expect(await actions(collaborator, granted)).toEqual(["stack.deploy"]);

    // Each button the page withholds is a refusal on its route, and the one it offers is accepted.
    const deploy = (c: HarnessCustomer, stackId: string) => h.call(c.token, "POST", `${root(c)}/${stackId}/deploy`, {}, idem());
    expect([(await deploy(h.a, noControl)).status]).toEqual([403]);
    expect((await deploy(h.a, noDelete)).status).toBe(202);
    expect((await deploy(collaborator, granted)).status).toBe(202);
  });

  it("the page of an application says what its caller may change on it: a grant or a denial on that application decides `can` (issue #217)", async () => {
    const owner = await h.addMember(h.a.orgId, "role_customer_owner");
    const collaborator = await h.addMember(h.a.orgId, "role_customer_collaborator");
    const [plain, updateDenied, controlDenied, bothDenied, readUpdate, readControl] = [
      await draft(),
      await draft(),
      await draft(),
      await draft(),
      await draft(),
      await draft(),
    ];
    await grant(owner.userId, updateDenied, ["app.update"], "deny");
    await grant(h.a.userId, controlDenied, ["app.control"], "deny");
    await grant(owner.userId, bothDenied, ["app.update", "app.control"], "deny");
    await grant(collaborator.userId, readUpdate, ["app.read", "app.update"], "allow");
    await grant(collaborator.userId, readControl, ["app.read", "app.control"], "allow");

    const can = async (c: HarnessCustomer, stackId: string) => {
      const res = await get(c, stackId);
      expect(res.status, res.raw).toBe(200);
      return res.body.data.can as { update: boolean; control: boolean };
    };
    // The owner's role gives both; a sibling that no grant names answers the same.
    expect(await can(h.a, plain)).toEqual({ update: true, control: true });
    expect(await can(owner, plain)).toEqual({ update: true, control: true });
    // A denial on this application takes away the one permission it names, for the member it names, and nothing else.
    expect(await can(owner, updateDenied)).toEqual({ update: false, control: true });
    expect(await can(h.a, updateDenied)).toEqual({ update: true, control: true });
    expect(await can(h.a, controlDenied)).toEqual({ update: true, control: false });
    expect(await can(owner, bothDenied)).toEqual({ update: false, control: false });
    // The collaborator's role gives no `app.*`: only what a grant on this application gives, only there.
    expect(await can(collaborator, readUpdate)).toEqual({ update: true, control: false });
    expect(await can(collaborator, readControl)).toEqual({ update: false, control: true });

    // Each `false` is a refusal on a route the buttons call, and each `true` is not one.
    const secret = (c: HarnessCustomer, stackId: string) => h.call(c.token, "POST", `${root(c)}/${stackId}/secrets`, { parameterKey: "app_secret", value: "first-value" }, idem());
    const schedule = (c: HarnessCustomer, stackId: string) => h.call(c.token, "PUT", `${root(c)}/${stackId}/tasks/save/schedule`, {}, idem());
    expect([(await secret(owner, updateDenied)).status, code(await secret(owner, updateDenied))]).toEqual([403, "PERMISSION_DENIED"]);
    expect([(await schedule(h.a, controlDenied)).status, code(await schedule(h.a, controlDenied))]).toEqual([403, "PERMISSION_DENIED"]);
    expect((await secret(collaborator, readUpdate)).status).toBe(200);
    expect(code(await schedule(collaborator, readUpdate))).toBe("PERMISSION_DENIED");
    expect(code(await schedule(collaborator, readControl))).not.toBe("PERMISSION_DENIED");
  });

  describe("tasks: «Run now» is offered by the grants on that application, as the run route will answer (issue #156)", () => {
    let tasked: string;
    beforeAll(async () => {
      // A built-in worker with its store (images on the code allowlist, so the simulator runs it), plus one task.
      const source = `${APP_BUILT_IN_TEMPLATES[1]!.source.trimEnd()}
x-hp-tasks:
  - key: save
    label: Save the data now
    service: storage
    command: ["valkey-cli", "BGSAVE"]
`;
      tasked = (await h.publish(source)).versionId;
    }, 60_000);

    /** An application of the customer, installed and running through the simulator. */
    async function running(): Promise<string> {
      const worker = h.app.nestApp.get(OutboxWorkerService);
      const created = await h.call(h.a.token, "POST", root(), { templateVersionId: tasked, name: `grt-${randomUUID().slice(0, 8)}`, deploy: true }, idem());
      expect(created.status, created.raw).toBe(202);
      const stackId = created.body.data.stackId as string;
      const status = async () => (await h.dbClient.db.select().from(appStacks).where(eq(appStacks.id, stackId)))[0]!.status;
      for (let round = 0; round < 10 && (await status()) !== "running"; round += 1) await worker.processPendingOnce();
      expect(await status()).toBe("running");
      return stackId;
    }
    const runState = async (c: HarnessCustomer, stackId: string) => {
      const res = await get(c, stackId, "/tasks");
      expect(res.status, res.raw).toBe(200);
      return res.body.data.run as { allowed: boolean; reason: string | null };
    };
    const run = (c: HarnessCustomer, stackId: string) => h.call(c.token, "POST", `${root(c)}/${stackId}/tasks/save/runs`, {}, idem());

    it("a collaborator granted `app.control` on the application reads the run on offer, and the run is accepted", async () => {
      const collaborator = await h.addMember(h.a.orgId, "role_customer_collaborator");
      const granted = await running();
      await grant(collaborator.userId, granted, ["app.read", "app.control"], "allow");
      expect(await runState(collaborator, granted)).toEqual({ allowed: true, reason: null });
      expect((await run(collaborator, granted)).status).toBe(202);
    }, 120_000);

    it("an owner denied `app.control` on the application reads it forbidden and the run is a 403; a sibling of the customer still offers the run", async () => {
      const [denied, sibling] = [await running(), await running()];
      await grant(h.a.userId, denied, ["app.control"], "deny");
      expect(await runState(h.a, denied)).toEqual({ allowed: false, reason: "forbidden" });
      const refused = await run(h.a, denied);
      expect([refused.status, code(refused)], refused.raw).toEqual([403, "PERMISSION_DENIED"]);
      expect(await runState(h.a, sibling)).toEqual({ allowed: true, reason: null });
      expect((await run(h.a, sibling)).status).toBe(202);
    }, 120_000);
  });

  describe("links: the application of the route and the database the body names", () => {
    const connect = (c: HarnessCustomer, applicationId: string, databaseStackId: unknown) =>
      h.call(c.token, "POST", `${root(c)}/${applicationId}/links`, { databaseStackId });
    const links = () => h.dbClient.db.select().from(appStackLinks);

    it("a database the caller is denied cannot be linked to; another database of the customer can, and a foreign or unknown one stays a 404", async () => {
      const application = await draft(web);
      const [updateDenied, readDenied, open] = [await draft(valkey), await draft(valkey), await draft(valkey)];
      await grant(h.a.userId, updateDenied, ["app.update"], "deny");
      await grant(h.a.userId, readDenied, ["app.read"], "deny");

      for (const [database, permission] of [
        [updateDenied, "app.update"],
        [readDenied, "app.read"],
      ] as const) {
        const before = await h.counts();
        const linksBefore = (await links()).length;
        const seen = await auditIds();
        const res = await connect(h.a, application, database);
        expect([res.status, code(res)], res.raw).toEqual([403, "PERMISSION_DENIED"]);
        const rows = await auditSince(seen);
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({ action: permission, targetType: "app_stack", targetId: database, organizationId: h.a.orgId, actorId: h.a.userId });
        expect((rows[0]!.details as Json).outcome).toBe("denied");
        expect((await links()).length).toBe(linksBefore);
        const after = await h.counts();
        expect({ ...after, audit_events: 0 }).toEqual({ ...before, audit_events: 0 });
      }

      const linked = await connect(h.a, application, open);
      expect(linked.status, linked.raw).toBe(201);
      expect(linked.body.data.links).toEqual([expect.objectContaining({ databaseStackId: open, applicationStackId: application })]);

      // Neither a foreign database nor an unknown one is told apart from a missing one.
      const foreign = await h.call(h.b.token, "POST", `${root(h.b)}/${await draftOf(h.b, valkey)}/links`, { databaseStackId: open });
      expect([foreign.status, code(foreign)]).toEqual([404, "NOT_FOUND"]);
      for (const unknown of [ZERO("stk"), `stk_${"f".repeat(24)}`]) {
        const seenUnknown = await auditIds();
        const res = await connect(h.a, application, unknown);
        expect([res.status, code(res)], res.raw).toEqual([404, "NOT_FOUND"]);
        expect(await auditSince(seenUnknown)).toEqual([]);
      }
    });

    const disconnect = (c: HarnessCustomer, stackId: string, linkId: string) => h.call(c.token, "DELETE", `${root(c)}/${stackId}/links/${linkId}`, {});
    const stateOf = async (linkId: string) => (await links()).find((l) => l.id === linkId)?.state;

    /** An application and a database of the customer, joined by a link. */
    async function pair(): Promise<{ application: string; database: string; linkId: string }> {
      const [application, database] = [await draft(web), await draft(valkey)];
      const made = await connect(h.a, application, database);
      expect(made.status, made.raw).toBe(201);
      return { application, database, linkId: made.body.data.links[0].id as string };
    }

    it("a link is removed only by a caller who may update both of its applications, from either side, with one denied row when not", async () => {
      const { application, database, linkId } = await pair();
      // A link in use: the remove that follows has to be the one that takes it away.
      await h.dbClient.db.update(appStackLinks).set({ state: "active" }).where(eq(appStackLinks.id, linkId));

      // Whichever application the caller is denied, the other one is the route's own and open.
      for (const [denied, from] of [
        [database, application],
        [application, database],
      ] as const) {
        await h.dbClient.db.delete(resourceGrants);
        await grant(h.a.userId, denied, ["app.update"], "deny");
        const before = await h.counts();
        const seen = await auditIds();
        const res = await disconnect(h.a, from, linkId);
        expect([res.status, code(res)], res.raw).toEqual([403, "PERMISSION_DENIED"]);
        const rows = await auditSince(seen);
        // The row names the application the caller was refused on, as the refusal on the database of a connect does.
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({ action: "app.update", targetType: "app_stack", targetId: denied, organizationId: h.a.orgId, actorId: h.a.userId });
        expect((rows[0]!.details as Json).outcome).toBe("denied");
        expect(await stateOf(linkId)).toBe("active");
        const after = await h.counts();
        expect({ ...after, audit_events: 0 }).toEqual({ ...before, audit_events: 0 });
      }

      // Nothing denied: either side removes it.
      await h.dbClient.db.delete(resourceGrants);
      const fromDatabase = await disconnect(h.a, database, linkId);
      expect(fromDatabase.status, fromDatabase.raw).toBe(200);
      expect(fromDatabase.body.data.links).toEqual([]);
      const again = await pair();
      const fromApplication = await disconnect(h.a, again.application, again.linkId);
      expect(fromApplication.status, fromApplication.raw).toBe(200);
      expect(fromApplication.body.data.links).toEqual([]);
    });

    it("a link that is not there, is already being removed, or joins an application that is deleted keeps the answer it had", async () => {
      const open = await pair();
      await grant(h.a.userId, open.database, ["app.update"], "deny");
      // No such link: a 404 and no denied row, whatever the caller may do with the other application.
      const seen = await auditIds();
      const unknown = await disconnect(h.a, open.application, ZERO("slnk"));
      expect([unknown.status, code(unknown)]).toEqual([404, "NOT_FOUND"]);
      expect(await auditSince(seen)).toEqual([]);

      // Being removed: marking it again changes nothing, so nothing is refused.
      await h.dbClient.db.update(appStackLinks).set({ state: "removing" }).where(eq(appStackLinks.id, open.linkId));
      const removing = await disconnect(h.a, open.application, open.linkId);
      expect(removing.status, removing.raw).toBe(200);

      // The other application is deleted: the link is the pass's to take away, whoever asks.
      const deleted = await pair();
      await grant(h.a.userId, deleted.database, ["app.update"], "deny");
      await h.dbClient.db.update(appStacks).set({ status: "deleted", deletedAt: new Date() }).where(eq(appStacks.id, deleted.database));
      const gone = await disconnect(h.a, deleted.application, deleted.linkId);
      expect(gone.status, gone.raw).toBe(200);
    });

    it("a link that was being removed when it was read is marked only if it still is; otherwise the other application is asked, as for any link", async () => {
      const service = h.app.nestApp.get(AppStackLinksService);
      const original = service.otherSide.bind(service);
      /** A disconnect from the application, in which `between` runs after the route has read the link and before it marks it. */
      const racing = async (application: string, linkId: string, between: () => Promise<void>) => {
        const spy = vi.spyOn(service, "otherSide").mockImplementationOnce(async (stack, id) => {
          const read = await original(stack, id);
          await between();
          return read;
        });
        try {
          return await disconnect(h.a, application, linkId);
        } finally {
          spy.mockRestore();
        }
      };
      const takenBack = (linkId: string) => async (): Promise<void> => {
        await h.dbClient.db.update(appStackLinks).set({ state: "pending" }).where(eq(appStackLinks.id, linkId));
      };

      // A connect takes the link back after the read, and the caller is denied the database: nothing is marked, and the
      // denial is the answer, with its one row.
      const denied = await pair();
      await h.dbClient.db.update(appStackLinks).set({ state: "removing" }).where(eq(appStackLinks.id, denied.linkId));
      await grant(h.a.userId, denied.database, ["app.update"], "deny");
      const before = await h.counts();
      const seen = await auditIds();
      const refused = await racing(denied.application, denied.linkId, takenBack(denied.linkId));
      expect([refused.status, code(refused)], refused.raw).toEqual([403, "PERMISSION_DENIED"]);
      expect(await stateOf(denied.linkId)).toBe("pending");
      const rows = await auditSince(seen);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ action: "app.update", targetType: "app_stack", targetId: denied.database, actorId: h.a.userId });
      expect((rows[0]!.details as Json).outcome).toBe("denied");
      expect({ ...(await h.counts()), audit_events: 0 }).toEqual({ ...before, audit_events: 0 });

      // The same race for a caller who may update both: the link is removed, by the second try.
      await h.dbClient.db.delete(resourceGrants);
      await h.dbClient.db.update(appStackLinks).set({ state: "removing" }).where(eq(appStackLinks.id, denied.linkId));
      const allowed = await racing(denied.application, denied.linkId, takenBack(denied.linkId));
      expect(allowed.status, allowed.raw).toBe(200);
      // Marked, and then taken away by the pass of a database that is not installed: it is not the pending link of the connect.
      expect(await stateOf(denied.linkId)).not.toBe("pending");

      // The pass settles the link after the read: it is not there, which is a 404 as it is for any link that is not.
      const settled = await pair();
      await h.dbClient.db.update(appStackLinks).set({ state: "removing" }).where(eq(appStackLinks.id, settled.linkId));
      const gone = await racing(settled.application, settled.linkId, async () => {
        await h.dbClient.db.delete(appStackLinks).where(eq(appStackLinks.id, settled.linkId));
      });
      expect([gone.status, code(gone)], gone.raw).toEqual([404, "NOT_FOUND"]);
    });

    // Issue #251: the search reads the customer's databases by name, a page of LINK_CANDIDATES_LIMIT at a time; what the caller
    // may do with a database is the policy engine's answer in memory, so a database that is denied takes no place in it.
    describe("the search for the databases to offer", () => {
      /** Databases that sort before every other one of the customer (a name of their own), copied from a real one. */
      async function fillers(count: number, id: (i: number) => string, status: "draft" | "deleting" = "draft"): Promise<string[]> {
        const [base] = await h.dbClient.db.select().from(appStacks).where(eq(appStacks.id, target));
        const rows = Array.from({ length: count }, (_, i) => ({
          ...base!,
          id: id(i),
          name: `aaa-bound-${String(i).padStart(4, "0")}`,
          idempotencyKey: null,
          requestHash: null,
          status,
        }));
        // One statement carries at most 65,535 values.
        for (let at = 0; at < rows.length; at += 500) await h.dbClient.db.insert(appStacks).values(rows.slice(at, at + 500));
        return rows.map((row) => row.id);
      }
      const bound = (i: number) => `stk_${"b".repeat(20)}${String(i).padStart(4, "0")}`;
      async function denyAll(ids: readonly string[], permission: PermissionKey): Promise<void> {
        const rows = ids.map((id) => ({ id: `rg_${randomUUID()}`, organizationId: h.a.orgId, principalUserId: h.a.userId, resourceId: id, permission, effect: "deny" as const }));
        for (let at = 0; at < rows.length; at += 1000) await h.dbClient.db.insert(resourceGrants).values(rows.slice(at, at + 1000));
      }
      let application: string;
      let target: string;
      /** The application, and the one database to be found: it sorts right after the fillers, ahead of the databases other tests left. */
      async function setUp(): Promise<void> {
        application = await draft(web);
        target = await draft(valkey);
        await h.dbClient.db.update(appStacks).set({ name: "aab-target" }).where(eq(appStacks.id, target));
      }
      afterEach(async () => {
        await h.dbClient.db.update(appStacks).set({ status: "deleted", deletedAt: new Date() }).where(eq(appStacks.id, target));
      });
      const offered = async () => ((await get(h.a, application, "/links")).body.data.candidates as Json[]).map((c) => c.stackId as string);
      const clean = async (ids: readonly string[]) => {
        await h.dbClient.db.delete(resourceGrants);
        await h.dbClient.db.delete(appStacks).where(inArray(appStacks.id, [...ids]));
      };

      it("a database the caller may not read, or may read and not update, takes no place: the one after 500 of them is offered", async () => {
        await setUp();
        const ids = await fillers(LINK_CANDIDATES_LIMIT, bound, "deleting");
        try {
          // Being deleted, they are not read at all.
          expect(await offered()).toContain(target);

          // Not read by this caller: they are the first 500 by name and the target is the 501st, which a second page reaches.
          await h.dbClient.db.update(appStacks).set({ status: "draft" }).where(inArray(appStacks.id, ids));
          await denyAll(ids, "app.read");
          const unreadable = await offered();
          expect(unreadable).toContain(target);
          expect(unreadable).not.toContain(ids[0]);

          // Read and not updated: a connect asks both, and the caller may update the application, so they are not offered either.
          await h.dbClient.db.delete(resourceGrants);
          await denyAll(ids, "app.update");
          const unwritable = await offered();
          expect(unwritable).toContain(target);
          expect(unwritable).not.toContain(ids[0]);
        } finally {
          await clean(ids);
        }
        expect(await offered()).toContain(target);
      });

      it("at most 500 databases are checked for an address, and one that cannot take a link takes a place among them", async () => {
        await setUp();
        // An id this short names no address (appStackLinkAlias), so no revision or template is read for it.
        const ids = await fillers(LINK_CANDIDATES_LIMIT, (i) => `stk_u${String(i).padStart(4, "0")}`);
        try {
          expect(await offered()).not.toContain(target);
          // One check fewer: the target is the 500th check made.
          await h.dbClient.db.delete(appStacks).where(eq(appStacks.id, ids[0]!));
          expect(await offered()).toContain(target);
        } finally {
          await clean(ids);
        }
      });

      it("the search stops after LINK_CANDIDATES_SEARCH_MAX databases: the one after them is not offered", async () => {
        await setUp();
        const ids = await fillers(LINK_CANDIDATES_SEARCH_MAX, bound);
        try {
          await denyAll(ids, "app.read");
          expect(await offered()).not.toContain(target);
          // One database fewer: the target is the last one read.
          await h.dbClient.db.delete(appStacks).where(eq(appStacks.id, ids[ids.length - 1]!));
          expect(await offered()).toContain(target);
        } finally {
          await clean(ids);
        }
      });
    });

    it("a suspended customer's application still lists the databases the caller may read, and a connect answers the suspension", async () => {
      const application = await draft(web);
      const [open, readDenied] = [await draft(valkey), await draft(valkey)];
      await grant(h.a.userId, readDenied, ["app.read"], "deny");
      // Every change is refused for such a customer, so no database is `app.update`-able: the page offers what can be read.
      await h.dbClient.db.update(organizations).set({ status: "suspended" }).where(eq(organizations.id, h.a.orgId));
      try {
        const page = await get(h.a, application, "/links");
        expect(page.status, page.raw).toBe(200);
        const offered = (page.body.data.candidates as Json[]).map((c) => c.stackId as string);
        expect(offered).toContain(open);
        expect(offered).not.toContain(readDenied);
        const refused = await connect(h.a, application, open);
        expect([refused.status, code(refused)], refused.raw).toEqual([403, "ORGANIZATION_SUSPENDED"]);
      } finally {
        await h.dbClient.db.update(organizations).set({ status: "active" }).where(eq(organizations.id, h.a.orgId));
      }
      // Active again: the same page offers the database, and a connect is accepted.
      expect(((await get(h.a, application, "/links")).body.data.candidates as Json[]).map((c) => c.stackId)).toContain(open);
      expect((await connect(h.a, application, open)).status).toBe(201);
    });

    it("the list of an application still names the database of a link the caller is denied, and offers only the databases create accepts", async () => {
      const application = await draft(web);
      const [updateDenied, readDenied, open, linked] = [await draft(valkey), await draft(valkey), await draft(valkey), await draft(valkey)];
      const made = await connect(h.a, application, linked);
      expect(made.status, made.raw).toBe(201);
      const names = async (stackId: string) => {
        const res = await get(h.a, stackId, "/links");
        expect(res.status, res.raw).toBe(200);
        return res.body.data as Json;
      };
      // Other tests of the file leave databases of the customer: only the ones made here count.
      const mine = new Set([updateDenied, readDenied, open, linked]);
      const offered = async () => ((await names(application)).candidates as Json[]).map((c) => c.stackId as string).filter((id) => mine.has(id));
      expect((await offered()).sort()).toEqual([open, readDenied, updateDenied].sort());

      await grant(h.a.userId, updateDenied, ["app.update"], "deny");
      await grant(h.a.userId, readDenied, ["app.read"], "deny");
      await grant(h.a.userId, linked, ["app.read", "app.update"], "deny");

      const page = await names(application);
      // Only what a connect accepts: a database the caller may read and update.
      expect(await offered()).toEqual([open]);
      const connectable = await connect(h.a, application, open);
      expect(connectable.status, connectable.raw).toBe(201);
      for (const database of [updateDenied, readDenied]) expect((await connect(h.a, application, database)).status).toBe(403);
      // The link still names the database it joins: reading the application is enough.
      expect(page.links).toEqual([expect.objectContaining({ databaseStackId: linked, databaseName: expect.any(String), applicationStackId: application })]);
    });
  });

  describe("the list of applications leaves out one the caller is denied, and the limit still counts it (issue #215)", () => {
    const list = (c: HarnessCustomer, query = "limit=100") => h.call(c.token, "GET", `${root(c)}?${query}`);
    const idsOf = (res: Reply) => (res.body.data as Json[]).map((s) => s.id as string);
    const liveCount = async () =>
      (await h.dbClient.db.select({ id: appStacks.id }).from(appStacks).where(and(eq(appStacks.organizationId, h.a.orgId), isNull(appStacks.deletedAt)))).length;
    /** The customer's count of applications as the administrator's read model shows it: the one the limit is read against. */
    const limitCount = async () =>
      ((await h.call(h.adminToken, "GET", "/v1/admin/sites")).body.data.customers as Json[]).find((c) => c.organizationId === h.a.orgId)!.appStackCount as number;
    /** Three applications; the list shows the newest first, so it reads `newer`, `denied`, `older`. */
    async function three() {
      const older = await draft();
      const denied = await draft();
      const newer = await draft();
      return { older, denied, newer };
    }

    it("an owner denied `app.read` on one application does not find it in the rows, the total or the paging, and a cursor naming it gives an empty page", async () => {
      const { older, denied, newer } = await three();
      const before = await list(h.a);
      expect(before.status, before.raw).toBe(200);
      const everyone = idsOf(before);
      expect(everyone).toEqual(expect.arrayContaining([newer, denied, older]));
      expect(before.body.meta.total).toBe(everyone.length);

      await grant(h.a.userId, denied, ["app.read"], "deny");

      const after = await list(h.a);
      expect(after.status, after.raw).toBe(200);
      expect(idsOf(after)).toEqual(everyone.filter((id) => id !== denied));
      expect(after.body.meta.total).toBe(everyone.length - 1);
      expect(after.raw).not.toContain(denied);

      // A page of one steps over it: after the newer one comes the older one.
      const first = await list(h.a, "limit=1");
      expect([idsOf(first), first.body.page]).toEqual([[newer], { nextCursor: newer, hasMore: true }]);
      const second = await list(h.a, `limit=1&cursor=${newer}`);
      expect(idsOf(second)).toEqual([older]);

      // A cursor naming it is a cursor that names nothing: an empty page, with the total of what the caller may open.
      const named = await list(h.a, `limit=100&cursor=${denied}`);
      expect(named.status, named.raw).toBe(200);
      expect(named.body.data).toEqual([]);
      expect(named.body.page).toEqual({ nextCursor: null, hasMore: false });
      expect(named.body.meta.total).toBe(everyone.length - 1);
    });

    it("a caller with no denial on it sees every application, and so does the owner when another member is the one denied", async () => {
      const { older, denied, newer } = await three();
      const second = await h.addMember(h.a.orgId, "role_customer_owner");
      await grant(second.userId, denied, ["app.read"], "deny");

      const owner = await list(h.a);
      expect(owner.status, owner.raw).toBe(200);
      expect(idsOf(owner)).toEqual(expect.arrayContaining([newer, denied, older]));
      expect(idsOf(owner).indexOf(newer)).toBeLessThan(idsOf(owner).indexOf(denied));
      expect(idsOf(owner).indexOf(denied)).toBeLessThan(idsOf(owner).indexOf(older));
      expect(owner.body.meta.total).toBe(idsOf(owner).length);
      expect(owner.body.meta.total).toBe(await liveCount());
      expect(idsOf(await list(h.a, `limit=1&cursor=${newer}`))).toEqual([denied]);

      // The member it is denied to does not find it.
      const denial = await list(second);
      expect(denial.status, denial.raw).toBe(200);
      expect(idsOf(denial)).toEqual(idsOf(owner).filter((id) => id !== denied));
      expect(denial.body.meta.total).toBe(owner.body.meta.total - 1);
    });

    it("the customer's count of applications and the limit read against it still count the one the caller is denied", async () => {
      const { denied } = await three();
      await grant(h.a.userId, denied, ["app.read"], "deny");
      const live = await liveCount();
      const shown = await list(h.a);
      expect(shown.body.meta.total).toBe(live - 1);
      expect(await limitCount()).toBe(live);

      // At a limit equal to that count the next application is refused: the denied one takes its place.
      const set = await h.call(h.adminToken, "PATCH", `/v1/admin/organizations/${h.a.orgId}/app-stack-limit`, { maxAppStacks: live });
      expect(set.status, set.raw).toBe(200);
      try {
        const over = await h.call(h.a.token, "POST", root(), { templateVersionId: notes, name: `grt-${randomUUID().slice(0, 8)}`, deploy: false }, idem());
        expect([over.status, code(over)], over.raw).toEqual([409, "QUOTA_EXCEEDED"]);
      } finally {
        const reset = await h.call(h.adminToken, "PATCH", `/v1/admin/organizations/${h.a.orgId}/app-stack-limit`, { maxAppStacks: null });
        expect(reset.status, reset.raw).toBe(200);
      }
      expect(await liveCount()).toBe(live);
    });
  });

  /** A draft of another customer. */
  async function draftOf(c: HarnessCustomer, versionId: string): Promise<string> {
    const res = await h.call(c.token, "POST", root(c), { templateVersionId: versionId, name: `grt-${randomUUID().slice(0, 8)}`, deploy: false }, idem());
    expect(res.status, res.raw).toBe(201);
    return res.body.data.stackId as string;
  }
});
