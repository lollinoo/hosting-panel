import { randomUUID } from "node:crypto";
import { APP_BUILT_IN_TEMPLATES, APP_IMAGE_ALLOWLIST } from "@hosting-panel/contracts";
import {
  AppStackQuotaError,
  auditEvents,
  createDatabaseClient,
  eq,
  organizations,
  resourceQuotas,
  type DatabaseClient,
} from "@hosting-panel/database";
import { InMemoryDockerSimulatorAdapter } from "@hosting-panel/docker-executor";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { appStackQuotaError } from "../src/app-stacks/app-stack-limit.js";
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
