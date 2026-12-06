import { randomUUID } from "node:crypto";
import {
  auditEvents,
  createDatabaseClient,
  eq,
  operationSteps,
  operations,
  resolveDecryptedSecretRefs,
  serviceInstances,
  sites,
  type DatabaseClient,
} from "@hosting-panel/database";
import { ExecutorIpcClientError, InMemoryDockerSimulatorAdapter } from "@hosting-panel/docker-executor";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { totpCodeAt } from "../src/auth/totp.js";
import { createServerAdmin, setupInstallation } from "../src/cli/accounts.js";
import { createControlPlaneApp, type ControlPlaneAppHandle } from "../src/index.js";
import { skipPasswordChange } from "./fixtures/password-change.js";

const KEY = Buffer.alloc(32, 7);
const PW = "correct horse battery";
const SETUP = { installationName: "Test", hostHostname: "panel.test", hostIpv4: "10.0.0.1" };
const OPS = "org_platform_ops";
const SITE = {
  name: "Hotel Bella",
  domain: "hotel.it",
  title: "Hotel Bella Vista",
  adminUser: "admin",
  adminEmail: "admin@hotel.it",
  adminPassword: "canary-Pass-123456",
};

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

describe("server administrator site API", () => {
  let dbClient: DatabaseClient;
  let app: ControlPlaneAppHandle;
  let sim: InMemoryDockerSimulatorAdapter;
  let adminToken: string;
  let adminId: string;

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

  async function call(
    method: string,
    path: string,
    as: string,
    body?: unknown,
    key: string = randomUUID(),
  ): Promise<{ status: number; body: Json }> {
    const res = await fetch(`${app.baseUrl!}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${as}`,
        "Content-Type": "application/json",
        "Idempotency-Key": key,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const raw = await res.text();
    return { status: res.status, body: raw ? (JSON.parse(raw) as Json) : {} };
  }

  const run = () => app.outboxWorker.processPendingOnce();
  const adminCreate = (ownerOrganizationId: string | null, site: Json = SITE) =>
    call("POST", "/v1/admin/sites", adminToken, { ...site, ownerOrganizationId });
  const reassign = (siteId: string, ownerOrganizationId: string | null) =>
    call("POST", `/v1/admin/sites/${siteId}/owner`, adminToken, { ownerOrganizationId });
  const opRow = async (id: string) => {
    const [op] = await dbClient.db.select().from(operations).where(eq(operations.id, id));
    const steps = await dbClient.db.select().from(operationSteps).where(eq(operationSteps.operationId, id));
    return { ...op!, steps: Object.fromEntries(steps.map((s) => [s.key, s.status])) };
  };
  const lastSpec = (siteId: string) => sim.deployedSpecs.filter((s) => s.siteId === siteId).at(-1)!;

  async function createCustomer(): Promise<{ orgId: string; token: string }> {
    const created = await call("POST", "/v1/admin/customer-account", adminToken, {
      organizationName: "Hotel Mario",
      ownerEmail: "mario@hotel.it",
      ownerName: "Mario",
    });
    expect(created.status).toBe(201);
    await skipPasswordChange(dbClient.db, "mario@hotel.it");
    return {
      orgId: created.body.data.organizationId as string,
      token: await login("mario@hotel.it", created.body.data.temporaryPassword as string),
    };
  }

  async function createAndRun(owner: string | null, site: Json = SITE): Promise<{ siteId: string; operationId: string }> {
    const res = await adminCreate(owner, site);
    expect(res.status).toBe(202);
    await run();
    return res.body.data as { siteId: string; operationId: string };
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
    adminToken = await login("admin@x.it", PW, admin.totpSecretBase32);
    adminId = admin.userId;
  });

  afterEach(async () => {
    await app.close();
    await dbClient.close();
  });

  it("customer account creation still works while platform-ops holds a site", async () => {
    const { siteId } = await createAndRun(null);
    expect((await dbClient.db.select().from(sites).where(eq(sites.id, siteId)))[0]!.organizationId).toBe(OPS);
    await createCustomer();
  });

  describe("with a customer", () => {
    let orgId: string;
    let token: string;
    const org = (p: string) => `/v1/organizations/${orgId}${p}`;

    beforeEach(async () => {
      ({ orgId, token } = await createCustomer());
    });

    it("admin creates a site for the customer and the customer sees and manages it", async () => {
      const { siteId, operationId } = await createAndRun(orgId);
      expect((await opRow(operationId)).status).toBe("succeeded");

      const list = await call("GET", org("/sites"), token);
      expect(list.body.data.map((s: Json) => s.id)).toEqual([siteId]);
      const stop = await call("POST", org(`/managed-sites/${siteId}/actions`), token, { action: "stop" });
      expect(stop.status).toBe(202);
    });

    it("customer cannot see an unassigned site until it is assigned to them", async () => {
      const { siteId } = await createAndRun(null);
      expect((await call("GET", org("/sites"), token)).body.data).toEqual([]);
      expect((await call("GET", org(`/sites/${siteId}`), token)).status).toBe(404);

      const moved = await reassign(siteId, orgId);
      expect(moved.status).toBe(202);
      await run();

      const op = await call("GET", org(`/operations/${moved.body.data.operationId as string}`), token);
      expect(op.status).toBe(200);
      expect(op.body.data.status).toBe("succeeded");
      expect((await call("GET", org("/sites"), token)).body.data.map((s: Json) => s.id)).toEqual([siteId]);
      expect((await call("GET", org(`/managed-sites/${siteId}/logs`), token)).status).toBe(200);
    });

    it("reassigned site keeps serving and its secrets decrypt under the new owner", async () => {
      const { siteId } = await createAndRun(null);
      expect(lastSpec(siteId).organizationId).toBe(OPS);
      await reassign(siteId, orgId);
      await run();
      expect(lastSpec(siteId).organizationId).toBe(orgId);

      const patch = await call("PATCH", org(`/managed-sites/${siteId}/runtime`), token, { phpVersion: "8.5" });
      expect(patch.status).toBe(202);
      await run();
      expect((await opRow(patch.body.data.operationId as string)).status).toBe("succeeded");

      const secrets = await resolveDecryptedSecretRefs(dbClient.db, {
        organizationId: orgId,
        siteId,
        secretRefs: { HP_DB_PASSWORD: "SITE_DB_PASSWORD" },
        masterKey: KEY,
      });
      expect(secrets["HP_DB_PASSWORD"]).toMatch(/^[0-9a-f]{64}$/);
    });

    it("an owner change deploys a stopped site again and leaves it stopped", async () => {
      const { siteId } = await createAndRun(orgId);
      expect((await call("POST", org(`/managed-sites/${siteId}/actions`), token, { action: "stop" })).status).toBe(202);
      await run();
      const deploys = sim.deployedSpecs.length;
      const moved = await reassign(siteId, null);
      await run();
      expect((await opRow(moved.body.data.operationId as string)).status).toBe("succeeded");
      expect(sim.deployedSpecs).toHaveLength(deploys + 1);
      expect(lastSpec(siteId).organizationId).toBe(OPS);
      const [svc] = await dbClient.db.select().from(serviceInstances).where(eq(serviceInstances.siteId, siteId));
      expect(svc!.desiredStatus).toBe("stopped");
      expect(sim.getSimulatedContainerInspect(svc!.id)?.State?.Running).toBe(false);
      const listed = (await call("GET", "/v1/admin/sites", adminToken)).body.data.sites as Json[];
      expect(listed.find((s) => s.id === siteId)!.status).toBe("stopped");
    });

    it("customer cannot call admin site endpoints", async () => {
      const { siteId } = await createAndRun(orgId);
      expect((await call("GET", "/v1/admin/sites", token)).status).toBe(403);
      expect((await call("POST", "/v1/admin/sites", token, { ...SITE, domain: "b.it", ownerOrganizationId: null })).status).toBe(403);
      expect((await call("POST", `/v1/admin/sites/${siteId}/owner`, token, { ownerOrganizationId: null })).status).toBe(403);
      expect((await call("POST", `/v1/admin/sites/${siteId}/actions`, token, { action: "stop" })).status).toBe(403);
      expect((await call("POST", `/v1/admin/sites/${siteId}/actions`, token, { action: "retry" })).status).toBe(403);
      expect((await call("DELETE", `/v1/admin/sites/${siteId}`, token, { confirmName: SITE.name })).status).toBe(403);
      expect(await dbClient.db.select().from(sites).where(eq(sites.id, siteId))).toHaveLength(1);
    });

    it("an owner change keeps a failed setup visible and retryable", async () => {
      sim.failNextJob("wordpress.install", 1);
      const { siteId, operationId } = await createAndRun(null);
      expect((await opRow(operationId)).status).toBe("failed");
      const moved = await reassign(siteId, orgId);
      await run();
      expect((await opRow(moved.body.data.operationId as string)).status).toBe("succeeded");
      expect((await dbClient.db.select().from(sites).where(eq(sites.id, siteId)))[0]!.status).toBe("degraded");

      const retry = await call("POST", `/v1/admin/sites/${siteId}/actions`, adminToken, { action: "retry" });
      expect(retry.status).toBe(202);
      expect((await opRow(retry.body.data.operationId as string)).kind).toBe("site.provision");
    });

    it("admin cannot name platform-ops as an owner", async () => {
      expect((await adminCreate(OPS)).status).toBe(400);
      const { siteId } = await createAndRun(orgId);
      expect((await reassign(siteId, OPS)).status).toBe(400);
    });

    it("reassigning to the current owner is refused", async () => {
      const { siteId } = await createAndRun(orgId);
      const res = await reassign(siteId, orgId);
      expect(res.status).toBe(400);
      expect(res.body.error.message).toBe("The site already belongs to this customer.");
    });

    it("the old owner loses the site's history", async () => {
      const { siteId, operationId } = await createAndRun(orgId);
      const ids = async () => (await call("GET", org("/operations"), token)).body.data.map((o: Json) => o.id);
      expect(await ids()).toContain(operationId);
      await reassign(siteId, null);
      await run();
      expect(await ids()).not.toContain(operationId);
      expect((await call("GET", org(`/sites/${siteId}`), token)).status).toBe(404);
    });

    it("a failed reassign can be finished", async () => {
      const { siteId } = await createAndRun(null);
      sim.failNextDeploy();
      const first = await reassign(siteId, orgId);
      await run();
      const failed = await opRow(first.body.data.operationId as string);
      expect(failed.status).toBe("failed");
      expect(failed.steps).toEqual({ move_ownership: "succeeded", redeploy: "failed" });

      const again = await reassign(siteId, orgId);
      expect(again.status).toBe(202);
      expect((await opRow(again.body.data.operationId as string)).steps["move_ownership"]).toBe("skipped");
      await run();
      const done = await opRow(again.body.data.operationId as string);
      expect(done.status).toBe("succeeded");
      expect(done.organizationId).toBe(orgId);
      expect(lastSpec(siteId).organizationId).toBe(orgId);
      expect((await dbClient.db.select().from(sites).where(eq(sites.id, siteId)))[0]!.status).toBe("ready");

      // Both owner-change operations are now visible to the customer: fixed friendly texts only.
      const steps = await dbClient.db.select().from(operationSteps);
      const texts = [...steps.flatMap((x) => [x.label, x.message ?? ""]), failed.errorMessage ?? ""];
      const forbidden = /\b(containers?|images?|docker|volumes?|networks?|revisions?|services?|templates?|mariadb|jobs?|organi[sz]ations?)\b/i;
      expect(texts.filter((t) => forbidden.test(t))).toEqual([]);
    });

    it("admin Try again on a failed reassign finishes the owner change", async () => {
      const { siteId } = await createAndRun(null);
      sim.failNextDeploy();
      await reassign(siteId, orgId);
      await run();

      const retry = await call("POST", `/v1/admin/sites/${siteId}/actions`, adminToken, { action: "retry" });
      expect(retry.status).toBe(202);
      const op = await opRow(retry.body.data.operationId as string);
      expect(op.kind).toBe("site.reassign");
      expect(op.steps["move_ownership"]).toBe("skipped");
      await run();
      expect((await opRow(op.id)).status).toBe("succeeded");
      expect(lastSpec(siteId).organizationId).toBe(orgId);
    });

    it("an owner change whose redeploy answer is lost waits under the site's lock while the executor changes it, then Try again finishes it (#438)", async () => {
      const { siteId } = await createAndRun(null);
      const said = "Timed out waiting for docker-executor IPC response after mutating command dispatch";
      const deploy = vi.spyOn(sim, "deployService").mockRejectedValueOnce(new ExecutorIpcClientError(said, "OPERATION_AMBIGUOUS", 502, true));
      const busy = { changing: true };
      const real = sim.getObservedState.bind(sim);
      vi.spyOn(sim, "getObservedState").mockImplementation(async (serviceInstanceId) =>
        busy.changing
          ? {
              serviceInstanceId,
              observedStatus: "missing",
              observedRevisionHash: null,
              outOfBandModified: false,
              observedAt: new Date().toISOString(),
              restartCount: 0,
              changing: true,
            }
          : real(serviceInstanceId),
      );
      const idle = { markedUnknown: 0, convergedSucceeded: 0, convergedFailed: 0 };
      const siteStatus = async () => (await dbClient.db.select().from(sites).where(eq(sites.id, siteId)))[0]!.status;

      const moved = await reassign(siteId, orgId);
      expect(moved.status).toBe(202);
      const operationId = moved.body.data.operationId as string;
      await run();

      // Parked: the owner is moved, the redeploy is in doubt, the lock is kept and the site is not shown as failed.
      const parked = await opRow(operationId);
      expect(parked.status).toBe("unknown");
      expect(parked.lockKey).toBe(`site:${siteId}`);
      expect(parked.steps).toEqual({ move_ownership: "succeeded", redeploy: "unknown" });
      expect(await siteStatus()).toBe("ready");
      const tryAgain = () => call("POST", `/v1/admin/sites/${siteId}/actions`, adminToken, { action: "retry" });
      expect((await tryAgain()).status).toBe(400);
      expect((await reassign(siteId, null)).status).toBe(409);
      for (let pass = 0; pass < 3; pass += 1) expect(await app.outboxWorker.recoverUnknownOperations()).toEqual(idle);
      expect((await opRow(operationId)).status).toBe("unknown");
      expect(deploy).toHaveBeenCalledTimes(1);

      // Nothing changes it any more: it fails as interrupted and the administrator's Try again finishes the move.
      busy.changing = false;
      expect(await app.outboxWorker.recoverUnknownOperations()).toEqual({ ...idle, convergedFailed: 1 });
      const failed = await opRow(operationId);
      expect(failed).toMatchObject({ status: "failed", errorCode: "OPERATION_INTERRUPTED" });
      expect(failed.steps).toEqual({ move_ownership: "succeeded", redeploy: "failed" });
      expect(await siteStatus()).toBe("degraded");
      expect(deploy).toHaveBeenCalledTimes(1);

      const retry = await tryAgain();
      expect(retry.status).toBe(202);
      await run();
      expect((await opRow(retry.body.data.operationId as string)).status).toBe("succeeded");
      expect(lastSpec(siteId).organizationId).toBe(orgId);
      expect(await siteStatus()).toBe("ready");
    });

    describe("a repeated owner change or Try again answers its first operation (#409)", () => {
      const ownerChange = (siteId: string, owner: string | null, key: string) =>
        call("POST", `/v1/admin/sites/${siteId}/owner`, adminToken, { ownerOrganizationId: owner }, key);
      const tryAgain = (siteId: string, key: string) => call("POST", `/v1/admin/sites/${siteId}/actions`, adminToken, { action: "retry" }, key);
      const createKeyed = (site: Json, key: string) => call("POST", "/v1/admin/sites", adminToken, { ...site, ownerOrganizationId: null }, key);
      const operationsOf = async (siteId: string, kind: string) =>
        (await dbClient.db.select().from(operations).where(eq(operations.resourceId, siteId))).filter((o) => o.kind === kind);
      const auditRows = (action: string) => dbClient.db.select().from(auditEvents).where(eq(auditEvents.action, action));
      const OTHER = { ...SITE, name: "Albergo", domain: "albergo.it" };

      it("Try again of a failed owner change, sent again with its key, answers the operation it started in any state", async () => {
        const { siteId } = await createAndRun(null);
        sim.failNextDeploy();
        await reassign(siteId, orgId);
        await run();

        const first = await tryAgain(siteId, "retry-key");
        expect(first.status).toBe(202);
        const accepted = first.body.data as { siteId: string; operationId: string };
        expect((await opRow(accepted.operationId)).kind).toBe("site.reassign");

        const queued = await tryAgain(siteId, "retry-key");
        expect(queued.status).toBe(202);
        expect(queued.body.data).toEqual(accepted);

        await run();
        expect((await opRow(accepted.operationId)).status).toBe("succeeded");
        const done = await tryAgain(siteId, "retry-key");
        expect(done.status).toBe(202);
        expect(done.body.data).toEqual(accepted);

        expect(await operationsOf(siteId, "site.reassign")).toHaveLength(2);
        expect(await auditRows("admin.site.retry")).toHaveLength(1);
      });

      it("an owner change sent again with its key answers the first operation after the move is done", async () => {
        const { siteId } = await createAndRun(null);
        const first = await ownerChange(siteId, orgId, "move-key");
        expect(first.status).toBe(202);
        await run();
        expect((await opRow(first.body.data.operationId as string)).status).toBe("succeeded");
        expect((await dbClient.db.select().from(sites).where(eq(sites.id, siteId)))[0]!.organizationId).toBe(orgId);

        const again = await ownerChange(siteId, orgId, "move-key");
        expect(again.status).toBe(202);
        expect(again.body.data).toEqual(first.body.data);
        expect(await operationsOf(siteId, "site.reassign")).toHaveLength(1);
        expect(await auditRows("admin.site.reassign")).toHaveLength(1);
        // A new key is still refused: the site already belongs to the customer.
        expect((await ownerChange(siteId, orgId, "another-key")).status).toBe(400);
      });

      it("an owner change sent again with its key while queued is answered although the customer has filled up since", async () => {
        const { siteId } = await createAndRun(null);
        const first = await ownerChange(siteId, orgId, "move-key");
        expect(first.status).toBe(202);
        expect((await adminCreate(orgId, OTHER)).status).toBe(202);
        expect((await call("PATCH", `/v1/admin/organizations/${orgId}/site-limit`, adminToken, { maxSites: 1 })).status).toBe(200);

        expect((await ownerChange(siteId, orgId, "another-key")).status).toBe(409);
        const again = await ownerChange(siteId, orgId, "move-key");
        expect(again.status).toBe(202);
        expect(again.body.data).toEqual(first.body.data);
        expect(await operationsOf(siteId, "site.reassign")).toHaveLength(1);
        expect(await auditRows("admin.site.reassign")).toHaveLength(1);
      });

      it("an owner change sent again with its key is answered although the customer has been removed since", async () => {
        const { siteId } = await createAndRun(null);
        const first = await ownerChange(siteId, orgId, "move-key");
        expect(first.status).toBe(202);
        await run();
        expect((await ownerChange(siteId, null, "back-key")).status).toBe(202);
        await run();
        expect((await call("DELETE", `/v1/admin/customer-account/${orgId}`, adminToken, { confirmName: "Hotel Mario" })).status).toBe(200);
        // A new key to the removed customer is refused.
        expect((await ownerChange(siteId, orgId, "another-key")).status).toBe(404);

        const again = await ownerChange(siteId, orgId, "move-key");
        expect(again.status).toBe(202);
        expect(again.body.data).toEqual(first.body.data);
        expect(await operationsOf(siteId, "site.reassign")).toHaveLength(2);
        expect(await auditRows("admin.site.reassign")).toHaveLength(2);
      });

      it("a key used for another site is refused and answers nothing of that site", async () => {
        sim.failNextDeploy();
        const failed = await createAndRun(null, OTHER);
        expect((await opRow(failed.operationId)).status).toBe("failed");
        expect((await createKeyed(SITE, "shared-key")).status).toBe(202);
        const { siteId: moving } = await createAndRun(null, { ...SITE, name: "Hotel Sole", domain: "sole.it" });
        expect((await ownerChange(moving, orgId, "move-key")).status).toBe(202);

        const retry = await tryAgain(failed.siteId, "shared-key");
        expect(retry.status).toBe(409);
        expect(retry.body.error.code).toBe("IDEMPOTENCY_CONFLICT");
        const move = await ownerChange(failed.siteId, orgId, "move-key");
        expect(move.status).toBe(409);
        expect(move.body.error.code).toBe("IDEMPOTENCY_CONFLICT");
        expect(await operationsOf(failed.siteId, "site.reassign")).toEqual([]);
        expect(await operationsOf(failed.siteId, "site.provision")).toHaveLength(1);
      });

      it("a key used for another kind of request on the same site is refused, not answered with that request", async () => {
        const created = await createKeyed(SITE, "create-key");
        await run();
        const siteId = created.body.data.siteId as string;
        const move = await ownerChange(siteId, orgId, "create-key");
        expect(move.status).toBe(409);
        expect(move.body.error.code).toBe("IDEMPOTENCY_CONFLICT");
        expect(await operationsOf(siteId, "site.reassign")).toEqual([]);

        expect((await call("DELETE", `/v1/admin/sites/${siteId}`, adminToken, { confirmName: SITE.name }, "delete-key")).status).toBe(202);
        const retry = await tryAgain(siteId, "delete-key");
        expect(retry.status).toBe(409);
        expect(retry.body.error.code).toBe("IDEMPOTENCY_CONFLICT");
        expect(await auditRows("admin.site.retry")).toEqual([]);
      });
    });

    it("admin Try again retries a failed setup", async () => {
      sim.failNextDeploy();
      const { siteId, operationId } = await createAndRun(orgId);
      expect((await opRow(operationId)).status).toBe("failed");
      const retry = await call("POST", `/v1/admin/sites/${siteId}/actions`, adminToken, { action: "retry" });
      expect(retry.status).toBe(202);
      await run();
      const op = await opRow(retry.body.data.operationId as string);
      expect(op.kind).toBe("site.provision");
      expect(op.status).toBe("succeeded");
      expect((await call("POST", `/v1/admin/sites/${siteId}/actions`, adminToken, { action: "stop" })).status).toBe(400);
    });

    it("admin deletes a site", async () => {
      const { siteId } = await createAndRun(null);
      expect((await call("DELETE", `/v1/admin/sites/${siteId}`, adminToken, { confirmName: "nope" })).status).toBe(400);
      const res = await call("DELETE", `/v1/admin/sites/${siteId}`, adminToken, { confirmName: SITE.name });
      expect(res.status).toBe(202);
      await run();
      expect(await dbClient.db.select().from(sites).where(eq(sites.id, siteId))).toEqual([]);
    });

    it("admin list includes the customers for the owner select", async () => {
      await createAndRun(null);
      const res = await call("GET", "/v1/admin/sites", adminToken);
      expect(res.status).toBe(200);
      expect(res.body.data.customers).toEqual([
        {
          organizationId: orgId,
          name: "Hotel Mario",
          ownerEmail: "mario@hotel.it",
          maxSites: null,
          siteCount: 0,
          maxAppStacks: null,
          appStackCount: 0,
          // the customer has its quota row, sized as the server is (what the machine running the test has): nothing is used
          maxCpuMilli: expect.any(Number),
          maxMemoryBytes: expect.any(Number),
          usedCpuMilli: 0,
          usedMemoryBytes: 0,
        },
      ]);
    });

    it("admin sees all sites", async () => {
      const own = await call("POST", org("/managed-sites"), token, SITE);
      expect(own.status).toBe(202);
      const { siteId: unassigned } = await createAndRun(null, { ...SITE, name: "Albergo", domain: "albergo.it" });
      await run();

      const { sites: list } = (await call("GET", "/v1/admin/sites", adminToken)).body.data as Json;
      expect(list.map((s: Json) => [s.id, s.owner])).toEqual([
        [unassigned, null],
        [own.body.data.siteId, { organizationId: orgId, name: "Hotel Mario" }],
      ]);
      expect(list[0].primaryDomain).toBe("albergo.it");
    });

    it("admin create rejects an unknown owner", async () => {
      expect((await adminCreate("org_nope")).status).toBe(404);
    });

    it("admin actions are audited", async () => {
      const { siteId } = await createAndRun(null);
      await reassign(siteId, orgId);
      await run();
      for (const action of ["admin.site.create", "admin.site.reassign"]) {
        const rows = await dbClient.db.select().from(auditEvents).where(eq(auditEvents.action, action));
        expect(rows.map((r) => r.actorId)).toEqual([adminId]);
      }
      const done = await dbClient.db.select().from(auditEvents).where(eq(auditEvents.action, "admin.site.reassign.succeeded"));
      expect(done.map((r) => r.details)).toEqual([{ from: OPS, to: orgId, operationId: expect.any(String) }]);
    });
  });
});
