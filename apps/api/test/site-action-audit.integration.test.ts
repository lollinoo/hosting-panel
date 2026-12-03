import { randomUUID } from "node:crypto";
import {
  auditEvents,
  createDatabaseClient,
  eq,
  operations,
  serviceInstances,
  sites,
  sql,
  stackRevisions,
  type DatabaseClient,
} from "@hosting-panel/database";
import { InMemoryDockerSimulatorAdapter } from "@hosting-panel/docker-executor";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { totpCodeAt } from "../src/auth/totp.js";
import { createServerAdmin, setupInstallation } from "../src/cli/accounts.js";
import { createControlPlaneApp, type ControlPlaneAppHandle } from "../src/index.js";
import { skipPasswordChange } from "./fixtures/password-change.js";

// #320: a site action's audit row is written in the transaction that queues the operation, and only for a new request.

const KEY = Buffer.alloc(32, 7);
const PW = "correct horse battery";
const SETUP = { installationName: "Test", hostHostname: "panel.test", hostIpv4: "10.0.0.1" };
const SITE = {
  name: "Hotel Bella",
  domain: "hotel.it",
  title: "Hotel Bella Vista",
  adminUser: "admin",
  adminEmail: "admin@hotel.it",
  adminPassword: "canary-Pass-123456",
};

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
type Who = "customer" | "admin";
interface Request {
  readonly as: Who;
  readonly method: string;
  readonly path: string;
  readonly body: unknown;
}
interface Route {
  readonly name: string;
  readonly kind: string;
  readonly action: string;
  /** The setup of the site fails, so it is degraded with a failed provision. */
  readonly failedSetup?: true;
  readonly request: (c: { siteId: string; orgId: string }) => Request;
  /** What the row carries besides the outcome and the operation. */
  readonly details: (c: { siteId: string; orgId: string }) => Json;
}

const actions = (action: string): Route => ({
  name: `customer ${action}`,
  kind: action === "stop" ? "service.stop" : "service.restart",
  action: `site.${action}`,
  request: ({ siteId, orgId }) => ({
    as: "customer",
    method: "POST",
    path: `/v1/organizations/${orgId}/managed-sites/${siteId}/actions`,
    body: { action },
  }),
  details: () => ({}),
});

const ROUTES: readonly Route[] = [
  actions("start"),
  actions("stop"),
  actions("restart"),
  {
    name: "customer retry",
    kind: "site.provision",
    action: "site.retry",
    failedSetup: true,
    request: ({ siteId, orgId }) => ({
      as: "customer",
      method: "POST",
      path: `/v1/organizations/${orgId}/managed-sites/${siteId}/actions`,
      body: { action: "retry" },
    }),
    details: () => ({}),
  },
  {
    name: "customer PHP change",
    kind: "service.deploy",
    action: "site.runtime.change",
    request: ({ siteId, orgId }) => ({
      as: "customer",
      method: "PATCH",
      path: `/v1/organizations/${orgId}/managed-sites/${siteId}/runtime`,
      body: { phpVersion: "8.5" },
    }),
    details: () => ({ phpVersion: "8.5" }),
  },
  {
    name: "customer delete",
    kind: "site.delete",
    action: "site.delete",
    request: ({ siteId, orgId }) => ({
      as: "customer",
      method: "DELETE",
      path: `/v1/organizations/${orgId}/managed-sites/${siteId}`,
      body: { confirmName: SITE.name },
    }),
    details: () => ({}),
  },
  {
    name: "administrator retry",
    kind: "site.provision",
    action: "admin.site.retry",
    failedSetup: true,
    request: ({ siteId }) => ({ as: "admin", method: "POST", path: `/v1/admin/sites/${siteId}/actions`, body: { action: "retry" } }),
    details: () => ({}),
  },
  {
    name: "administrator delete",
    kind: "site.delete",
    action: "admin.site.delete",
    request: ({ siteId }) => ({ as: "admin", method: "DELETE", path: `/v1/admin/sites/${siteId}`, body: { confirmName: SITE.name } }),
    details: () => ({}),
  },
  {
    name: "administrator create",
    kind: "site.provision",
    action: "admin.site.create",
    request: () => ({
      as: "admin",
      method: "POST",
      path: "/v1/admin/sites",
      body: { ...SITE, name: "Bar Sport", domain: "bar.it", ownerOrganizationId: null },
    }),
    details: () => ({ owner: null }),
  },
  {
    name: "administrator move to another customer",
    kind: "site.reassign",
    action: "admin.site.reassign",
    request: ({ siteId }) => ({ as: "admin", method: "POST", path: `/v1/admin/sites/${siteId}/owner`, body: { ownerOrganizationId: null } }),
    details: ({ orgId }) => ({ from: orgId }),
  },
];

describe("a site action is queued and audited in one transaction (#320)", () => {
  let dbClient: DatabaseClient;
  let app: ControlPlaneAppHandle;
  let sim: InMemoryDockerSimulatorAdapter;
  let tokens: Record<Who, string>;
  let orgId: string;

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

  async function send(request: Request, key: string): Promise<{ status: number; body: Json }> {
    const res = await fetch(`${app.baseUrl!}${request.path}`, {
      method: request.method,
      headers: { Authorization: `Bearer ${tokens[request.as]}`, "Content-Type": "application/json", "Idempotency-Key": key },
      body: JSON.stringify(request.body),
    });
    const raw = await res.text();
    return { status: res.status, body: raw ? (JSON.parse(raw) as Json) : {} };
  }

  async function createSite(): Promise<string> {
    const res = await send(
      { as: "customer", method: "POST", path: `/v1/organizations/${orgId}/managed-sites`, body: SITE },
      randomUUID(),
    );
    expect(res.status).toBe(202);
    await app.outboxWorker.processPendingOnce();
    return res.body.data.siteId as string;
  }

  beforeEach(async () => {
    dbClient = createDatabaseClient({ mode: "pglite" });
    await dbClient.migrate();
    await setupInstallation(dbClient.db, SETUP);
    const admin = await createServerAdmin(dbClient.db, KEY, { email: "admin@x.it", name: "Admin", password: PW });
    sim = new InMemoryDockerSimulatorAdapter();
    app = await createControlPlaneApp({
      listen: true,
      host: "127.0.0.1",
      port: 0,
      databaseClient: dbClient,
      secretsMasterKey: KEY,
      runtimeBackend: "local-simulator",
      dockerExecutor: sim,
      autoProcessOutbox: false,
      outboxPollIntervalMs: null,
      driftReconcileIntervalMs: null,
      recoverUnknownOnStart: false,
    });
    const adminToken = await login("admin@x.it", PW, admin.totpSecretBase32);
    const created = await fetch(`${app.baseUrl!}/v1/admin/customer-account`, {
      method: "POST",
      headers: { Authorization: `Bearer ${adminToken}`, "Content-Type": "application/json", "Idempotency-Key": randomUUID() },
      body: JSON.stringify({ organizationName: "Hotel Mario", ownerEmail: "mario@hotel.it", ownerName: "Mario" }),
    });
    expect(created.status).toBe(201);
    const account = ((await created.json()) as Json).data as Json;
    await skipPasswordChange(dbClient.db, "mario@hotel.it");
    orgId = account["organizationId"] as string;
    tokens = { admin: adminToken, customer: await login("mario@hotel.it", account["temporaryPassword"] as string) };
  });

  afterEach(async () => {
    await app.close();
    await dbClient.close();
  });

  const opsOf = (kind: string) => dbClient.db.select().from(operations).where(eq(operations.kind, kind as "site.delete"));
  const rowsOf = (action: string) => dbClient.db.select().from(auditEvents).where(eq(auditEvents.action, action));
  /** Every row a refused request could have written, to show it left none. */
  const snapshot = async () =>
    JSON.stringify([
      await dbClient.db.select().from(sites),
      await dbClient.db.select().from(serviceInstances),
      await dbClient.db.select().from(stackRevisions),
      (await dbClient.db.select().from(operations)).map((o) => o.id),
    ]);
  const refuseAudit = async (action: string | null) => {
    await dbClient.db.execute(sql.raw("DROP TRIGGER IF EXISTS hp_test_fail_audit ON audit_events"));
    if (action === null) return;
    await dbClient.db.execute(
      sql.raw(`CREATE OR REPLACE FUNCTION hp_test_fail_audit() RETURNS trigger AS $$
        BEGIN IF NEW.action = '${action}' THEN RAISE EXCEPTION 'audit refused'; END IF; RETURN NEW; END $$ LANGUAGE plpgsql`),
    );
    await dbClient.db.execute(sql.raw("CREATE TRIGGER hp_test_fail_audit BEFORE INSERT ON audit_events FOR EACH ROW EXECUTE FUNCTION hp_test_fail_audit()"));
  };

  for (const route of ROUTES) {
    describe(route.name, () => {
      async function prepared() {
        if (route.failedSetup) sim.failNextJob("wordpress.install", 1);
        const siteId = await createSite();
        return { siteId, request: route.request({ siteId, orgId }), context: { siteId, orgId } };
      }

      it("a row that cannot be written queues nothing and the answer is an error; the same key then works", async () => {
        const { request } = await prepared();
        await refuseAudit(route.action);
        const before = await snapshot();
        const queuedBefore = (await opsOf(route.kind)).length;

        const refused = await send(request, "key-refused");

        expect(refused.status).toBe(500);
        expect(await snapshot()).toBe(before);
        expect(await opsOf(route.kind)).toHaveLength(queuedBefore);
        expect(await rowsOf(route.action)).toEqual([]);

        await refuseAudit(null);
        const again = await send(request, "key-refused");
        expect(again.status).toBe(202);
        expect(await opsOf(route.kind)).toHaveLength(queuedBefore + 1);
        expect(await rowsOf(route.action)).toHaveLength(1);
      });

      it("a new request queues one operation and writes one row that names it; the same key again writes no second row", async () => {
        const { request, context } = await prepared();
        const queuedBefore = (await opsOf(route.kind)).length;

        const first = await send(request, "key-new");

        expect(first.status).toBe(202);
        expect(await opsOf(route.kind)).toHaveLength(queuedBefore + 1);
        const rows = await rowsOf(route.action);
        expect(rows).toHaveLength(1);
        expect(rows[0]!.details).toMatchObject({ outcome: "succeeded", operationId: first.body.data.operationId, ...route.details(context) });
        expect(rows[0]!.targetId).toBe(first.body.data.siteId);

        const second = await send(request, "key-new");

        expect(second.status).toBe(202);
        expect(second.body.data.operationId).toBe(first.body.data.operationId);
        expect(await opsOf(route.kind)).toHaveLength(queuedBefore + 1);
        expect(await rowsOf(route.action)).toHaveLength(1);
      });
    });
  }
});
