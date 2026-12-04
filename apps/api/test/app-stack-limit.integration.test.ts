import { randomUUID } from "node:crypto";
import { APP_BUILT_IN_TEMPLATES, APP_IMAGE_ALLOWLIST } from "@hosting-panel/contracts";
import {
  AppStackQuotaError,
  auditEvents,
  createDatabaseClient,
  eq,
  hostingAdminScopes,
  membershipRoles,
  memberships,
  organizations,
  platformInstallations,
  resourceQuotas,
  supportAccessGrants,
  users,
  type DatabaseClient,
} from "@hosting-panel/database";
import { InMemoryDockerSimulatorAdapter } from "@hosting-panel/docker-executor";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { appStackQuotaError } from "../src/app-stacks/app-stack-limit.js";
import { hashPassword } from "../src/auth/password.js";
import { SUPPORT_ACCESS_PERMISSIONS } from "../src/auth/support-access.service.js";
import { totpCodeAt } from "../src/auth/totp.js";
import { createServerAdmin, setupInstallation } from "../src/cli/accounts.js";
import { ControlPlaneError } from "../src/common/control-plane.error.js";
import { createControlPlaneApp, type ControlPlaneAppHandle } from "../src/index.js";
import { APP_TEST_ALLOWLIST, startAppStackHarness, type AppStackHarness } from "./fixtures/app-stack-harness.js";
import { skipPasswordChange } from "./fixtures/password-change.js";

const KEY = Buffer.alloc(32, 7);
const PW = "correct horse battery";
const SETUP = { installationName: "Test", hostHostname: "panel.test", hostIpv4: "10.0.0.1" };
const OPS = "org_platform_ops";
const ACTION = "admin.customer.app_stack_limit";
const RESOURCES_ACTION = "admin.customer.resource_limits";

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

describe("per-customer application limit", () => {
  let dbClient: DatabaseClient;
  let app: ControlPlaneAppHandle;
  let adminToken: string;
  let adminId: string;
  let orgId: string;
  let token: string;

  async function login(email: string, password: string, totpSecret?: string): Promise<string> {
    const res = await fetch(`${app.baseUrl!}/v1/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        email,
        password,
        ...(totpSecret ? { totpCode: totpCodeAt(totpSecret, Math.floor(Date.now() / 30_000)) } : {}),
      }),
    });
    return ((await res.json()) as Json).data.accessToken as string;
  }

  async function call(method: string, path: string, as: string | null, body?: unknown): Promise<{ status: number; body: Json }> {
    const res = await fetch(`${app.baseUrl!}${path}`, {
      method,
      headers: {
        ...(as ? { Authorization: `Bearer ${as}` } : {}),
        "Content-Type": "application/json",
        "Idempotency-Key": randomUUID(),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const raw = await res.text();
    return { status: res.status, body: raw ? (JSON.parse(raw) as Json) : {} };
  }

  const patchLimit = (id: string, body: unknown, as: string | null = adminToken) =>
    call("PATCH", `/v1/admin/organizations/${id}/app-stack-limit`, as, body);
  const maxAppStacksOf = async (id: string) =>
    (await dbClient.db.select().from(organizations).where(eq(organizations.id, id)))[0]!.maxAppStacks;
  const audits = () => dbClient.db.select().from(auditEvents).where(eq(auditEvents.action, ACTION));
  const patchResources = (id: string, body: unknown, as: string | null = adminToken) =>
    call("PATCH", `/v1/admin/organizations/${id}/resource-limits`, as, body);
  const quotaOf = async (id: string) =>
    (await dbClient.db.select().from(resourceQuotas).where(eq(resourceQuotas.organizationId, id)))[0];
  const resourceAudits = () => dbClient.db.select().from(auditEvents).where(eq(auditEvents.action, RESOURCES_ACTION));
  const deniedRows = async (userId: string) =>
    (await dbClient.db.select().from(auditEvents).where(eq(auditEvents.actorId, userId))).filter(
      (row) => (row.details as Json | null)?.outcome === "denied",
    );
  /** A user with the given roles in the customer's organisation and, if asked, a hosting_admin scope; logged in. */
  async function userToken(email: string, roleIds: string[], hostingAdmin = false): Promise<{ token: string; userId: string }> {
    const userId = `usr_${randomUUID()}`;
    await dbClient.db.insert(users).values({ id: userId, email, name: email, passwordHash: await hashPassword(PW) });
    if (roleIds.length > 0) {
      const membershipId = `mem_${randomUUID()}`;
      await dbClient.db.insert(memberships).values({ id: membershipId, organizationId: orgId, userId });
      for (const roleId of roleIds) {
        await dbClient.db.insert(membershipRoles).values({ id: `mrl_${randomUUID()}`, membershipId, roleId });
      }
    }
    if (hostingAdmin) {
      const [installation] = await dbClient.db.select().from(platformInstallations);
      await dbClient.db.insert(hostingAdminScopes).values({ id: `has_${randomUUID()}`, userId, installationId: installation!.id });
    }
    return { token: await login(email, PW), userId };
  }

  beforeEach(async () => {
    dbClient = createDatabaseClient({ mode: "pglite" });
    await dbClient.migrate();
    await setupInstallation(dbClient.db, SETUP);
    const admin = await createServerAdmin(dbClient.db, KEY, { email: "admin@x.it", name: "Admin", password: PW });
    app = await createControlPlaneApp({
      listen: true,
      host: "127.0.0.1",
      port: 0,
      databaseClient: dbClient,
      secretsMasterKey: KEY,
      runtimeBackend: "local-simulator",
      dockerExecutor: new InMemoryDockerSimulatorAdapter(),
      autoProcessOutbox: false,
      outboxPollIntervalMs: null,
      driftReconcileIntervalMs: null,
      recoverUnknownOnStart: false,
      // The application limit is a route of the applications: it answers only where they are on.
      appFeatures: { applicationTemplatesAvailable: true, applicationStacksAvailable: true },
    });
    adminToken = await login("admin@x.it", PW, admin.totpSecretBase32);
    adminId = admin.userId;
    const created = await call("POST", "/v1/admin/customer-account", adminToken, {
      organizationName: "Hotel Mario",
      ownerEmail: "mario@hotel.it",
      ownerName: "Hotel Mario",
    });
    expect(created.status).toBe(201);
    await skipPasswordChange(dbClient.db, "mario@hotel.it");
    orgId = created.body.data.organizationId as string;
    token = await login("mario@hotel.it", created.body.data.temporaryPassword as string);
  });

  afterEach(async () => {
    await app.close();
    await dbClient.close();
  });

  describe("PATCH /v1/admin/organizations/:orgId/app-stack-limit", () => {
    it("sets 2, then null, answers the usage and audits { from, to } each time", async () => {
      expect(await maxAppStacksOf(orgId)).toBeNull();
      const set = await patchLimit(orgId, { maxAppStacks: 2 });
      expect(set.status).toBe(200);
      expect(set.body.data).toEqual({ organizationId: orgId, maxAppStacks: 2, usedAppStacks: 0 });
      expect(await maxAppStacksOf(orgId)).toBe(2);

      const [audit] = await audits();
      expect(audit).toMatchObject({ actorId: adminId, organizationId: orgId, targetType: "organization", targetId: orgId });
      expect(audit!.details).toEqual({ outcome: "succeeded", requestId: expect.any(String), from: null, to: 2 });

      const cleared = await patchLimit(orgId, { maxAppStacks: null });
      expect(cleared.status).toBe(200);
      expect(cleared.body.data).toEqual({ organizationId: orgId, maxAppStacks: null, usedAppStacks: 0 });
      expect(await maxAppStacksOf(orgId)).toBeNull();
      expect((await audits()).map((r) => [(r.details as Json).from, (r.details as Json).to])).toEqual(
        expect.arrayContaining([
          [null, 2],
          [2, null],
        ]),
      );
    });

    it.each([[{}], [{ maxAppStacks: -1 }], [{ maxAppStacks: 1001 }], [{ maxAppStacks: 1, extra: true }]])(
      "refuses the body %j with 400 and changes nothing",
      async (body) => {
        expect((await patchLimit(orgId, body)).status).toBe(400);
        expect(await maxAppStacksOf(orgId)).toBeNull();
        expect(await audits()).toEqual([]);
      },
    );

    it("answers 404 for an unknown customer and for platform-ops", async () => {
      expect((await patchLimit("org_nope", { maxAppStacks: 1 })).status).toBe(404);
      expect((await patchLimit(OPS, { maxAppStacks: 1 })).status).toBe(404);
      expect(await audits()).toEqual([]);
    });

    it("refuses anybody but a server administrator and writes nothing", async () => {
      expect((await patchLimit(orgId, { maxAppStacks: 1 }, token)).status).toBe(403);
      expect((await patchLimit(orgId, { maxAppStacks: 1 }, null)).status).toBe(401);
      expect(await maxAppStacksOf(orgId)).toBeNull();
      expect(await audits()).toEqual([]);
    });
  });

  // Issue #171: the administrator sets the processor and memory maxima of the customer's quota row.
  describe("PATCH /v1/admin/organizations/:orgId/resource-limits", () => {
    const body = { maxCpuMilli: 4000, maxMemoryBytes: 8_589_934_592 };

    it("sets both maxima, answers them with the use, touches nothing else and audits the old and the new numbers", async () => {
      const before = (await quotaOf(orgId))!;
      const set = await patchResources(orgId, body);
      expect(set.status).toBe(200);
      expect(set.body.data).toEqual({ organizationId: orgId, ...body, usedCpuMilli: 0, usedMemoryBytes: 0 });
      const after = (await quotaOf(orgId))!;
      expect(after).toMatchObject({ maxCpuMilli: 4000, maxMemoryBytes: "8589934592" });
      expect({ ...after, maxCpuMilli: before.maxCpuMilli, maxMemoryBytes: before.maxMemoryBytes, updatedAt: before.updatedAt }).toEqual(before);

      const [audit] = await resourceAudits();
      expect(audit).toMatchObject({ actorId: adminId, organizationId: orgId, targetType: "organization", targetId: orgId });
      expect(audit!.details).toEqual({
        outcome: "succeeded",
        requestId: expect.any(String),
        from: { maxCpuMilli: before.maxCpuMilli, maxMemoryBytes: Number(before.maxMemoryBytes) },
        to: body,
      });

      const again = await patchResources(orgId, { maxCpuMilli: 2000, maxMemoryBytes: 1_073_741_824 });
      expect(again.status).toBe(200);
      const rows = await resourceAudits();
      expect(rows).toHaveLength(2);
      expect(rows.map((r) => (r.details as Json).to)).toEqual(
        expect.arrayContaining([body, { maxCpuMilli: 2000, maxMemoryBytes: 1_073_741_824 }]),
      );
      expect(rows.map((r) => (r.details as Json).from)).toEqual(
        expect.arrayContaining([body]),
      );
    });

    it("takes the ceilings and the smallest values", async () => {
      for (const limits of [
        { maxCpuMilli: 1_024_000, maxMemoryBytes: 4_398_046_511_104 },
        { maxCpuMilli: 1, maxMemoryBytes: 1 },
      ]) {
        const res = await patchResources(orgId, limits);
        expect(res.status, JSON.stringify(res.body)).toBe(200);
        expect(await quotaOf(orgId)).toMatchObject({ maxCpuMilli: limits.maxCpuMilli, maxMemoryBytes: String(limits.maxMemoryBytes) });
      }
    });

    it("stores a maximum below the use as it is", async () => {
      await dbClient.db
        .update(resourceQuotas)
        .set({ usedCpuMilli: 1500, usedMemoryBytes: "900000000" })
        .where(eq(resourceQuotas.organizationId, orgId));
      const res = await patchResources(orgId, { maxCpuMilli: 1000, maxMemoryBytes: 500_000_000 });
      expect(res.status).toBe(200);
      expect(res.body.data).toEqual({
        organizationId: orgId,
        maxCpuMilli: 1000,
        maxMemoryBytes: 500_000_000,
        usedCpuMilli: 1500,
        usedMemoryBytes: 900_000_000,
      });
      expect(await quotaOf(orgId)).toMatchObject({
        maxCpuMilli: 1000,
        maxMemoryBytes: "500000000",
        usedCpuMilli: 1500,
        usedMemoryBytes: "900000000",
      });
    });

    const valid = { maxCpuMilli: 4000, maxMemoryBytes: 8_589_934_592 };
    it.each([
      ["no body", {}],
      ["no processor", { maxMemoryBytes: 1 }],
      ["no memory", { maxCpuMilli: 1 }],
      ["a processor over the ceiling", { ...valid, maxCpuMilli: 1_024_001 }],
      ["a memory over the ceiling", { ...valid, maxMemoryBytes: 4_398_046_511_105 }],
      ["a zero processor", { ...valid, maxCpuMilli: 0 }],
      ["a zero memory", { ...valid, maxMemoryBytes: 0 }],
      ["a negative processor", { ...valid, maxCpuMilli: -1000 }],
      ["a negative memory", { ...valid, maxMemoryBytes: -1 }],
      ["a fractional processor", { ...valid, maxCpuMilli: 1500.5 }],
      ["a fractional memory", { ...valid, maxMemoryBytes: 1.5 }],
      ["a number as text", { ...valid, maxMemoryBytes: "8589934592" }],
      ["an extra key", { ...valid, maxServices: 5 }],
    ])("refuses %s with VALIDATION_ERROR and changes nothing", async (_what, bad) => {
      const before = await quotaOf(orgId);
      const res = await patchResources(orgId, bad);
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe("VALIDATION_ERROR");
      expect(await quotaOf(orgId)).toEqual(before);
      expect(await resourceAudits()).toEqual([]);
    });

    it("answers 404 for an unknown customer, for platform-ops and for a customer with no quota row, and creates no row", async () => {
      // The route exists: the same call for the customer works while the row is there.
      expect((await patchResources(orgId, body)).status).toBe(200);
      expect(await resourceAudits()).toHaveLength(1);
      expect((await patchResources("org_nope", body)).status).toBe(404);
      expect((await patchResources(OPS, body)).status).toBe(404);
      expect(await dbClient.db.select().from(resourceQuotas).where(eq(resourceQuotas.organizationId, OPS))).toEqual([]);

      await dbClient.db.delete(resourceQuotas).where(eq(resourceQuotas.organizationId, orgId));
      const none = await patchResources(orgId, body);
      expect(none.status).toBe(404);
      expect(none.body.error.code).toBe("NOT_FOUND");
      expect(await quotaOf(orgId)).toBeUndefined();
      expect(await resourceAudits()).toHaveLength(1);
    });

    it("refuses anybody but a server administrator with 403 and one denied row each, and writes nothing", async () => {
      const before = await quotaOf(orgId);
      const hostingAdmin = await userToken("support@x.it", [], true);
      const hostingAdminMember = await userToken("support-member@x.it", ["role_hosting_admin"], true);
      const collaborator = await userToken("collab@hotel.it", ["role_customer_collaborator"]);
      // A support visit held by somebody who is not a server administrator: the grant opens nothing here.
      const visitor = await userToken("visitor@x.it", []);
      await dbClient.db.insert(supportAccessGrants).values({
        id: `sag_${randomUUID()}`,
        organizationId: orgId,
        operatorUserId: visitor.userId,
        approvedByUserId: adminId,
        permissions: [...SUPPORT_ACCESS_PERMISSIONS],
        reason: "a visit",
        expiresAt: new Date(Date.now() + 60_000),
      });
      const [owner] = await dbClient.db.select().from(users).where(eq(users.email, "mario@hotel.it"));
      const who: Array<[string, string, string]> = [
        ["the customer's owner", token, owner!.id],
        ["a collaborator of the customer", collaborator.token, collaborator.userId],
        ["a hosting administrator", hostingAdmin.token, hostingAdmin.userId],
        ["a hosting administrator who is a member", hostingAdminMember.token, hostingAdminMember.userId],
        ["the holder of a support visit", visitor.token, visitor.userId],
      ];
      for (const [name, as, userId] of who) {
        const res = await patchResources(orgId, body, as);
        expect(res.status, name).toBe(403);
        expect(res.body.error.code, name).toBe("PERMISSION_DENIED");
        expect(await deniedRows(userId), name).toHaveLength(1);
      }
      expect((await patchResources(orgId, body, null)).status).toBe(401);
      expect(await quotaOf(orgId)).toEqual(before);
      expect(await resourceAudits()).toEqual([]);
    });
  });

  describe("appStackQuotaError", () => {
    it("maps AppStackQuotaError to QUOTA_EXCEEDED with exactly one STACK_QUOTA_EXCEEDED detail", () => {
      const mapped = appStackQuotaError(new AppStackQuotaError("appStacks", 2, 2));
      expect(mapped).toBeInstanceOf(ControlPlaneError);
      expect(mapped).toMatchObject({
        code: "QUOTA_EXCEEDED",
        details: [{ field: "appStacks", reason: "STACK_QUOTA_EXCEEDED", message: "2 of 2 in use." }],
      });
      expect((mapped as ControlPlaneError).details).toHaveLength(1);
    });

    it.each([
      ["appStacks", "STACK_QUOTA_EXCEEDED", /application limit/],
      ["cpuMilli", "cpu_limit_reached", /more processor than/],
      ["memoryBytes", "memory_limit_reached", /more memory than/],
    ] as const)("keeps one detail for %s and names its own reason (issue #151)", (field, reason, text) => {
      const mapped = appStackQuotaError(new AppStackQuotaError(field, 7, 9)) as ControlPlaneError;
      expect(mapped).toBeInstanceOf(ControlPlaneError);
      expect(mapped.code).toBe("QUOTA_EXCEEDED");
      expect(mapped.message).toMatch(text);
      expect(mapped.details).toEqual([{ field, reason, message: "7 of 9 in use." }]);
    });

    it("passes any other error through", () => {
      const other = new Error("boom");
      expect(appStackQuotaError(other)).toBe(other);
    });
  });
});

describe("what the administrator sees of a customer's application limits (issue #170)", () => {
  let h: AppStackHarness;
  let web: string;

  beforeAll(async () => {
    h = await startAppStackHarness({ allowlist: [...APP_TEST_ALLOWLIST, ...APP_IMAGE_ALLOWLIST] });
    web = (await h.publish(APP_BUILT_IN_TEMPLATES[0]!.source)).versionId;
  }, 120_000);

  afterAll(async () => {
    await h?.close();
  });

  const customers = async () => (await h.call(h.adminToken, "GET", "/v1/admin/sites")).body.data.customers as Json[];

  it("the admin list carries the limit and the count of applications of each customer", async () => {
    const room = { maxServices: 1000, maxCpuMilli: 1_000_000, maxMemoryBytes: String(2 ** 50) };
    await h.dbClient.db.update(resourceQuotas).set(room).where(eq(resourceQuotas.organizationId, h.a.orgId));
    const before = await customers();
    expect(before.map((c) => [c.name, c.maxAppStacks, c.appStackCount])).toEqual([
      ["Bar Luigi", null, 0],
      ["Hotel Mario", null, 0],
    ]);

    const set = await h.call(h.adminToken, "PATCH", `/v1/admin/organizations/${h.a.orgId}/app-stack-limit`, { maxAppStacks: 3 });
    expect(set.status, set.raw).toBe(200);
    for (const name of ["one", "two"]) {
      const made = await h.call(h.a.token, "POST", `/v1/organizations/${h.a.orgId}/app-stacks`, { templateVersionId: web, name, deploy: true }, { "Idempotency-Key": randomUUID() });
      expect(made.status, made.raw).toBe(202);
    }

    const after = await customers();
    expect(after).toEqual([
      expect.objectContaining({ organizationId: h.b.orgId, name: "Bar Luigi", maxAppStacks: null, appStackCount: 0 }),
      expect.objectContaining({ organizationId: h.a.orgId, name: "Hotel Mario", maxAppStacks: 3, appStackCount: 2 }),
    ]);
    // The site limit of the same rows is still there.
    expect(after.map((c) => [c.maxSites, c.siteCount])).toEqual([
      [null, 0],
      [null, 0],
    ]);
  });
});

// Issue #171: a customer's maxima start at the size of the server; the administrator raises them when the server grows.
describe("the administrator sets the processor and memory maxima of a customer (issue #171)", () => {
  let h: AppStackHarness;
  let web: string;

  beforeAll(async () => {
    h = await startAppStackHarness({ allowlist: [...APP_TEST_ALLOWLIST, ...APP_IMAGE_ALLOWLIST] });
    web = (await h.publish(APP_BUILT_IN_TEMPLATES[0]!.source)).versionId;
  }, 120_000);

  afterAll(async () => {
    await h?.close();
  });

  const quota = async (orgId = h.a.orgId) =>
    (await h.dbClient.db.select().from(resourceQuotas).where(eq(resourceQuotas.organizationId, orgId)))[0]!;
  const setMaxima = (orgId: string, body: unknown) => h.call(h.adminToken, "PATCH", `/v1/admin/organizations/${orgId}/resource-limits`, body);
  const install = (name: string) =>
    h.call(h.a.token, "POST", `/v1/organizations/${h.a.orgId}/app-stacks`, { templateVersionId: web, name, deploy: true }, { "Idempotency-Key": randomUUID() });
  const refusal = (res: { status: number; body: Json }, field: string, reason: string) => {
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe("QUOTA_EXCEEDED");
    expect(res.body.error.details).toEqual([expect.objectContaining({ field, reason })]);
  };

  it("an install refused for memory is accepted once the administrator raises the maximum", async () => {
    // Room for everything but memory: the maximum is what one application already uses.
    expect((await install("first")).status).toBe(202);
    const used = await quota();
    expect(BigInt(used.usedMemoryBytes)).toBeGreaterThan(0n);
    await h.dbClient.db
      .update(resourceQuotas)
      .set({ maxServices: 1000, maxCpuMilli: 1_000_000, maxMemoryBytes: used.usedMemoryBytes })
      .where(eq(resourceQuotas.organizationId, h.a.orgId));

    const before = await h.counts();
    refusal(await install("second"), "memoryBytes", "memory_limit_reached");
    expect(await h.counts()).toEqual(before);

    const raised = await setMaxima(h.a.orgId, { maxCpuMilli: 1_000_000, maxMemoryBytes: Number(used.usedMemoryBytes) + 2 ** 34 });
    expect(raised.status, JSON.stringify(raised.body)).toBe(200);
    expect(raised.body.data).toEqual({
      organizationId: h.a.orgId,
      maxCpuMilli: 1_000_000,
      maxMemoryBytes: Number(used.usedMemoryBytes) + 2 ** 34,
      usedCpuMilli: used.usedCpuMilli,
      usedMemoryBytes: Number(used.usedMemoryBytes),
    });

    const accepted = await install("second");
    expect(accepted.status, JSON.stringify(accepted.body)).toBe(202);
    expect(BigInt((await quota()).usedMemoryBytes)).toBeGreaterThan(BigInt(used.usedMemoryBytes));
  });

  it("a maximum below the use is stored, the running application keeps its charge, and only the next install is refused", async () => {
    const roomy = await setMaxima(h.a.orgId, { maxCpuMilli: 1_000_000, maxMemoryBytes: 2 ** 40 });
    expect(roomy.status, JSON.stringify(roomy.body)).toBe(200);
    const used = await quota();
    expect(used.usedCpuMilli).toBeGreaterThan(1);
    expect(BigInt(used.usedMemoryBytes)).toBeGreaterThan(1n);

    const low = await setMaxima(h.a.orgId, { maxCpuMilli: 1, maxMemoryBytes: 2 ** 40 });
    expect(low.status).toBe(200);
    expect(low.body.data).toMatchObject({ maxCpuMilli: 1, usedCpuMilli: used.usedCpuMilli });
    const beforeCpu = await h.counts();
    refusal(await install("over-cpu"), "cpuMilli", "cpu_limit_reached");
    expect(await h.counts()).toEqual(beforeCpu);

    expect((await setMaxima(h.a.orgId, { maxCpuMilli: 1_000_000, maxMemoryBytes: 1 })).status).toBe(200);
    const beforeMemory = await h.counts();
    refusal(await install("over-memory"), "memoryBytes", "memory_limit_reached");
    expect(await h.counts()).toEqual(beforeMemory);
    expect(await quota()).toMatchObject({ usedCpuMilli: used.usedCpuMilli, usedMemoryBytes: used.usedMemoryBytes });
  });

  it("the admin list carries the maxima and the use of each customer, null for one with no quota row", async () => {
    // The harness allocates customer B through the product, so it has a quota row: take it away to make a customer without one.
    await h.dbClient.db.delete(resourceQuotas).where(eq(resourceQuotas.organizationId, h.b.orgId));
    const set = await setMaxima(h.a.orgId, { maxCpuMilli: 6000, maxMemoryBytes: 12_884_901_888 });
    expect(set.status).toBe(200);
    const used = await quota();
    const list = (await h.call(h.adminToken, "GET", "/v1/admin/sites")).body.data.customers as Json[];
    const row = (name: string) => list.find((c) => c.name === name)!;
    expect(row("Hotel Mario")).toMatchObject({
      maxCpuMilli: 6000,
      maxMemoryBytes: 12_884_901_888,
      usedCpuMilli: used.usedCpuMilli,
      usedMemoryBytes: Number(used.usedMemoryBytes),
    });
    expect(row("Bar Luigi")).toMatchObject({ maxCpuMilli: null, maxMemoryBytes: null, usedCpuMilli: null, usedMemoryBytes: null });
    // Customer B has no quota row: the route answers 404 and creates none.
    const none = await setMaxima(h.b.orgId, { maxCpuMilli: 6000, maxMemoryBytes: 12_884_901_888 });
    expect(none.status).toBe(404);
    expect(await h.dbClient.db.select().from(resourceQuotas).where(eq(resourceQuotas.organizationId, h.b.orgId))).toEqual([]);
  });
});

// Issue #378: a server without applications has no application to limit. The processor and memory maxima are not
// applications' alone (the quota reservation route of a server administrator checks demands against them, and the
// customer's quota shows them), so that route stays open.
describe("the application limit of a customer on a server without applications (issue #378)", () => {
  let h: AppStackHarness;
  const LIMIT = "app-stack-limit";
  const path = (orgId: string, route: string) => `/v1/admin/organizations/${orgId}/${route}`;
  // The templates flag stays on: the route reads the stacks flag, and a read of the other one would let it through.
  const admin = (route: string, body: unknown, headers: Record<string, string> = { "Idempotency-Key": randomUUID() }) =>
    h.call(h.adminToken, "PATCH", path(h.a.orgId, route), body, headers);
  const maxAppStacksOf = async () =>
    (await h.dbClient.db.select().from(organizations).where(eq(organizations.id, h.a.orgId)))[0]!.maxAppStacks;
  const actions = async (action: string) => (await h.dbClient.db.select().from(auditEvents)).filter((row) => row.action === action);

  beforeAll(async () => {
    h = await startAppStackHarness({ appFeatures: { applicationTemplatesAvailable: true, applicationStacksAvailable: false } });
  }, 120_000);

  afterAll(async () => {
    await h?.close();
  }, 60_000);

  it("answers a server administrator NOT_SUPPORTED, whatever the body, and sets nothing and audits nothing", async () => {
    const before = await h.counts();
    for (const [what, body] of [
      ["a good body", { maxAppStacks: 2 }],
      ["a body that is not valid", { maxAppStacks: -1 }],
      ["a body with an unknown field", { maxAppStacks: 1, extra: true }],
    ] as const) {
      const res = await admin(LIMIT, body);
      expect(res.status, what).toBe(422);
      expect(res.body.error.code, what).toBe("NOT_SUPPORTED");
      expect(res.body.error.details, what).toEqual([expect.objectContaining({ reason: "STACK_UNSUPPORTED_FEATURE" })]);
    }
    expect(await maxAppStacksOf()).toBeNull();
    expect(await actions("admin.customer.app_stack_limit")).toEqual([]);
    expect(await h.counts()).toEqual(before);
  });

  it("still answers 401 without a session and 403 to a customer, with one denied row: the administrator check comes first", async () => {
    const seen = new Set((await h.dbClient.db.select({ id: auditEvents.id }).from(auditEvents)).map((row) => row.id));
    const nobody = await h.call(null, "PATCH", path(h.a.orgId, LIMIT), { maxAppStacks: 2 });
    expect(nobody.status).toBe(401);
    const owner = await h.call(h.a.token, "PATCH", path(h.a.orgId, LIMIT), { maxAppStacks: 2 });
    expect(owner.status).toBe(403);
    const added = (await h.dbClient.db.select().from(auditEvents)).filter((row) => !seen.has(row.id));
    expect(added.map((row) => (row.details as Json).outcome)).toEqual(["denied"]);
    expect(await maxAppStacksOf()).toBeNull();
  });

  it("leaves the processor and memory maxima open: other readers than the applications use them", async () => {
    const set = await admin("resource-limits", { maxCpuMilli: 3000, maxMemoryBytes: 3_221_225_472 });
    expect(set.status, JSON.stringify(set.body)).toBe(200);
    expect(set.body.data).toMatchObject({ organizationId: h.a.orgId, maxCpuMilli: 3000, maxMemoryBytes: 3_221_225_472 });
    expect(await actions("admin.customer.resource_limits")).toHaveLength(1);
  });
});
