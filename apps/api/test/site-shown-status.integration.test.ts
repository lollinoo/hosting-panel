import { randomUUID } from "node:crypto";
import { HEALTH_STALE_AFTER_MS, SITE_RESTART_QUIET_MS } from "@hosting-panel/contracts";
import {
  createDatabaseClient,
  and,
  eq,
  hostAllocations,
  observedStates,
  operations,
  serviceInstances,
  sites,
  type DatabaseClient,
} from "@hosting-panel/database";
import { InMemoryDockerSimulatorAdapter } from "@hosting-panel/docker-executor";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { totpCodeAt } from "../src/auth/totp.js";
import { createServerAdmin, setupInstallation } from "../src/cli/accounts.js";
import { createControlPlaneApp, type ControlPlaneAppHandle } from "../src/index.js";
import { siteDisplayStatuses } from "../src/sites/managed-sites.service.js";
import { siteRetryChecks } from "../src/sites/site-retry.js";
import { skipPasswordChange } from "./fixtures/password-change.js";

// Issue #341: a site has one shown status, in the customer's list, the managed-site list and page, the administrator's
// list and the site page. A stored status other than ready is shown as it is; every service wanted stopped is stopped;
// a service wanted running that a fresh observation finds not running, missing, degraded or restarting makes the site
// degraded; a stale or absent observation changes nothing (the health page counts it unseen, not down).

const KEY = Buffer.alloc(32, 9);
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

describe("a site shows one status everywhere (issue #341)", () => {
  let dbClient: DatabaseClient;
  let app: ControlPlaneAppHandle;
  let adminToken: string;
  let orgId: string;
  let token: string;
  let siteId: string;
  let serviceIds: string[];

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

  async function call(method: string, path: string, as: string, body?: unknown): Promise<{ status: number; body: Json }> {
    const res = await fetch(`${app.baseUrl!}${path}`, {
      method,
      headers: { Authorization: `Bearer ${as}`, "Content-Type": "application/json", "Idempotency-Key": randomUUID() },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const raw = await res.text();
    return { status: res.status, body: raw ? (JSON.parse(raw) as Json) : {} };
  }

  const org = (p: string) => `/v1/organizations/${orgId}${p}`;

  /** What each reader answers for the site: the same status in all of them, or the test says which one differs. */
  async function shown(): Promise<Record<string, string>> {
    const find = (rows: Json[]) => rows.find((s) => s.id === siteId)!.status as string;
    return {
      customerList: find((await call("GET", org("/sites"), token)).body.data),
      managedList: find((await call("GET", org("/managed-sites"), token)).body.data),
      managedSite: (await call("GET", org(`/managed-sites/${siteId}`), token)).body.data.status,
      adminList: find((await call("GET", "/v1/admin/sites", adminToken)).body.data.sites),
      sitePage: (await call("GET", org(`/sites/${siteId}`), token)).body.data.status,
    };
  }
  const everywhere = (status: string) => ({
    customerList: status,
    managedList: status,
    managedSite: status,
    adminList: status,
    sitePage: status,
  });

  /** One service's observation, written as the observer writes it. */
  async function observe(
    serviceId: string,
    observedStatus: string,
    opts: { ageMs?: number; restarting?: boolean } = {},
  ): Promise<void> {
    const observedAt = new Date(Date.now() - (opts.ageMs ?? 10_000));
    const since = new Date(observedAt.getTime() - 30_000).toISOString();
    await dbClient.db.delete(observedStates).where(eq(observedStates.serviceInstanceId, serviceId));
    await dbClient.db.insert(observedStates).values({
      id: `obs_${randomUUID()}`,
      serviceInstanceId: serviceId,
      observedStatus,
      observedRevisionHash: null,
      outOfBandModified: false,
      rawState: opts.restarting ? { restartCount: 3, notRunningSince: since, lastRestartAt: since } : {},
      observedAt,
    });
  }
  const want = (serviceId: string, desired: "running" | "stopped") =>
    dbClient.db.update(serviceInstances).set({ desiredStatus: desired }).where(eq(serviceInstances.id, serviceId));
  const store = (status: "ready" | "deploying" | "degraded" | "maintenance") =>
    dbClient.db.update(sites).set({ status }).where(eq(sites.id, siteId));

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
    const created = await call("POST", "/v1/admin/customer-account", adminToken, {
      organizationName: "Hotel Mario",
      ownerEmail: "mario@hotel.it",
      ownerName: "Mario",
    });
    orgId = created.body.data.organizationId as string;
    await skipPasswordChange(dbClient.db, "mario@hotel.it");
    token = await login("mario@hotel.it", created.body.data.temporaryPassword as string);
    const site = await call("POST", "/v1/admin/sites", adminToken, { ...SITE, ownerOrganizationId: orgId });
    expect(site.status).toBe(202);
    await app.outboxWorker.processPendingOnce();
    siteId = site.body.data.siteId as string;
    serviceIds = (await dbClient.db.select().from(serviceInstances).where(eq(serviceInstances.siteId, siteId))).map((s) => s.id);
    // The site is ready, wanted running, and every service was last seen running.
    expect((await dbClient.db.select().from(sites).where(eq(sites.id, siteId)))[0]!.status).toBe("ready");
    for (const id of serviceIds) {
      await want(id, "running");
      await observe(id, "running");
    }
  });

  afterEach(async () => {
    await app.close();
    await dbClient.close();
  });

  it("a site seen running is ready everywhere", async () => {
    expect(serviceIds.length).toBeGreaterThan(0);
    expect(await shown()).toEqual(everywhere("ready"));
  });

  it("wanted running and fresh as stopped, missing or degraded is degraded everywhere", async () => {
    for (const status of ["stopped", "missing", "degraded"]) {
      await observe(serviceIds[0]!, status);
      expect(await shown(), status).toEqual(everywhere("degraded"));
    }
  });

  it("seen running with a live restart clock is degraded everywhere, and is ready again once the clock is gone", async () => {
    await observe(serviceIds[0]!, "running", { restarting: true });
    expect(await shown()).toEqual(everywhere("degraded"));
    expect(SITE_RESTART_QUIET_MS).toBeGreaterThan(0);
    await observe(serviceIds[0]!, "running");
    expect(await shown()).toEqual(everywhere("ready"));
  });

  it("every service wanted stopped is stopped everywhere, whatever it was last seen as", async () => {
    for (const id of serviceIds) {
      await want(id, "stopped");
      await observe(id, "running");
    }
    expect(await shown()).toEqual(everywhere("stopped"));
    for (const id of serviceIds) await observe(id, "stopped");
    expect(await shown()).toEqual(everywhere("stopped"));
  });

  it("a stale observation changes nothing, and neither does a service that was never observed", async () => {
    await observe(serviceIds[0]!, "stopped", { ageMs: HEALTH_STALE_AFTER_MS + 60_000 });
    expect(await shown()).toEqual(everywhere("ready"));
    await observe(serviceIds[0]!, "running", { restarting: true, ageMs: HEALTH_STALE_AFTER_MS + 60_000 });
    expect(await shown()).toEqual(everywhere("ready"));
    await dbClient.db.delete(observedStates).where(eq(observedStates.serviceInstanceId, serviceIds[0]!));
    expect(await shown()).toEqual(everywhere("ready"));
  });

  it("a stored status other than ready is shown as it is, whatever was observed", async () => {
    await observe(serviceIds[0]!, "stopped");
    for (const status of ["deploying", "degraded", "maintenance"] as const) {
      await store(status);
      expect(await shown(), status).toEqual(everywhere(status));
    }
  });

  it("reads one query for any number of sites, and none when no site is ready", async () => {
    const many = Array.from({ length: 60 }, (_, i) => ({ id: `site_other_${i}`, status: "ready" as const }));
    const select = vi.spyOn(dbClient.db, "select");
    const shownMany = await siteDisplayStatuses(dbClient.db, [{ id: siteId, status: "ready" }, ...many], new Date());
    expect(select).toHaveBeenCalledTimes(1);
    expect(shownMany.get(siteId)).toBe("ready");
    expect(shownMany.size).toBe(61);
    select.mockClear();
    await siteDisplayStatuses(dbClient.db, [{ id: siteId, status: "deploying" }], new Date());
    expect(select).not.toHaveBeenCalled();
    select.mockRestore();
  });

  it("a service wanted stopped is not looked at, and one down among two services makes the site degraded", async () => {
    const [first] = await dbClient.db.select().from(serviceInstances).where(eq(serviceInstances.id, serviceIds[0]!));
    const second = `svc_${randomUUID()}`;
    await dbClient.db.insert(serviceInstances).values({
      id: second,
      siteId,
      organizationId: orgId,
      serviceTemplateId: first!.serviceTemplateId,
      name: "second-service",
      desiredStatus: "running",
    });
    await observe(second, "running");
    expect(await shown()).toEqual(everywhere("ready"));
    await observe(second, "stopped");
    expect(await shown()).toEqual(everywhere("degraded"));
    await want(second, "stopped");
    for (const id of serviceIds) await observe(id, "running");
    expect(await shown()).toEqual(everywhere("ready"));
  });

  // The administrator's list offers Try again only where the retry action would accept it (#341 review).
  const adminRow = async () =>
    (await call("GET", "/v1/admin/sites", adminToken)).body.data.sites.find((s: Json) => s.id === siteId) as Json;
  const provision = () =>
    dbClient.db.update(operations).set({ status: "failed" }).where(and(eq(operations.resourceId, siteId), eq(operations.kind, "site.provision")));

  it("a ready site seen stopped is listed degraded and not retryable, and a retry would refuse it", async () => {
    await observe(serviceIds[0]!, "stopped");
    const row = await adminRow();
    expect([row.status, row.retryable]).toEqual(["degraded", false]);
    const retry = await call("POST", `/v1/admin/sites/${siteId}/actions`, adminToken, { action: "retry" });
    expect([retry.status, retry.body.error?.message]).toEqual([400, "There is nothing to retry."]);
  });

  it("a site whose provision failed is listed degraded and retryable, and a retry accepts it", async () => {
    await store("degraded");
    await provision();
    await observe(serviceIds[0]!, "stopped");
    const row = await adminRow();
    expect([row.status, row.retryable]).toEqual(["degraded", true]);
    expect((await call("POST", `/v1/admin/sites/${siteId}/actions`, adminToken, { action: "retry" })).status).toBe(202);
  });

  it("a site whose delete was asked is not retryable, and a retry says why", async () => {
    await store("degraded");
    await provision();
    expect((await adminRow()).retryable).toBe(true);
    await dbClient.db.insert(operations).values({
      id: `op_delete_${randomUUID().slice(0, 8)}`,
      organizationId: orgId,
      kind: "site.delete",
      status: "failed",
      resourceType: "site",
      resourceId: siteId,
    });
    expect((await adminRow()).retryable).toBe(false);
    const retry = await call("POST", `/v1/admin/sites/${siteId}/actions`, adminToken, { action: "retry" });
    expect([retry.status, retry.body.error?.details?.[0]?.reason]).toEqual([409, "delete_requested"]);
  });

  it("a stored status other than degraded is not retryable, whatever the provision says", async () => {
    await provision();
    expect((await adminRow()).retryable).toBe(false);
  });

  // The owner change that adminRetry re-issues before it retries the setup (#346).
  /** An owner change asked through the API, then failed as a run that stopped halfway leaves it. */
  async function failedOwnerChange(ownerOrganizationId: string | null): Promise<string> {
    const moved = await call("POST", `/v1/admin/sites/${siteId}/owner`, adminToken, { ownerOrganizationId });
    expect(moved.status, JSON.stringify(moved.body)).toBe(202);
    const operationId = moved.body.data.operationId as string;
    await dbClient.db.update(operations).set({ status: "failed" }).where(eq(operations.id, operationId));
    return operationId;
  }
  const retryAction = () => call("POST", `/v1/admin/sites/${siteId}/actions`, adminToken, { action: "retry" });
  const opKind = async (id: string) => (await dbClient.db.select().from(operations).where(eq(operations.id, id)))[0]!.kind;
  const setupAt = async () =>
    (await dbClient.db.select().from(operations).where(and(eq(operations.resourceId, siteId), eq(operations.kind, "site.provision"))))[0]!
      .submittedAt;

  it("a failed owner change newer than the setup is retryable, though the setup succeeded, and a retry accepts it", async () => {
    await failedOwnerChange(null);
    await store("degraded");
    const row = await adminRow();
    expect([row.status, row.retryable]).toEqual(["degraded", true]);
    const retry = await retryAction();
    expect(retry.status, JSON.stringify(retry.body)).toBe(202);
    expect(await opKind(retry.body.data.operationId as string)).toBe("site.reassign");
  });

  it("a failed owner change older than a setup that succeeded is not retryable, and a retry says there is nothing", async () => {
    const operationId = await failedOwnerChange(null);
    await dbClient.db
      .update(operations)
      .set({ submittedAt: new Date((await setupAt()).getTime() - 60_000) })
      .where(eq(operations.id, operationId));
    await store("degraded");
    expect((await adminRow()).retryable).toBe(false);
    const retry = await retryAction();
    expect([retry.status, retry.body.error?.message]).toEqual([400, "There is nothing to retry."]);
  });

  it("a failed owner change older than a setup that failed is retryable by the setup rule", async () => {
    const operationId = await failedOwnerChange(null);
    await dbClient.db
      .update(operations)
      .set({ submittedAt: new Date((await setupAt()).getTime() - 60_000) })
      .where(eq(operations.id, operationId));
    await store("degraded");
    await provision();
    expect((await adminRow()).retryable).toBe(true);
    const retry = await retryAction();
    expect(retry.status).toBe(202);
    expect(await opKind(retry.body.data.operationId as string)).toBe("site.provision");
  });

  it("an owner change that succeeded is not retryable, and neither is a site whose delete was asked after a failed one", async () => {
    const operationId = await failedOwnerChange(null);
    await store("degraded");
    expect((await adminRow()).retryable).toBe(true);
    await dbClient.db.update(operations).set({ status: "succeeded" }).where(eq(operations.id, operationId));
    expect((await adminRow()).retryable).toBe(false);
    await dbClient.db.update(operations).set({ status: "failed" }).where(eq(operations.id, operationId));
    expect((await adminRow()).retryable).toBe(true);
    await dbClient.db.insert(operations).values({
      id: `op_delete_${randomUUID().slice(0, 8)}`,
      organizationId: orgId,
      kind: "site.delete",
      status: "failed",
      resourceType: "site",
      resourceId: siteId,
    });
    expect((await adminRow()).retryable).toBe(false);
    const retry = await retryAction();
    expect([retry.status, retry.body.error?.details?.[0]?.reason]).toEqual([409, "delete_requested"]);
  });

  /** The site is unassigned, as a finished owner change leaves it, so the next owner change names the customer. */
  async function unassign(): Promise<void> {
    expect((await call("POST", `/v1/admin/sites/${siteId}/owner`, adminToken, { ownerOrganizationId: null })).status).toBe(202);
    await app.outboxWorker.processPendingOnce();
    expect((await dbClient.db.select().from(sites).where(eq(sites.id, siteId)))[0]!.organizationId).not.toBe(orgId);
  }
  const suspendCustomer = () =>
    dbClient.db.update(hostAllocations).set({ status: "suspended" }).where(eq(hostAllocations.organizationId, orgId));

  it("a failed owner change to a customer that can no longer be chosen is not retryable, and a retry refuses it", async () => {
    await unassign();
    await failedOwnerChange(orgId);
    await store("degraded");
    expect((await adminRow()).retryable).toBe(true);
    await suspendCustomer();
    expect((await adminRow()).retryable).toBe(false);
    expect((await retryAction()).status).toBe(404);
  });

  it("a failed owner change newer than a failed setup is the retry, so a customer that cannot be chosen is not retryable by the setup rule", async () => {
    await unassign();
    await store("degraded");
    await provision();
    await failedOwnerChange(orgId);
    expect((await adminRow()).retryable).toBe(true);
    await suspendCustomer();
    expect((await adminRow()).retryable).toBe(false);
    expect((await retryAction()).status).toBe(404);
  });

  it("reads the retry checks of any number of sites in one query", async () => {
    const many = Array.from({ length: 60 }, (_, i) => ({ id: `site_other_${i}`, siteType: "wordpress", status: "degraded" as const }));
    const select = vi.spyOn(dbClient.db, "select");
    const selectDistinctOn = vi.spyOn(dbClient.db, "selectDistinctOn");
    const checks = await siteRetryChecks(dbClient.db, many);
    expect(select.mock.calls.length + selectDistinctOn.mock.calls.length).toBe(1);
    expect(checks.size).toBe(60);
    expect(checks.get("site_other_0")).toEqual({ deleteAsked: false, type: null, retryable: false });
    select.mockRestore();
    selectDistinctOn.mockRestore();
  });
});
