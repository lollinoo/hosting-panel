import { randomUUID } from "node:crypto";
import { BUILT_IN_WORDPRESS_SOURCE, BUILT_IN_WORDPRESS_TEMPLATE_ID } from "@hosting-panel/contracts";
import {
  appendStackRevisionTransactional,
  auditEvents,
  createDatabaseClient,
  domains,
  encryptedSecrets,
  eq,
  hostAllocations,
  moveSiteToOrganizationTransactional,
  markExpiredOperationsUnknownTransactional,
  membershipRoles,
  memberships,
  operationSteps,
  operations,
  organizations,
  outboxEvents,
  serviceInstances,
  siteDatabases,
  sites,
  sql,
  stackRevisions,
  users,
  type DatabaseClient,
} from "@hosting-panel/database";
import { ExecutorCodedError, ExecutorIpcClientError, InMemoryDockerSimulatorAdapter } from "@hosting-panel/docker-executor";
import { Logger } from "@nestjs/common";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { hashPassword } from "../src/auth/password.js";
import { totpCodeAt } from "../src/auth/totp.js";
import { createServerAdmin, setupInstallation } from "../src/cli/accounts.js";
import {
  RECOVERY_READ_GIVE_UP_MS,
  RECOVERY_UNCONFIRMED_AUDIT_ACTION,
  RECOVERY_UNCONFIRMED_TEXT,
  RecoveryReadBound,
} from "../src/runtime/recovery-read-bound.js";
import { siteDatabaseIdentifier } from "../src/runtime/site-provisioner.js";
import { APP_STACK_UNCERTAIN_TEXT } from "../src/app-stacks/app-stack-runtime-policy.js";
import { createControlPlaneApp, type ControlPlaneAppHandle } from "../src/index.js";
import { skipPasswordChange } from "./fixtures/password-change.js";
import { startUnreadableExecutor } from "./fixtures/unreadable-answer.js";

const KEY = Buffer.alloc(32, 7);
const PW = "correct horse battery";
const SETUP = { installationName: "Test", hostHostname: "panel.test", hostIpv4: "10.0.0.1" };
const CANARY = "canary-Pass-123456";
const SITE = {
  name: "Hotel Bella",
  domain: "hotel.it",
  title: "Hotel Bella Vista",
  adminUser: "admin",
  adminEmail: "admin@hotel.it",
  adminPassword: CANARY,
};

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

describe("managed WordPress sites API", () => {
  let dbClient: DatabaseClient;
  let app: ControlPlaneAppHandle;
  let sim: InMemoryDockerSimulatorAdapter;
  let token: string;
  let adminToken: string;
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

  async function call(
    method: string,
    path: string,
    body?: unknown,
    headers: Record<string, string> = {},
    as: string = token,
  ): Promise<{ status: number; body: Json; raw: string }> {
    const res = await fetch(`${app.baseUrl!}${path}`, {
      method,
      headers: { Authorization: `Bearer ${as}`, "Content-Type": "application/json", ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const raw = await res.text();
    return { status: res.status, body: raw ? (JSON.parse(raw) as Json) : {}, raw };
  }

  const org = (p: string) => `/v1/organizations/${orgId}${p}`;
  const create = (body: unknown = SITE, key: string = randomUUID()) =>
    call("POST", org("/managed-sites"), body, { "Idempotency-Key": key });
  const getOp = async (opId: string) => (await call("GET", org(`/operations/${opId}`))).body.data as Json;
  const run = () => app.outboxWorker.processPendingOnce();
  const webService = async (siteId: string) =>
    (await dbClient.db.select().from(serviceInstances).where(eq(serviceInstances.siteId, siteId)))[0]!;
  const siteSpecs = (siteId: string) => sim.deployedSpecs.filter((s) => s.siteId === siteId);

  async function createAndRun(body: unknown = SITE) {
    const res = await create(body);
    expect(res.status).toBe(202);
    await run();
    return res.body.data as { siteId: string; operationId: string };
  }

  const key = () => ({ "Idempotency-Key": randomUUID() });
  const siteUrl = (siteId: string, tail = "") => org(`/managed-sites/${siteId}${tail}`);

  async function addCollaborator(): Promise<string> {
    const userId = `usr_${randomUUID()}`;
    const membershipId = `mem_${randomUUID()}`;
    await dbClient.db.insert(users).values({
      id: userId,
      email: "collab@hotel.it",
      name: "Collab",
      passwordHash: await hashPassword(PW),
    });
    await dbClient.db.insert(memberships).values({ id: membershipId, organizationId: orgId, userId });
    await dbClient.db
      .insert(membershipRoles)
      .values({ id: `mrl_${randomUUID()}`, membershipId, roleId: "role_customer_collaborator" });
    return login("collab@hotel.it", PW);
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
    const created = await call(
      "POST",
      "/v1/admin/customer-account",
      { organizationName: "Hotel Mario", ownerEmail: "mario@hotel.it", ownerName: "Mario" },
      {},
      adminToken,
    );
    expect(created.status).toBe(201);
    await skipPasswordChange(dbClient.db, "mario@hotel.it");
    orgId = created.body.data.organizationId as string;
    token = await login("mario@hotel.it", created.body.data.temporaryPassword as string);
  });

  afterEach(async () => {
    await app.close();
    await dbClient.close();
  });

  it("creates a WordPress site and provisions it end to end", async () => {
    const res = await create();
    expect(res.status).toBe(202);
    const { siteId, operationId } = res.body.data as { siteId: string; operationId: string };
    expect(res.body.links.operation).toBe(`/v1/organizations/${orgId}/operations/${operationId}`);

    await run();

    const op = await getOp(operationId);
    expect(op.status).toBe("succeeded");
    expect(op.steps.map((s: Json) => s.key).sort()).toEqual(
      ["create_database", "deploy_site", "finish", "install_wordpress", "publish_site"],
    );
    expect(op.steps.every((s: Json) => s.status === "succeeded")).toBe(true);
    expect(sim.jobs.map((j) => j.kind)).toEqual(["db.provision", "wordpress.install"]);

    const specs = siteSpecs(siteId);
    expect(specs).toHaveLength(2);
    expect(specs[0]!.domains).toEqual([]);
    expect(specs[1]!.domains).toEqual(["hotel.it"]);
    expect(specs[1]!.image).toBe("wordpress:7.1.4-php8.4-apache");
    for (const spec of specs) {
      expect(Object.keys(spec.env).filter((k) => k.startsWith("WORDPRESS_"))).toEqual([]);
    }

    const site = await call("GET", org(`/sites/${siteId}`));
    expect(site.body.data.status).toBe("ready");
    expect(site.body.data.phpVersion).toBe("8.4");
    const managed = await call("GET", org(`/managed-sites/${siteId}`));
    expect(managed.status).toBe(200);
    expect(managed.body.data.primaryDomain).toBe("hotel.it");
    expect(managed.body.data.status).toBe("ready");

    const secrets = await dbClient.db.select().from(encryptedSecrets).where(eq(encryptedSecrets.siteId, siteId));
    expect(secrets.map((s) => s.secretKey)).toEqual(["SITE_DB_PASSWORD"]);
    const audits = await dbClient.db.select().from(auditEvents).where(eq(auditEvents.action, "site.provision.succeeded"));
    expect(audits).toHaveLength(1);
  });

  it("the WordPress container gets exactly the four certified capabilities", async () => {
    const { siteId } = await createAndRun();
    const svc = await webService(siteId);
    const inspect = sim.getSimulatedContainerInspect(svc.id);
    expect([...(inspect?.HostConfig?.CapAdd ?? [])].sort()).toEqual(["CHOWN", "NET_BIND_SERVICE", "SETGID", "SETUID"]);
  });

  it("a new WordPress site is deployed with siteMail", async () => {
    const { siteId } = await createAndRun();
    expect(sim.deployedSpecs.at(-1)).toMatchObject({ siteId, siteMail: true });
    const svc = await webService(siteId);
    const [rev] = await dbClient.db.select().from(stackRevisions).where(eq(stackRevisions.id, svc.currentRevisionId!));
    expect(rev?.declarativeConfig).toMatchObject({ siteMail: true });
  });

  it("the site is not routed until WordPress is installed", async () => {
    sim.failNextJob("wordpress.install", 1);
    const { siteId, operationId } = await createAndRun();
    expect((await getOp(operationId)).status).toBe("failed");
    const [dom] = await dbClient.db.select().from(domains).where(eq(domains.siteId, siteId));
    expect(dom!.status).toBe("pending");
    const specs = siteSpecs(siteId);
    expect(specs).toHaveLength(1);
    expect(specs[0]!.domains).toEqual([]);
    const [site] = await dbClient.db.select().from(sites).where(eq(sites.id, siteId));
    expect(site!.status).toBe("degraded");
  });

  it("the site page reports a failed setup as degraded, so the customer gets Try again", async () => {
    sim.failNextJob("wordpress.install", 1);
    const { siteId } = await createAndRun();
    const site = await call("GET", org(`/sites/${siteId}`));
    expect(site.body.data.status).toBe("degraded");
  });

  // Issue #202: the setup job answers and the answer cannot be read. The call goes through the real client to a server
  // that runs the simulator and answers garbage. The setup settles its own failure, so it ends as a failed setup does.
  it("a setup job whose answer cannot be read fails the setup as before and is sent once", async () => {
    const executor = await startUnreadableExecutor(sim, (path, body) => path === "/v1/jobs/run" && body["kind"] === "wordpress.install");
    const direct = sim.runSiteJob;
    const { client } = executor;
    sim.runSiteJob = ((req: Parameters<typeof sim.runSiteJob>[0]) => client.runSiteJob(req)) as typeof sim.runSiteJob;
    try {
      const { siteId, operationId } = await createAndRun();
      expect(executor.garbled()).toBe(1);
      expect((await getOp(operationId)).status).toBe("failed");
      const [dom] = await dbClient.db.select().from(domains).where(eq(domains.siteId, siteId));
      expect(dom!.status).toBe("pending");
      const [site] = await dbClient.db.select().from(sites).where(eq(sites.id, siteId));
      expect(site!.status).toBe("degraded");
      expect(siteSpecs(siteId)[0]!.domains).toEqual([]);
      expect(sim.jobs.map((j) => j.kind)).toEqual(["db.provision", "wordpress.install"]);

      // Nothing replays it: a closed operation is not recovered and no job is sent again.
      expect(await app.outboxWorker.recoverUnknownOperations()).toEqual({ markedUnknown: 0, convergedSucceeded: 0, convergedFailed: 0 });
      expect(await run()).toEqual({ claimed: 0, succeeded: 0, failed: 0 });
      expect(sim.jobs.map((j) => j.kind)).toEqual(["db.provision", "wordpress.install"]);
    } finally {
      sim.runSiteJob = direct;
      await executor.stop();
    }
  });

  it("a provisioned site has no secret refs and is deployed without secrets", async () => {
    const { siteId } = await createAndRun();
    const svc = await webService(siteId);
    const revs = await dbClient.db.select().from(stackRevisions).where(eq(stackRevisions.serviceInstanceId, svc.id));
    expect(revs.map((r) => r.secretRefs)).toEqual([{}]);
    const specs = siteSpecs(siteId);
    expect(specs.length).toBeGreaterThan(0);
    expect(specs.every((s) => s.resolvedSecrets === undefined)).toBe(true);
  });

  it("repeating a create with the same Idempotency-Key returns the original 202", async () => {
    const key = randomUUID();
    const first = await create(SITE, key);
    const second = await create(SITE, key);
    expect(first.status).toBe(202);
    expect(second.status).toBe(202);
    expect(second.body.data).toEqual(first.body.data);
    expect(await dbClient.db.select().from(sites)).toHaveLength(1);
  });

  it("a concurrent create with the same Idempotency-Key replays, not DOMAIN_CONFLICT", async () => {
    const key = randomUUID();
    const original = dbClient.db.transaction.bind(dbClient.db);
    let winner: Promise<Awaited<ReturnType<typeof create>>> | undefined;
    // The twin request commits between this one's replay check and its own transaction.
    vi.spyOn(dbClient.db, "transaction").mockImplementation((async (...args: Parameters<typeof original>) => {
      if (!winner) {
        winner = create(SITE, key);
        await winner;
      }
      return original(...args);
    }) as typeof original);
    const loser = await create(SITE, key);
    const first = await winner!;
    expect(first.status).toBe(202);
    expect(loser.status).toBe(202);
    expect(loser.body.data).toEqual(first.body.data);
    expect(await dbClient.db.select().from(sites)).toHaveLength(1);
  });

  it("a step running past 60 s keeps its lease", async () => {
    let statusDuringStep: string | undefined;
    sim.onJob = async (req) => {
      if (req.kind !== "db.provision") return;
      await markExpiredOperationsUnknownTransactional(dbClient.db, new Date(Date.now() + 61_000));
      const [op] = await dbClient.db.select().from(operations).where(eq(operations.kind, "site.provision"));
      statusDuringStep = op!.status;
    };
    const { operationId } = await createAndRun();
    expect(statusDuringStep).toBe("processing");
    expect((await getOp(operationId)).status).toBe("succeeded");
  });

  it("customer cannot overwrite platform secrets", async () => {
    const { siteId } = await createAndRun();
    const post = (body: unknown) => call("POST", org("/secrets"), body, { "Idempotency-Key": randomUUID() });
    expect((await post({ secretKey: "SITE_DB_PASSWORD", value: "x", siteId })).status).toBe(400);
    expect((await post({ secretKey: "HP_X", value: "x" })).status).toBe(400);
    expect((await post({ secretKey: "WP_ADMIN_PASSWORD_INITIAL", value: "x" })).status).toBe(400);
    const [platformSecret] = await dbClient.db.select().from(encryptedSecrets).where(eq(encryptedSecrets.siteId, siteId));
    expect((await call("DELETE", org(`/secrets/${platformSecret!.id}`))).status).toBe(400);
    expect(await dbClient.db.select().from(encryptedSecrets).where(eq(encryptedSecrets.id, platformSecret!.id))).toHaveLength(1);
  });

  it("generic service routes refuse a managed site", async () => {
    const { siteId } = await createAndRun();
    const svc = await webService(siteId);
    const headers = () => ({ "Idempotency-Key": randomUUID() });
    // The two generic routes are the administrator's (R207 orgs.2): even the administrator is sent to the site's page.
    // R207 addendum 4 A: that administrator must also be an owner of the organisation.
    const [admin] = await dbClient.db.select().from(users).where(eq(users.email, "admin@x.it"));
    const membershipId = `mem_${randomUUID()}`;
    await dbClient.db.insert(memberships).values({ id: membershipId, organizationId: orgId, userId: admin!.id });
    await dbClient.db.insert(membershipRoles).values({ id: `mrl_${randomUUID()}`, membershipId, roleId: "role_customer_owner" });
    const rev = await call("POST", org(`/services/${svc.id}/revisions`), { declarativeConfig: { image: "nginx:latest" } }, headers(), adminToken);
    expect(rev.status).toBe(400);
    expect(rev.body.error.message).toBe("Manage this site from its page");
    const life = await call("POST", org(`/services/${svc.id}/lifecycle`), { action: "deploy" }, headers());
    expect(life.status).toBe(400);
    expect(life.body.error.message).toBe("Manage this site from its page");
    const added = await call(
      "POST",
      org(`/sites/${siteId}/services`),
      { serviceTemplateId: "tpl_site_wordpress", name: "extra", configuration: {} },
      headers(),
      adminToken,
    );
    expect(added.status).toBe(400);
    expect(added.body.error.message).toBe("Manage this site from its page");
  });

  it("failure output stays out of customer-visible fields", async () => {
    const leak = "ERROR 1045 (28000): Access denied for user";
    sim.failNextJob("wordpress.install", 1, leak);
    const { operationId } = await createAndRun();
    const res = await call("GET", org(`/operations/${operationId}`));
    expect(res.body.data.status).toBe("failed");
    expect(res.body.data.errorMessage).toBe("Site setup did not finish");
    expect(res.raw).not.toContain("ERROR 1045");
    const [failed] = await dbClient.db.select().from(auditEvents).where(eq(auditEvents.action, "site.provision.failed"));
    expect(failed!.details).toMatchObject({ step: "install_wordpress", exitCode: 1 });
    expect(JSON.stringify(failed!.details)).toContain("ERROR 1045 (28000)");
  });

  // Issue #99: a full range of network addresses is the administrator's to fix; the page says so and never asks to retry.
  const RANGE_FULL = "This server has no room left to set up another application or site, so this action was not done. Contact the server administrator.";
  const rangeFull = () =>
    new ExecutorIpcClientError("refused", "HOST_POLICY_DENIED", 403, false, [{ field: "network", message: "x", reason: "STACK_NETWORK_RANGE_FULL" }]);

  it("a setup that finds the range of network addresses full says so, with its own code", async () => {
    vi.spyOn(sim, "deployService").mockRejectedValueOnce(rangeFull());
    const { siteId, operationId } = await createAndRun();
    const op = await getOp(operationId);
    expect(op).toMatchObject({ status: "failed", errorCode: "HOST_POLICY_DENIED", errorMessage: RANGE_FULL });
    const [site] = await dbClient.db.select().from(sites).where(eq(sites.id, siteId));
    expect(site!.status).toBe("degraded");
  });

  it("a change that finds the range full says so on the operation and on its step, and a failed one still says to try again", async () => {
    const { siteId } = await createAndRun();
    vi.spyOn(sim, "deployService").mockRejectedValueOnce(rangeFull());
    const res = await call("PATCH", siteUrl(siteId, "/runtime"), { phpVersion: "8.5" }, key());
    expect(res.status).toBe(202);
    await run();
    const full = res.body.data.operationId as string;
    expect(await getOp(full)).toMatchObject({ status: "failed", errorCode: "HOST_POLICY_DENIED", errorMessage: RANGE_FULL });
    const fullSteps = await dbClient.db.select().from(operationSteps).where(eq(operationSteps.operationId, full));
    expect(fullSteps.filter((st) => st.status === "failed").map((st) => st.message)).toEqual([RANGE_FULL]);

    sim.failNextDeploy();
    const other = await call("PATCH", siteUrl(siteId, "/runtime"), { phpVersion: "8.5" }, key());
    await run();
    const op = await getOp(other.body.data.operationId as string);
    expect(op.status).toBe("failed");
    expect(op.errorMessage).not.toBe(RANGE_FULL);
  });

  it("rejects a domain used by another site or by the panel", async () => {
    expect((await create()).status).toBe(202);
    for (const domain of ["hotel.it", "panel.test", "Hotel.IT."]) {
      const res = await create({ ...SITE, domain });
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe("DOMAIN_CONFLICT");
    }
  });

  it("no secret reaches the outbox, the operation DTO or the audit log", async () => {
    const written: string[] = [];
    const spy = vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => {
      written.push(String(chunk));
      return true;
    });
    let opRaw: string;
    try {
      const { operationId } = await createAndRun();
      opRaw = (await call("GET", org(`/operations/${operationId}`))).raw;
    } finally {
      spy.mockRestore();
    }
    expect(opRaw).not.toContain(CANARY);
    expect(written.join("")).not.toContain(CANARY);
    const dump = JSON.stringify([
      await dbClient.db.select({ p: outboxEvents.payload }).from(outboxEvents),
      await dbClient.db.select({ m: operationSteps.message }).from(operationSteps),
      await dbClient.db.select({ e: operations.errorMessage }).from(operations),
      await dbClient.db.select({ d: auditEvents.details }).from(auditEvents),
    ]);
    expect(dump).not.toContain(CANARY);
  });

  it("retry after a failed install reuses the database", async () => {
    sim.failNextJob("wordpress.install", 1);
    const { siteId, operationId } = await createAndRun();
    expect((await getOp(operationId)).status).toBe("failed");

    const retry = await call("POST", org(`/managed-sites/${siteId}/actions`), { action: "retry" }, { "Idempotency-Key": randomUUID() });
    expect(retry.status).toBe(202);
    await run();
    expect((await getOp(retry.body.data.operationId as string)).status).toBe("succeeded");

    expect(await dbClient.db.select().from(siteDatabases).where(eq(siteDatabases.siteId, siteId))).toHaveLength(1);
    const dbJobs = sim.jobs.filter((j) => j.kind === "db.provision");
    expect(dbJobs).toHaveLength(2);
    expect(dbJobs[0]!.resolvedSecrets!["HP_DB_PASSWORD"]).toMatch(/^[0-9a-f]{64}$/);
    expect(dbJobs[1]!.resolvedSecrets!["HP_DB_PASSWORD"]).toBe(dbJobs[0]!.resolvedSecrets!["HP_DB_PASSWORD"]);
    expect(sim.jobs.filter((j) => j.kind === "wordpress.install")).toHaveLength(2);
  });

  it("retry after a failed publish skips the install job", async () => {
    sim.onJob = async (req) => {
      if (req.kind === "wordpress.install") sim.failNextDeploy();
    };
    const { siteId, operationId } = await createAndRun();
    expect((await getOp(operationId)).status).toBe("failed");
    sim.onJob = undefined;

    const retry = await call("POST", org(`/managed-sites/${siteId}/actions`), { action: "retry" }, { "Idempotency-Key": randomUUID() });
    expect(retry.status).toBe(202);
    await run();
    expect((await getOp(retry.body.data.operationId as string)).status).toBe("succeeded");
    expect(sim.jobs.filter((j) => j.kind === "wordpress.install")).toHaveLength(1);
    const secrets = await dbClient.db.select().from(encryptedSecrets).where(eq(encryptedSecrets.siteId, siteId));
    expect(secrets.map((s) => s.secretKey)).toEqual(["SITE_DB_PASSWORD"]);
  });

  it("retry is refused when there is nothing to retry", async () => {
    const { siteId } = await createAndRun();
    const res = await call("POST", org(`/managed-sites/${siteId}/actions`), { action: "retry" }, { "Idempotency-Key": randomUUID() });
    expect(res.status).toBe(400);
    expect(res.body.error.message).toBe("There is nothing to retry.");
  });

  it("interrupted site.provision converges to failed, not replayed", async () => {
    const res = await create();
    const { siteId, operationId } = res.body.data as { siteId: string; operationId: string };
    await dbClient.db
      .update(operations)
      .set({ status: "processing", leaseExpiresAt: new Date(Date.now() - 5_000) })
      .where(eq(operations.id, operationId));
    await dbClient.db.update(outboxEvents).set({ status: "published" }).where(eq(outboxEvents.aggregateId, siteId));
    const deploySpy = vi.spyOn(sim, "deployService");

    const recovery = await app.outboxWorker.recoverUnknownOperations();
    expect(recovery.convergedFailed).toBe(1);
    expect((await getOp(operationId)).status).toBe("failed");
    const [site] = await dbClient.db.select().from(sites).where(eq(sites.id, siteId));
    expect(site!.status).toBe("degraded");
    expect(sim.jobs).toEqual([]);
    expect(deploySpy).not.toHaveBeenCalled();
  });

  // #438: the answer to the deploy of a site's setup, or to the removal of its services, is lost. The executor may be
  // at it still, so the operation is parked `unknown` under the site's lock, as a service.deploy is (#331), and the
  // first read that finds nothing changing fails it. Nothing is sent again.
  describe("a site change whose answer is lost waits for the executor (#438)", () => {
    const said = "Timed out waiting for docker-executor IPC response after mutating command dispatch";
    const lost = () => new ExecutorIpcClientError(said, "OPERATION_AMBIGUOUS", 502, true);
    const idle = { markedUnknown: 0, convergedSucceeded: 0, convergedFailed: 0 };
    const siteRow = async (siteId: string) => (await dbClient.db.select().from(sites).where(eq(sites.id, siteId)))[0]!;
    const opRow = async (operationId: string) =>
      (await dbClient.db.select().from(operations).where(eq(operations.id, operationId)))[0]!;
    const stepStatuses = async (operationId: string) =>
      (await dbClient.db.select().from(operationSteps).where(eq(operationSteps.operationId, operationId))).map((s) => s.status);

    /** What the executor says of every service: it is changing while `busy.changing`, and what it shows otherwise. */
    function executorSays() {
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
      return busy;
    }

    it("a setup whose deploy answer is lost stays unknown with its lock while the executor changes it, and the first read without it fails it", async () => {
      const deploy = vi.spyOn(sim, "deployService").mockRejectedValueOnce(lost());
      const busy = executorSays();
      const { siteId, operationId } = await createAndRun();

      const parked = await opRow(operationId);
      expect(parked.status).toBe("unknown");
      expect(parked.lockKey).toBe(`site:${siteId}`);
      expect(await stepStatuses(operationId)).toContain("unknown");
      // The page shows the site as being set up, not as failed; nothing else is let in under the lock.
      expect((await siteRow(siteId)).status).toBe("deploying");
      expect((await call("GET", siteUrl(siteId))).body.data.status).toBe("deploying");
      const deleted = await call("DELETE", siteUrl(siteId), { confirmName: SITE.name }, key());
      expect(deleted.status).toBe(409);
      expect(deleted.body.error.code).toBe("RESOURCE_LOCKED");
      // Try again is for a setup that failed: this one has not ended.
      const early = await call("POST", siteUrl(siteId, "/actions"), { action: "retry" }, key());
      expect(early.status).toBe(400);
      expect(early.body.error.message).toBe("There is nothing to retry.");

      // Every pass reads and leaves it: the lock stays, and nothing is sent again.
      for (let pass = 0; pass < 3; pass += 1) expect(await app.outboxWorker.recoverUnknownOperations()).toEqual(idle);
      expect((await opRow(operationId)).status).toBe("unknown");
      expect((await opRow(operationId)).lockKey).toBe(`site:${siteId}`);
      expect((await siteRow(siteId)).status).toBe("deploying");
      expect(deploy).toHaveBeenCalledTimes(1);
      expect(sim.jobs.map((j) => j.kind)).toEqual(["db.provision"]);

      // The executor is done with it: the setup fails as interrupted and the site is left for Try again, with no change sent.
      busy.changing = false;
      expect(await app.outboxWorker.recoverUnknownOperations()).toEqual({ ...idle, convergedFailed: 1 });
      expect(await getOp(operationId)).toMatchObject({ status: "failed", errorCode: "OPERATION_INTERRUPTED" });
      expect((await stepStatuses(operationId)).filter((st) => st === "unknown" || st === "running" || st === "pending")).toEqual([]);
      expect((await siteRow(siteId)).status).toBe("degraded");
      expect(deploy).toHaveBeenCalledTimes(1);
      expect(sim.jobs.map((j) => j.kind)).toEqual(["db.provision"]);

      // Now Try again is accepted, and finishes the setup.
      const retry = await call("POST", siteUrl(siteId, "/actions"), { action: "retry" }, key());
      expect(retry.status).toBe(202);
      await run();
      expect((await getOp(retry.body.data.operationId)).status).toBe("succeeded");
      expect((await siteRow(siteId)).status).toBe("ready");
    });

    it("a setup whose deploy answer is lost, with nothing changing at the first read, is failed by that read", async () => {
      vi.spyOn(sim, "deployService").mockRejectedValueOnce(lost());
      const { siteId, operationId } = await createAndRun();
      expect((await getOp(operationId)).status).toBe("unknown");

      expect(await app.outboxWorker.recoverUnknownOperations()).toEqual({ ...idle, convergedFailed: 1 });
      expect((await getOp(operationId)).status).toBe("failed");
      expect((await siteRow(siteId)).status).toBe("degraded");
    });

    it("a setup failed by the read gets its steps, its site, its outbox settle and its row in the transaction that ends it, or none of them", async () => {
      vi.spyOn(sim, "deployService").mockRejectedValueOnce(lost());
      const { siteId, operationId } = await createAndRun();
      const eventStatuses = async () =>
        (await dbClient.db.select().from(outboxEvents).where(sql`${outboxEvents.payload}->>'operationId' = ${operationId}`)).map(
          (e) => e.status,
        );
      const rows = async () =>
        (await dbClient.db.select().from(auditEvents).where(eq(auditEvents.targetId, operationId))).filter((a) =>
          a.action.startsWith("operation.recovered"),
        );
      // The sweep leaves the event of an operation in doubt as it found it.
      await dbClient.db
        .update(outboxEvents)
        .set({ status: "processing" })
        .where(sql`${outboxEvents.payload}->>'operationId' = ${operationId}`);
      const stepsBefore = await stepStatuses(operationId);
      expect(await opRow(operationId)).toMatchObject({ status: "unknown" });

      // The row that records the end cannot be written: the end is not written either, whole.
      await dbClient.db.execute(
        sql.raw(`CREATE FUNCTION hp_test_refuse_audit() RETURNS trigger AS $$
          BEGIN IF NEW.action = 'operation.recovered.failed' THEN RAISE EXCEPTION 'audit refused'; END IF; RETURN NEW; END $$ LANGUAGE plpgsql`),
      );
      await dbClient.db.execute(
        sql.raw("CREATE TRIGGER hp_test_refuse_audit BEFORE INSERT ON audit_events FOR EACH ROW EXECUTE FUNCTION hp_test_refuse_audit()"),
      );
      const refused = await app.outboxWorker.recoverUnknownOperations();
      expect(refused.recoveryErrors?.map((e) => e.operationId)).toEqual([operationId]);
      expect(await opRow(operationId)).toMatchObject({ status: "unknown", errorCode: "OPERATION_AMBIGUOUS" });
      expect(await stepStatuses(operationId)).toEqual(stepsBefore);
      expect((await siteRow(siteId)).status).toBe("deploying");
      expect(await eventStatuses()).toEqual(["processing"]);
      expect(await rows()).toHaveLength(0);

      // The next pass ends it with all of it.
      await dbClient.db.execute(sql.raw("DROP TRIGGER hp_test_refuse_audit ON audit_events"));
      expect(await app.outboxWorker.recoverUnknownOperations()).toEqual({ ...idle, convergedFailed: 1 });
      expect(await opRow(operationId)).toMatchObject({ status: "failed", errorCode: "OPERATION_INTERRUPTED" });
      expect((await stepStatuses(operationId)).filter((st) => st === "unknown" || st === "running" || st === "pending")).toEqual([]);
      expect((await siteRow(siteId)).status).toBe("degraded");
      expect(await eventStatuses()).toEqual(["failed"]);
      expect((await rows()).map((a) => a.action)).toEqual(["operation.recovered.failed"]);
    });

    it("a delete whose answer is lost keeps the site in maintenance under its lock while the executor changes it, then fails it for the customer to delete again", async () => {
      const { siteId } = await createAndRun();
      const removal = vi.spyOn(sim, "deleteService").mockRejectedValueOnce(lost());
      const busy = executorSays();
      const res = await call("DELETE", siteUrl(siteId), { confirmName: SITE.name }, key());
      expect(res.status).toBe(202);
      const operationId = res.body.data.operationId as string;
      await run();

      expect((await opRow(operationId)).status).toBe("unknown");
      expect((await opRow(operationId)).lockKey).toBe(`site:${siteId}`);
      // The site is shown as in maintenance, as for any delete in progress, and not as failed; nothing else is let in.
      expect((await siteRow(siteId)).status).toBe("maintenance");
      expect((await call("GET", siteUrl(siteId))).body.data.status).toBe("maintenance");
      const again = await call("DELETE", siteUrl(siteId), { confirmName: SITE.name }, key());
      expect(again.status).toBe(409);
      expect(again.body.error.code).toBe("RESOURCE_LOCKED");
      const restart = await call("POST", siteUrl(siteId, "/actions"), { action: "stop" }, key());
      expect(restart.status).toBe(409);

      for (let pass = 0; pass < 3; pass += 1) expect(await app.outboxWorker.recoverUnknownOperations()).toEqual(idle);
      expect((await opRow(operationId)).status).toBe("unknown");
      expect(removal).toHaveBeenCalledTimes(1);

      busy.changing = false;
      expect(await app.outboxWorker.recoverUnknownOperations()).toEqual({ ...idle, convergedFailed: 1 });
      expect(await getOp(operationId)).toMatchObject({ status: "failed", errorCode: "OPERATION_INTERRUPTED" });
      expect((await siteRow(siteId)).status).toBe("degraded");
      expect(removal).toHaveBeenCalledTimes(1);

      // The site was asked to be deleted: Try again would build it again, so it is refused, and Delete finishes the job.
      const retry = await call("POST", siteUrl(siteId, "/actions"), { action: "retry" }, key());
      expect(retry.status).toBe(409);
      const finish = await call("DELETE", siteUrl(siteId), { confirmName: SITE.name }, key());
      expect(finish.status).toBe(202);
      await run();
      expect((await getOp(finish.body.data.operationId)).status).toBe("succeeded");
      expect((await call("GET", siteUrl(siteId))).status).toBe(404);
    });

    it("an executor that cannot be read keeps the operation parked until the bound (#183), then closes it as not confirmed, sending nothing", async () => {
      vi.spyOn(sim, "deployService").mockRejectedValueOnce(lost());
      const { siteId, operationId } = await createAndRun();
      const clock = { t: Date.now() };
      app.outboxWorker.recoveryReads = new RecoveryReadBound(() => clock.t);
      const unreadable = Object.assign(new Error("executor said INTERNAL_ERROR"), { code: "INTERNAL_ERROR" });
      vi.spyOn(sim, "getObservedState").mockRejectedValue(unreadable);
      const sent = sim.jobs.length;

      expect(await app.outboxWorker.recoverUnknownOperations()).toEqual(idle);
      clock.t += RECOVERY_READ_GIVE_UP_MS - 1;
      expect(await app.outboxWorker.recoverUnknownOperations()).toEqual(idle);
      expect((await opRow(operationId)).status).toBe("unknown");
      expect((await siteRow(siteId)).status).toBe("deploying");

      clock.t += 1;
      expect(await app.outboxWorker.recoverUnknownOperations()).toEqual({ ...idle, convergedFailed: 1 });
      expect(await getOp(operationId)).toMatchObject({ status: "failed", errorCode: "OPERATION_AMBIGUOUS", errorMessage: RECOVERY_UNCONFIRMED_TEXT });
      expect((await siteRow(siteId)).status).toBe("degraded");
      const audit = (await dbClient.db.select().from(auditEvents)).filter(
        (a) => a.action === RECOVERY_UNCONFIRMED_AUDIT_ACTION && a.targetId === operationId,
      );
      expect(audit).toHaveLength(1);
      expect(sim.jobs).toHaveLength(sent);
    });

    // #459: a site job and the purge of a site are no service's own call, so the read that names the service did not see
    // them. Recovery names the site too, and the executor answers for its jobs and its purges as for a deploy.
    describe("a site job or a purge whose answer is lost is waited for too (#459)", () => {
      /** The install job goes on in the simulator, held at its hook, while its answer to the API is lost. */
      function installLosesItsAnswer() {
        let open!: () => void;
        const opened = new Promise<void>((resolve) => {
          open = resolve;
        });
        sim.onJob = async (req) => {
          if (req.kind === "wordpress.install") await opened;
        };
        const real = sim.runSiteJob.bind(sim);
        let running: Promise<unknown> = Promise.resolve();
        vi.spyOn(sim, "runSiteJob").mockImplementation(async (req) => {
          if (req.kind !== "wordpress.install") return real(req);
          running = real(req).catch(() => undefined);
          throw lost();
        });
        return {
          /** The executor ends the job. */
          end: async () => {
            open();
            await running;
          },
        };
      }

      /** The drop of the site's databases goes on in the simulator, held at its runner, while its answer to the API is lost. */
      function dropLosesItsAnswer() {
        let open!: () => void;
        const opened = new Promise<void>((resolve) => {
          open = resolve;
        });
        const handle = sim.databases.handle.bind(sim.databases);
        sim.databases.handle = (async (req: Parameters<typeof handle>[0]) => {
          if (req.op === "dropAll") await opened;
          return handle(req);
        }) as typeof handle;
        const real = sim.siteDatabases.bind(sim);
        let running: Promise<unknown> = Promise.resolve();
        const drop = vi.spyOn(sim, "siteDatabases").mockImplementation(async (req) => {
          if (req.op !== "dropAll") return real(req);
          running = real(req).catch(() => undefined);
          throw lost();
        });
        return {
          drop,
          /** The executor ends the drop. */
          end: async () => {
            open();
            await running;
          },
        };
      }

      /** The executor says the site is busy while `busy.running`, and only to a read that names the site. */
      function siteBusy(siteId: string) {
        const busy = { running: true };
        const real = sim.getObservedState.bind(sim);
        const read = vi.spyOn(sim, "getObservedState").mockImplementation(async (serviceInstanceId, named) =>
          busy.running && named === siteId
            ? {
                serviceInstanceId,
                observedStatus: "missing",
                observedRevisionHash: null,
                outOfBandModified: false,
                observedAt: new Date().toISOString(),
                restartCount: 0,
                changing: true,
              }
            : real(serviceInstanceId, named),
        );
        return { busy, read };
      }

      it("a setup whose install job answer is lost stays unknown with its lock while the job runs, and the first read after it ended fails it", async () => {
        const job = installLosesItsAnswer();
        const { siteId, operationId } = await createAndRun();

        expect(await opRow(operationId)).toMatchObject({ status: "unknown", lockKey: `site:${siteId}` });
        expect((await siteRow(siteId)).status).toBe("deploying");
        expect(sim.jobs.map((j) => j.kind)).toEqual(["db.provision", "wordpress.install"]);

        // The job still runs in the executor: every pass reads and leaves it, and sends nothing.
        for (let pass = 0; pass < 3; pass += 1) expect(await app.outboxWorker.recoverUnknownOperations()).toEqual(idle);
        expect(await opRow(operationId)).toMatchObject({ status: "unknown", lockKey: `site:${siteId}` });
        expect((await siteRow(siteId)).status).toBe("deploying");

        await job.end();
        expect(await app.outboxWorker.recoverUnknownOperations()).toEqual({ ...idle, convergedFailed: 1 });
        expect(await getOp(operationId)).toMatchObject({ status: "failed", errorCode: "OPERATION_INTERRUPTED" });
        expect((await stepStatuses(operationId)).filter((st) => st === "unknown" || st === "running" || st === "pending")).toEqual([]);
        expect((await siteRow(siteId)).status).toBe("degraded");
        expect(sim.jobs.map((j) => j.kind)).toEqual(["db.provision", "wordpress.install"]);
      });

      it("a delete whose purge answer is lost stays unknown with its lock while the purge runs, and the first read after it ended fails it", async () => {
        const { siteId } = await createAndRun();
        const service = await webService(siteId);
        const purge = vi.spyOn(sim, "purgeSite").mockRejectedValueOnce(lost());
        const { busy, read } = siteBusy(siteId);
        const res = await call("DELETE", siteUrl(siteId), { confirmName: SITE.name }, key());
        expect(res.status).toBe(202);
        const operationId = res.body.data.operationId as string;
        await run();

        expect(await opRow(operationId)).toMatchObject({ status: "unknown", lockKey: `site:${siteId}` });
        expect((await siteRow(siteId)).status).toBe("maintenance");

        for (let pass = 0; pass < 3; pass += 1) expect(await app.outboxWorker.recoverUnknownOperations()).toEqual(idle);
        expect(await opRow(operationId)).toMatchObject({ status: "unknown", lockKey: `site:${siteId}` });
        expect(read).toHaveBeenCalledWith(service.id, siteId);
        expect(purge).toHaveBeenCalledTimes(1);

        busy.running = false;
        expect(await app.outboxWorker.recoverUnknownOperations()).toEqual({ ...idle, convergedFailed: 1 });
        expect(await getOp(operationId)).toMatchObject({ status: "failed", errorCode: "OPERATION_INTERRUPTED" });
        expect((await siteRow(siteId)).status).toBe("degraded");
        expect(purge).toHaveBeenCalledTimes(1);
      });

      it("waits for the database drop of a site with no services without replaying it", async () => {
        const [allocation] = await dbClient.db.select().from(hostAllocations).where(eq(hostAllocations.organizationId, orgId));
        const siteId = `site_${randomUUID()}`;
        await dbClient.db.insert(sites).values({
          id: siteId,
          organizationId: orgId,
          hostAllocationId: allocation!.id,
          name: SITE.name,
          slug: "no-services",
          siteType: null,
          phpVersion: "8.4",
        });
        const dropped = dropLosesItsAnswer();
        const read = vi.spyOn(sim, "getObservedState");
        const purge = vi.spyOn(sim, "purgeSite");
        const res = await call("DELETE", siteUrl(siteId), { confirmName: SITE.name }, key());
        expect(res.status).toBe(202);
        const operationId = res.body.data.operationId as string;
        await run();

        try {
          expect(await app.outboxWorker.recoverUnknownOperations()).toEqual(idle);
          expect(await opRow(operationId)).toMatchObject({ status: "unknown", lockKey: `site:${siteId}` });
          expect(read).toHaveBeenCalledExactlyOnceWith(expect.any(String), siteId);
        } finally {
          await dropped.end();
        }
        expect(await app.outboxWorker.recoverUnknownOperations()).toEqual({ ...idle, convergedFailed: 1 });
        expect(await opRow(operationId)).toMatchObject({ status: "failed", errorCode: "OPERATION_INTERRUPTED" });
        expect(dropped.drop).toHaveBeenCalledTimes(1);
        expect(purge).not.toHaveBeenCalled();
      });

      // #480: the delete's last database call has no service of its own either, and the services are still there to read.
      it("a delete whose database drop answer is lost stays unknown with its lock while the drop runs, and the first read after it ended fails it (#480)", async () => {
        const { siteId } = await createAndRun();
        const service = await webService(siteId);
        const dropped = dropLosesItsAnswer();
        const read = vi.spyOn(sim, "getObservedState");
        const removal = vi.spyOn(sim, "deleteService");
        const purge = vi.spyOn(sim, "purgeSite");
        const res = await call("DELETE", siteUrl(siteId), { confirmName: SITE.name }, key());
        expect(res.status).toBe(202);
        const operationId = res.body.data.operationId as string;
        await run();

        expect(await opRow(operationId)).toMatchObject({ status: "unknown", lockKey: `site:${siteId}` });
        expect((await siteRow(siteId)).status).toBe("maintenance");
        const sent = sim.jobs.length;

        // The drop still runs in the executor: every pass reads and leaves it, and sends nothing.
        for (let pass = 0; pass < 3; pass += 1) expect(await app.outboxWorker.recoverUnknownOperations()).toEqual(idle);
        expect(await opRow(operationId)).toMatchObject({ status: "unknown", lockKey: `site:${siteId}` });
        expect((await siteRow(siteId)).status).toBe("maintenance");
        expect(read).toHaveBeenCalledWith(service.id, siteId);
        expect(dropped.drop).toHaveBeenCalledTimes(1);

        await dropped.end();
        expect(await app.outboxWorker.recoverUnknownOperations()).toEqual({ ...idle, convergedFailed: 1 });
        expect(await getOp(operationId)).toMatchObject({ status: "failed", errorCode: "OPERATION_INTERRUPTED" });
        expect((await siteRow(siteId)).status).toBe("degraded");
        // Recovery only read: no database call, job, removal or purge was sent again.
        expect(dropped.drop).toHaveBeenCalledTimes(1);
        expect(sim.jobs).toHaveLength(sent);
        expect(removal).not.toHaveBeenCalled();
        expect(purge).not.toHaveBeenCalled();
      });
    });
  });

  it("customer without site.create gets 403", async () => {
    const userId = `usr_${randomUUID()}`;
    const membershipId = `mem_${randomUUID()}`;
    await dbClient.db.insert(users).values({
      id: userId,
      email: "collab@hotel.it",
      name: "Collab",
      passwordHash: await hashPassword(PW),
    });
    await dbClient.db.insert(memberships).values({ id: membershipId, organizationId: orgId, userId });
    await dbClient.db
      .insert(membershipRoles)
      .values({ id: `mrl_${randomUUID()}`, membershipId, roleId: "role_customer_collaborator" });
    const collabToken = await login("collab@hotel.it", PW);
    const res = await call("POST", org("/managed-sites"), SITE, { "Idempotency-Key": randomUUID() }, collabToken);
    expect(res.status).toBe(403);
    expect(await dbClient.db.select().from(sites)).toHaveLength(0);
  });
  it("a collaborator without permission gets 403 before 400 on actions", async () => {
    const { siteId } = await createAndRun();
    const collabToken = await addCollaborator();
    const res = await call("POST", siteUrl(siteId, "/actions"), { action: "nonsense" }, key(), collabToken);
    expect(res.status).toBe(403);
  });

  it("a create that loses the domain race gets 409 DOMAIN_CONFLICT, not 500", async () => {
    expect((await create({ ...SITE, name: "Other", domain: "other.it" })).status).toBe(202);
    // The rival commits between the pre-check and the create transaction.
    const original = dbClient.db.transaction.bind(dbClient.db);
    vi.spyOn(dbClient.db, "transaction").mockImplementationOnce(((fn: never, cfg?: never) =>
      dbClient.db
        .update(domains)
        .set({ hostname: SITE.domain })
        .where(eq(domains.hostname, "other.it"))
        .then(() => original(fn, cfg))) as never);
    const res = await create(SITE);
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe("DOMAIN_CONFLICT");
    expect(await dbClient.db.select().from(sites)).toHaveLength(1);
  });

  it("stop then start sets desired status and enqueues the matching operation", async () => {
    const { siteId } = await createAndRun();
    const svc = await webService(siteId);

    const stop = await call("POST", siteUrl(siteId, "/actions"), { action: "stop" }, key());
    expect(stop.status).toBe(202);
    const stopOp = await getOp(stop.body.data.operationId);
    expect(stopOp.kind).toBe("service.stop");
    expect((await webService(siteId)).desiredStatus).toBe("stopped");
    await run();
    expect((await getOp(stop.body.data.operationId)).status).toBe("succeeded");
    expect(sim.getSimulatedContainerInspect(svc.id)?.State?.Running).toBe(false);

    const start = await call("POST", siteUrl(siteId, "/actions"), { action: "start" }, key());
    expect(start.status).toBe(202);
    expect((await getOp(start.body.data.operationId)).kind).toBe("service.restart");
    expect((await webService(siteId)).desiredStatus).toBe("running");
    await run();
    expect((await getOp(start.body.data.operationId)).status).toBe("succeeded");

    const [lock] = await dbClient.db.select().from(operations).where(eq(operations.id, start.body.data.operationId));
    expect(lock!.lockKey).toBe(`site:${siteId}`);
  });

  it("a stopped site shows as stopped in every view, and as ready again after Start", async () => {
    const { siteId } = await createAndRun();
    const statuses = async () => [
      (await call("GET", siteUrl(siteId))).body.data.status,
      (await call("GET", "/v1/admin/sites", undefined, {}, adminToken)).body.data.sites.find(
        (s: Json) => s.id === siteId,
      ).status,
      (await call("GET", org("/sites"))).body.data.find((s: Json) => s.id === siteId).status,
      (await call("GET", org(`/sites/${siteId}`))).body.data.status,
    ];
    await call("POST", siteUrl(siteId, "/actions"), { action: "stop" }, key());
    await run();
    expect(await statuses()).toEqual(["stopped", "stopped", "stopped", "stopped"]);
    await call("POST", siteUrl(siteId, "/actions"), { action: "start" }, key());
    await run();
    expect(await statuses()).toEqual(["ready", "ready", "ready", "ready"]);
  });

  it("a Restart of a site wanted stopped makes it wanted running", async () => {
    const { siteId } = await createAndRun();
    await call("POST", siteUrl(siteId, "/actions"), { action: "stop" }, key());
    await run();
    const restart = await call("POST", siteUrl(siteId, "/actions"), { action: "restart" }, key());
    expect(restart.status).toBe(202);
    expect((await webService(siteId)).desiredStatus).toBe("running");
    await run();
    expect((await getOp(restart.body.data.operationId)).status).toBe("succeeded");
    expect(sim.getSimulatedContainerInspect((await webService(siteId)).id)?.State?.Running).toBe(true);
    expect((await call("GET", siteUrl(siteId))).body.data.status).toBe("ready");
  });

  it("a PHP change on a stopped site is refused and writes no operation", async () => {
    const { siteId } = await createAndRun();
    await call("POST", siteUrl(siteId, "/actions"), { action: "stop" }, key());
    await run();
    const before = await dbClient.db.select().from(operations);
    const res = await call("PATCH", siteUrl(siteId, "/runtime"), { phpVersion: "8.5" }, key());
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe("VALIDATION_ERROR");
    expect(res.body.error.message).toBe("Start the site first, then change the PHP version.");
    expect(await dbClient.db.select().from(operations)).toHaveLength(before.length);
    expect((await call("GET", siteUrl(siteId))).body.data.phpVersion).toBe("8.4");
  });

  it("changing PHP version creates a revision with the new image and redeploys", async () => {
    const { siteId } = await createAndRun();
    const svc = await webService(siteId);
    const res = await call("PATCH", siteUrl(siteId, "/runtime"), { phpVersion: "8.5" }, key());
    expect(res.status).toBe(202);
    await run();
    expect((await getOp(res.body.data.operationId)).status).toBe("succeeded");

    const revs = await dbClient.db.select().from(stackRevisions).where(eq(stackRevisions.serviceInstanceId, svc.id));
    expect(revs).toHaveLength(2);
    const latest = revs.sort((a, b) => a.revisionNumber - b.revisionNumber)[1]!;
    expect((latest.declarativeConfig as Json)["image"]).toBe("wordpress:7.1.4-php8.5-apache");
    expect((latest.declarativeConfig as Json)["volumeMounts"]).toEqual(
      (revs.find((r) => r.id !== latest.id)!.declarativeConfig as Json)["volumeMounts"],
    );
    expect(siteSpecs(siteId).at(-1)!.image).toBe("wordpress:7.1.4-php8.5-apache");
    expect((await call("GET", siteUrl(siteId))).body.data.phpVersion).toBe("8.5");
  });

  // Issue #321: a repeated request answers the operation its key was first used for, whatever the site is now.
  describe("a repeated PHP change", () => {
    const revisionCount = async (siteId: string) =>
      (await dbClient.db.select().from(stackRevisions).where(eq(stackRevisions.serviceInstanceId, (await webService(siteId)).id))).length;

    it("answers the first operation with 202 after the site was stopped, and writes no second revision", async () => {
      const { siteId } = await createAndRun();
      const headers = key();
      const first = await call("PATCH", siteUrl(siteId, "/runtime"), { phpVersion: "8.5" }, headers);
      expect(first.status).toBe(202);
      await run();
      await dbClient.db.update(serviceInstances).set({ desiredStatus: "stopped" }).where(eq(serviceInstances.siteId, siteId));
      const operationsBefore = await dbClient.db.select().from(operations);

      const again = await call("PATCH", siteUrl(siteId, "/runtime"), { phpVersion: "8.5" }, headers);

      expect(again.status).toBe(202);
      expect(again.body.data.operationId).toBe(first.body.data.operationId);
      expect(await revisionCount(siteId)).toBe(2);
      expect(await dbClient.db.select().from(operations)).toHaveLength(operationsBefore.length);
    });

    it("still refuses a key that was first used for another kind of operation", async () => {
      const { siteId } = await createAndRun();
      const headers = key();
      expect((await call("POST", siteUrl(siteId, "/actions"), { action: "restart" }, headers)).status).toBe(202);
      await run();

      const res = await call("PATCH", siteUrl(siteId, "/runtime"), { phpVersion: "8.5" }, headers);

      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe("IDEMPOTENCY_CONFLICT");
      expect(await revisionCount(siteId)).toBe(1);
    });
  });

  // Issue #444: a certificate change, an address added with a certificate and an owner change take the site row, then
  // enqueue under `site:<id>`. A request that enqueues first and then updates the site row waits on them in the other
  // order: PostgreSQL aborts one side of that deadlock, and the aborted request answered 500 instead of 409. The test
  // database has one connection, so two requests cannot overlap here: the test asserts the order itself. A trigger
  // records, when an operation under `site:<id>` is inserted, whether this transaction already holds the site row
  // (a row locked FOR UPDATE carries the transaction's id in its `xmax`).
  describe("a request that updates the site row takes it before it enqueues under the site's lock", () => {
    const paths = [
      {
        name: "Try again",
        prepare: async () => {
          sim.failNextJob("wordpress.install", 1);
          const { siteId } = await createAndRun();
          return { siteId, send: () => call("POST", siteUrl(siteId, "/actions"), { action: "retry" }, key()) };
        },
      },
      {
        name: "a PHP change",
        prepare: async () => {
          const { siteId } = await createAndRun();
          return { siteId, send: () => call("PATCH", siteUrl(siteId, "/runtime"), { phpVersion: "8.5" }, key()) };
        },
      },
      {
        name: "a template version change",
        prepare: async () => {
          const { siteId } = await createAndRun();
          const added = await call(
            "POST",
            `/v1/admin/site-templates/${BUILT_IN_WORDPRESS_TEMPLATE_ID}/versions`,
            { source: BUILT_IN_WORDPRESS_SOURCE.replace("memory: 512M", "memory: 768M") },
            {},
            adminToken,
          );
          expect(added.status, added.raw).toBe(201);
          const versionId = added.body.data.id as string;
          return {
            siteId,
            send: () => call("POST", `/v1/admin/sites/${siteId}/template-version`, { versionId }, key(), adminToken),
          };
        },
      },
      {
        name: "a delete",
        prepare: async () => {
          const { siteId } = await createAndRun();
          return { siteId, send: () => call("DELETE", siteUrl(siteId), { confirmName: SITE.name }, key()) };
        },
      },
    ];

    const probeSiteLocks = async () => {
      await dbClient.db.execute(sql.raw("CREATE TABLE hp_test_lock_probe (lock_key text NOT NULL, site_row_locked boolean NOT NULL)"));
      await dbClient.db.execute(
        sql.raw(`CREATE FUNCTION hp_test_lock_probe() RETURNS trigger AS $$
          BEGIN
            IF NEW.lock_key LIKE 'site:%' THEN
              INSERT INTO hp_test_lock_probe
                SELECT NEW.lock_key, s.xmax = pg_current_xact_id()::xid FROM sites s WHERE s.id = substr(NEW.lock_key, 6);
            END IF;
            RETURN NEW;
          END $$ LANGUAGE plpgsql`),
      );
      await dbClient.db.execute(sql.raw("CREATE TRIGGER hp_test_lock_probe BEFORE INSERT ON operations FOR EACH ROW EXECUTE FUNCTION hp_test_lock_probe()"));
    };
    const probed = async () =>
      (await dbClient.db.execute(sql.raw("SELECT lock_key, site_row_locked FROM hp_test_lock_probe"))).rows;

    it.each(paths)("$name holds the site row when it enqueues", async ({ prepare }) => {
      const { siteId, send } = await prepare();
      await probeSiteLocks();

      const res = await send();

      expect(res.status, res.raw).toBe(202);
      expect(await probed()).toEqual([{ lock_key: `site:${siteId}`, site_row_locked: true }]);
    });
  });

  // Issue #319: a PHP change writes the new version and revision before its deploy runs; a deploy that fails for sure,
  // with the old container still there, puts them back in the transaction that settles it.
  describe("a PHP change whose deploy fails", () => {
    const stateOf = async (siteId: string) => {
      const svc = await webService(siteId);
      const [site] = await dbClient.db.select().from(sites).where(eq(sites.id, siteId));
      const revisions = (await dbClient.db.select().from(stackRevisions).where(eq(stackRevisions.serviceInstanceId, svc.id))).sort(
        (a, b) => a.revisionNumber - b.revisionNumber,
      );
      return { phpVersion: site!.phpVersion, current: svc.currentRevisionId, revisions };
    };
    const change = async (siteId: string, phpVersion = "8.5") => {
      const res = await call("PATCH", siteUrl(siteId, "/runtime"), { phpVersion }, key());
      expect(res.status).toBe(202);
      return res.body.data.operationId as string;
    };
    const payloadOf = async (operationId: string) =>
      (await dbClient.db.select().from(outboxEvents)).find((e) => (e.payload as Json)["operationId"] === operationId)!;

    it("records what the change replaces in the outbox, and a successful change keeps the new version and revision", async () => {
      const { siteId } = await createAndRun();
      const before = await stateOf(siteId);

      const operationId = await change(siteId);
      await run();

      expect((await getOp(operationId)).status).toBe("succeeded");
      const after = await stateOf(siteId);
      expect(after.phpVersion).toBe("8.5");
      expect(after.revisions).toHaveLength(2);
      expect(after.current).toBe(after.revisions[1]!.id);
      expect(after.current).not.toBe(before.current);
      expect((await payloadOf(operationId)).payload).toMatchObject({
        replaces: { change: "runtime", revisionId: before.current, wroteRevisionId: after.current, phpVersion: "8.4" },
      });
    });

    it("keeps the version, the current revision and the page as they were when the deploy fails for sure, and accepts the same change again", async () => {
      const { siteId } = await createAndRun();
      const before = await stateOf(siteId);
      sim.failNextDeploy();

      const operationId = await change(siteId);
      await run();

      expect((await getOp(operationId)).status).toBe("failed");
      const failed = await stateOf(siteId);
      expect(failed.phpVersion).toBe("8.4");
      expect(failed.current).toBe(before.current);
      // The attempt stays in the history, only the pointer goes back.
      expect(failed.revisions).toHaveLength(2);
      expect((await call("GET", siteUrl(siteId))).body.data.phpVersion).toBe("8.4");
      expect(siteSpecs(siteId).at(-1)!.image).toBe("wordpress:7.1.4-php8.4-apache");

      const again = await change(siteId);
      await run();
      expect((await getOp(again)).status).toBe("succeeded");
      const done = await stateOf(siteId);
      expect(done.phpVersion).toBe("8.5");
      expect(done.current).toBe(done.revisions.at(-1)!.id);
      expect(siteSpecs(siteId).at(-1)!.image).toBe("wordpress:7.1.4-php8.5-apache");
    });

    const keptAsWritten = async (siteId: string) => {
      const state = await stateOf(siteId);
      expect(state.phpVersion).toBe("8.5");
      expect(state.current).toBe(state.revisions.at(-1)!.id);
      expect(state.revisions).toHaveLength(2);
    };

    it("keeps the record as written when the executor had already removed the old container", async () => {
      const { siteId } = await createAndRun();
      const svc = await webService(siteId);
      vi.spyOn(sim, "deployService").mockImplementationOnce(async () => {
        await sim.deleteService(svc.id);
        throw new ExecutorCodedError("The container name is held", "RESOURCE_LOCKED");
      });

      const operationId = await change(siteId);
      await run();

      expect((await getOp(operationId)).status).toBe("failed");
      await keptAsWritten(siteId);
    });

    it("keeps the record as written when the container there runs the new revision", async () => {
      const { siteId } = await createAndRun();
      const svc = await webService(siteId);
      vi.spyOn(sim, "deployService").mockImplementationOnce(async () => {
        const created = (await stateOf(siteId)).revisions.at(-1)!;
        sim.simulateOutOfBandModification(svc.id, { specHash: created.specHash });
        throw new ExecutorCodedError("The engine did not answer", "DOCKER_ENGINE_UNAVAILABLE");
      });

      const operationId = await change(siteId);
      await run();

      expect((await getOp(operationId)).status).toBe("failed");
      await keptAsWritten(siteId);
    });

    it("keeps the record as written when the executor cannot be read after the failure", async () => {
      const { siteId } = await createAndRun();
      sim.failNextDeploy();
      vi.spyOn(sim, "getObservedState").mockRejectedValue(new ExecutorCodedError("The engine did not answer", "DOCKER_ENGINE_UNAVAILABLE"));

      const operationId = await change(siteId);
      await run();

      expect((await getOp(operationId)).status).toBe("failed");
      await keptAsWritten(siteId);
    });

    it("keeps the record as written when a newer revision was appended after the request", async () => {
      const { siteId } = await createAndRun();
      const svc = await webService(siteId);
      sim.failNextDeploy();
      const operationId = await change(siteId);
      const written = (await stateOf(siteId)).revisions.at(-1)!;
      await appendStackRevisionTransactional(dbClient.db, {
        serviceInstanceId: svc.id,
        organizationId: orgId,
        declarativeConfig: { ...(written.declarativeConfig as Json), WORDPRESS_DEBUG: "1" },
        secretRefs: written.secretRefs as Record<string, string>,
      });

      await run();

      expect((await getOp(operationId)).status).toBe("failed");
      const state = await stateOf(siteId);
      expect(state.phpVersion).toBe("8.5");
      expect(state.current).toBe(state.revisions.at(-1)!.id);
      expect(state.revisions).toHaveLength(3);
    });

    it("changes nothing for a deploy whose request recorded nothing", async () => {
      const { siteId } = await createAndRun();
      sim.failNextDeploy();
      const operationId = await change(siteId);
      const event = await payloadOf(operationId);
      const { replaces: _recorded, ...bare } = event.payload as Json;
      await dbClient.db.update(outboxEvents).set({ payload: bare }).where(eq(outboxEvents.id, event.id));
      const observed = vi.spyOn(sim, "getObservedState");

      await run();

      expect((await getOp(operationId)).status).toBe("failed");
      await keptAsWritten(siteId);
      expect(observed).not.toHaveBeenCalled();
    });

    it("keeps today's behaviour when the answer is lost: the operation is unknown and the record is as written", async () => {
      const { siteId } = await createAndRun();
      const said = "Timed out waiting for docker-executor IPC response after mutating command dispatch";
      vi.spyOn(sim, "deployService").mockRejectedValueOnce(new ExecutorIpcClientError(said, "OPERATION_AMBIGUOUS", 502, true));

      const operationId = await change(siteId);
      await run();

      expect((await getOp(operationId)).status).toBe("unknown");
      await keptAsWritten(siteId);
    });
  });

  it("a service.deploy keeps its lease past 60 s", async () => {
    const { siteId } = await createAndRun();
    let statusDuringDeploy: string | undefined;
    sim.onDeploy = async () => {
      await markExpiredOperationsUnknownTransactional(dbClient.db, new Date(Date.now() + 61_000));
      const [op] = await dbClient.db.select().from(operations).where(eq(operations.kind, "service.deploy"));
      statusDuringDeploy = op!.status;
    };
    const res = await call("PATCH", siteUrl(siteId, "/runtime"), { phpVersion: "8.3" }, key());
    await run();
    expect(statusDuringDeploy).toBe("processing");
    expect((await getOp(res.body.data.operationId)).status).toBe("succeeded");
  });

  it("delete requires the exact site name", async () => {
    const { siteId } = await createAndRun();
    const res = await call("DELETE", siteUrl(siteId), { confirmName: "hotel" }, key());
    expect(res.status).toBe(400);
    expect(res.body.error.details[0].field).toBe("confirmName");
    expect(await dbClient.db.select().from(sites)).toHaveLength(1);
    expect((await call("DELETE", siteUrl(siteId), { confirmName: " Hotel Bella " }, key())).status).toBe(202);
  });

  it("delete while provisioning returns RESOURCE_LOCKED", async () => {
    const created = await create();
    const { siteId } = created.body.data as { siteId: string };
    const res = await call("DELETE", siteUrl(siteId), { confirmName: SITE.name }, key());
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe("RESOURCE_LOCKED");
  });

  it("delete drops the site database and keeps the other site serving", async () => {
    const a = await createAndRun();
    const b = await createAndRun({ ...SITE, name: "Bar Sport", domain: "bar.it" });
    const [dbA] = await dbClient.db.select().from(siteDatabases).where(eq(siteDatabases.siteId, a.siteId));
    expect(dbA!.dbName).toBe(siteDatabaseIdentifier(a.siteId));
    const purge = vi.spyOn(sim, "purgeSite");
    sim.jobs.length = 0;

    const res = await call("DELETE", siteUrl(a.siteId), { confirmName: SITE.name }, key());
    expect(res.status).toBe(202);
    expect((await call("GET", siteUrl(a.siteId))).body.data.status).toBe("maintenance");
    await run();
    expect((await getOp(res.body.data.operationId)).status).toBe("succeeded");

    expect(sim.jobs.map((j) => [j.kind, j.siteId, j.params["dbName"], j.params["dbUser"]])).toEqual([
      ["db.drop", a.siteId, dbA!.dbName, dbA!.dbUser],
    ]);
    expect(purge.mock.calls).toEqual([[a.siteId]]);
    expect((await call("GET", siteUrl(a.siteId))).status).toBe(404);
    expect(await dbClient.db.select().from(serviceInstances).where(eq(serviceInstances.siteId, a.siteId))).toHaveLength(0);
    expect(await dbClient.db.select().from(domains).where(eq(domains.siteId, a.siteId))).toHaveLength(0);
    expect(await dbClient.db.select().from(encryptedSecrets).where(eq(encryptedSecrets.siteId, a.siteId))).toHaveLength(0);
    expect(await dbClient.db.select().from(siteDatabases).where(eq(siteDatabases.siteId, a.siteId))).toHaveLength(0);

    expect((await call("GET", siteUrl(b.siteId))).body.data.status).toBe("ready");
    expect(await dbClient.db.select().from(siteDatabases).where(eq(siteDatabases.siteId, b.siteId))).toHaveLength(1);
    expect(await dbClient.db.select().from(stackRevisions).where(eq(stackRevisions.serviceInstanceId, (await webService(b.siteId)).id))).toHaveLength(1);
    const audits = await dbClient.db.select().from(auditEvents).where(eq(auditEvents.action, "site.delete.succeeded"));
    expect(audits).toHaveLength(1);
  });

  it("a failed database drop keeps the site serving and delete can be requested again", async () => {
    const { siteId } = await createAndRun();
    const svc = await webService(siteId);
    sim.failNextJob("db.drop", 1);
    const first = await call("DELETE", siteUrl(siteId), { confirmName: SITE.name }, key());
    await run();
    expect((await getOp(first.body.data.operationId)).status).toBe("failed");
    expect(sim.getSimulatedContainerInspect(svc.id)?.State?.Running).toBe(true);
    expect((await webService(siteId)).id).toBe(svc.id);
    expect(await dbClient.db.select().from(siteDatabases).where(eq(siteDatabases.siteId, siteId))).toHaveLength(1);
    expect((await call("GET", siteUrl(siteId))).body.data.status).toBe("degraded");

    const second = await call("DELETE", siteUrl(siteId), { confirmName: SITE.name }, key());
    expect(second.status).toBe(202);
    await run();
    expect((await getOp(second.body.data.operationId)).status).toBe("succeeded");
    expect((await call("GET", siteUrl(siteId))).status).toBe(404);
  });

  // Issue #221: the delete asks the executor first and is refused at the request while something holds the site, so
  // the databases are never dropped from a site the executor then refuses to forget.
  describe("delete asks the executor whether the site is idle", () => {
    const WORDS = {
      restore: "A restore of this site is still finishing. Try again in a few minutes.",
      job: "A backup task of this site is running. Try again when it has finished.",
    } as const;
    let real: typeof sim.backups;
    beforeEach(() => {
      real = sim.backups.bind(sim);
    });
    const answering = (answer: () => unknown) =>
      vi.spyOn(sim, "backups").mockImplementation(((req: { action: string }) => {
        if (req.action !== "siteIdle") return real(req as never);
        try {
          return Promise.resolve(answer());
        } catch (err) {
          return Promise.reject(err);
        }
      }) as typeof sim.backups);
    const reasons = { restore: "restore_settling", job: "backup_running" } as const;
    const written = async () => ({
      operations: (await dbClient.db.select().from(operations)).length,
      outbox: (await dbClient.db.select().from(outboxEvents)).length,
    });

    it.each(["restore", "job"] as const)("refuses with 409 and the reason when the executor says %s, and writes and drops nothing", async (busy) => {
      const { siteId } = await createAndRun();
      const ask = answering(() => ({ busy }));
      const purge = vi.spyOn(sim, "purgeSite");
      sim.jobs.length = 0;
      const before = await written();

      const deleteKey = randomUUID();
      const res = await call("DELETE", siteUrl(siteId), { confirmName: SITE.name }, { "Idempotency-Key": deleteKey });
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe("RESOURCE_LOCKED");
      expect(res.body.error.details).toEqual([{ field: "siteId", message: WORDS[busy], reason: reasons[busy] }]);
      expect(res.raw).not.toMatch(/docker|executor|restic/i);
      expect(ask.mock.calls.filter(([r]) => r.action === "siteIdle").map(([r]) => r)).toEqual([{ action: "siteIdle", siteId }]);

      await run();
      expect(await written()).toEqual(before);
      expect(sim.jobs).toEqual([]);
      expect(purge).not.toHaveBeenCalled();
      expect((await call("GET", siteUrl(siteId))).body.data.status).toBe("ready");
      expect(await dbClient.db.select().from(siteDatabases).where(eq(siteDatabases.siteId, siteId))).toHaveLength(1);
      expect(await dbClient.db.select().from(serviceInstances).where(eq(serviceInstances.siteId, siteId))).toHaveLength(1);

      // Nothing was recorded under the key: once the site is idle the same request goes through.
      answering(() => ({ busy: null }));
      const again = await call("DELETE", siteUrl(siteId), { confirmName: SITE.name }, { "Idempotency-Key": deleteKey });
      expect(again.status).toBe(202);
      await run();
      expect((await getOp(again.body.data.operationId)).status).toBe("succeeded");
      expect((await call("GET", siteUrl(siteId))).status).toBe(404);
    });

    // The third column is what the one warning line names: the error's code, its class, or that the answer was unusable.
    const unanswered: ReadonlyArray<readonly [string, () => unknown, string]> = [
      ["throws", () => { throw Object.assign(new Error("ECONNREFUSED 127.0.0.1:4100 docker-executor"), { code: "DOCKER_ENGINE_UNAVAILABLE" }); }, "DOCKER_ENGINE_UNAVAILABLE"],
      ["is ambiguous", () => { throw new ExecutorIpcClientError("Timed out waiting for docker-executor IPC response", "OPERATION_AMBIGUOUS", 502, true); }, "OPERATION_AMBIGUOUS"],
      ["throws an error without a code", () => { throw new TypeError("secret volume vol_site_9 at /var/lib/docker/volumes snap_123abc"); }, "TypeError"],
      ["answers nothing", () => undefined, "unusable_answer"],
      ["answers another shape", () => ({ idle: true }), "unusable_answer"],
      ["answers an unknown busy", () => ({ busy: "later" }), "unusable_answer"],
    ];
    it.each(unanswered)("refuses as unavailable and queues nothing when the executor %s", async (_name, answer, named) => {
      const { siteId } = await createAndRun();
      answering(answer);
      const warn = vi.spyOn(Logger.prototype, "warn").mockImplementation(() => undefined);
      sim.jobs.length = 0;
      const before = await written();

      const res = await call("DELETE", siteUrl(siteId), { confirmName: SITE.name }, key());
      expect(res.status).toBe(503);
      expect(res.body.error.code).toBe("DOCKER_ENGINE_UNAVAILABLE");
      expect(res.raw).not.toContain("docker-executor");
      expect(res.raw).not.toContain("127.0.0.1");
      // One warning line says why the delete was refused: the site and what kind of failure, never the executor's words.
      const lines = warn.mock.calls.map(([line]) => String(line)).filter((line) => line.includes(siteId));
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain(named);
      expect(lines[0]).not.toMatch(/ECONNREFUSED|127\.0\.0\.1|docker-executor|vol_site|\/var\/|snap_|Timed out/);
      await run();
      expect(await written()).toEqual(before);
      expect(sim.jobs).toEqual([]);
      expect((await call("GET", siteUrl(siteId))).body.data.status).toBe("ready");
      expect(await dbClient.db.select().from(siteDatabases).where(eq(siteDatabases.siteId, siteId))).toHaveLength(1);
    });

    it("goes on as before when the executor says idle, and does not ask again for a key already accepted", async () => {
      const { siteId } = await createAndRun();
      const warn = vi.spyOn(Logger.prototype, "warn").mockImplementation(() => undefined);
      const ask = answering(() => ({ busy: null }));
      const deleteKey = { "Idempotency-Key": randomUUID() };
      const first = await call("DELETE", siteUrl(siteId), { confirmName: SITE.name }, deleteKey);
      expect(first.status).toBe(202);
      // The executor now says something else, as it would while the delete's own drop runs: a retry of the accepted
      // request is still answered with that operation, not with a refusal.
      answering(() => { throw new Error("down"); });
      const replay = await call("DELETE", siteUrl(siteId), { confirmName: SITE.name }, deleteKey);
      expect(replay.status).toBe(202);
      expect(replay.body.data.operationId).toBe(first.body.data.operationId);
      expect(ask.mock.calls.filter(([r]) => r.action === "siteIdle")).toHaveLength(1);
      expect(warn.mock.calls.filter(([line]) => String(line).includes(siteId))).toEqual([]);
      await run();
      expect((await getOp(first.body.data.operationId)).status).toBe("succeeded");
    });

    it("asks nothing when there is no executor runtime, and the delete is queued as it was", async () => {
      const { siteId } = await createAndRun();
      const ask = vi.spyOn(sim, "backups");
      Object.defineProperty(sim, "isRuntimeAvailable", { value: false });
      const res = await call("DELETE", siteUrl(siteId), { confirmName: SITE.name }, key());
      expect(res.status).toBe(202);
      expect(ask).not.toHaveBeenCalled();
    });
  });

  it("logs return demuxed lines and clamp tail", async () => {
    const { siteId } = await createAndRun();
    const svc = await webService(siteId);
    const lines = Array.from({ length: 600 }, (_, i) => ({
      at: "2026-11-08T10:00:00.000Z",
      stream: i % 2 ? ("stderr" as const) : ("stdout" as const),
      text: `line ${String(i)}`,
    }));
    sim.setServiceLogs(svc.id, lines);
    const spy = vi.spyOn(sim, "getServiceLogs");

    const two = await call("GET", siteUrl(siteId, "/logs?tail=2"));
    expect(two.status).toBe(200);
    expect(two.body.data).toEqual(lines.slice(-2));
    expect((await call("GET", siteUrl(siteId, "/logs?tail=99999"))).body.data).toHaveLength(500);
    await call("GET", siteUrl(siteId, "/logs?tail=0"));
    await call("GET", siteUrl(siteId, "/logs"));
    expect(spy.mock.calls.map((c) => c[1])).toEqual([2, 500, 1, 200]);
  });

  it("a log line reaches the customer and the administrator without control or direction characters (#283)", async () => {
    const { siteId } = await createAndRun();
    const at = "2026-11-08T10:00:00.000Z";
    // An override (U+202E), an isolate (U+2066), ESC, NUL and an unpaired surrogate, then a line that must stay as it is.
    const hostile = "open \u202Egpj.exe \u2066x\u001B[31m red\u0000 end\uD83D";
    const kept = "family 👨\u200D👩\u200D👧 and\ttab, zero width non-joiner a\u200Cb";
    sim.setServiceLogs((await webService(siteId)).id, [
      { at, stream: "stdout", text: hostile },
      { at, stream: "stderr", text: kept },
    ]);
    const expected = [
      { at, stream: "stdout", text: "open gpj.exe x[31m red end" },
      { at, stream: "stderr", text: kept },
    ];
    expect((await call("GET", siteUrl(siteId, "/logs"))).body.data).toEqual(expected);
    expect((await call("GET", `/v1/admin/sites/${siteId}/logs`, undefined, {}, adminToken)).body.data).toEqual(expected);
  });

  it("a third log read of one organisation at once gets 429 RATE_LIMITED without reaching the executor", async () => {
    const { siteId } = await createAndRun();
    type Lines = Awaited<ReturnType<typeof sim.getServiceLogs>>;
    const held: Array<(lines: Lines) => void> = [];
    const spy = vi.spyOn(sim, "getServiceLogs").mockImplementation(
      () => new Promise<Lines>((resolve) => held.push(resolve)),
    );
    const two = [call("GET", siteUrl(siteId, "/logs")), call("GET", siteUrl(siteId, "/logs"))];
    await vi.waitFor(() => expect(spy).toHaveBeenCalledTimes(2));
    const third = await call("GET", siteUrl(siteId, "/logs"));
    expect(third.status).toBe(429);
    expect(third.body.error.code).toBe("RATE_LIMITED");
    expect(spy).toHaveBeenCalledTimes(2);
    // The administrator's read is not counted, so it gets through while the customer's two are held.
    const adminRead = call("GET", `/v1/admin/sites/${siteId}/logs`, undefined, {}, adminToken);
    await vi.waitFor(() => expect(spy).toHaveBeenCalledTimes(3));
    for (const resolve of held) resolve([]);
    expect((await adminRead).status).toBe(200);
    expect((await Promise.all(two)).map((r) => r.status)).toEqual([200, 200]);
    spy.mockRestore();
    expect((await call("GET", siteUrl(siteId, "/logs"))).status).toBe(200);
    // Two failed reads would fill both slots if a failure kept its slot.
    const off = Object.assign(new Error("off"), { code: "NOT_SUPPORTED" });
    vi.spyOn(sim, "getServiceLogs").mockRejectedValueOnce(off).mockRejectedValueOnce(off);
    expect((await call("GET", siteUrl(siteId, "/logs"))).status).toBe(503);
    expect((await call("GET", siteUrl(siteId, "/logs"))).status).toBe(503);
    expect((await call("GET", siteUrl(siteId, "/logs"))).status).toBe(200);
  });

  it("logs answer 503 when the executor does not support them", async () => {
    const { siteId } = await createAndRun();
    vi.spyOn(sim, "getServiceLogs").mockRejectedValue(Object.assign(new Error("off"), { code: "NOT_SUPPORTED" }));
    const res = await call("GET", siteUrl(siteId, "/logs"));
    expect(res.status).toBe(503);
    expect(res.body.error.code).toBe("DOCKER_ENGINE_UNAVAILABLE");
  });

  it("logs keep what the executor said away from the customer on a time-out", async () => {
    const { siteId } = await createAndRun();
    const said = "Timed out waiting for docker-executor IPC response after mutating command dispatch";
    vi.spyOn(sim, "getServiceLogs").mockRejectedValue(new ExecutorIpcClientError(said, "OPERATION_AMBIGUOUS", 502, true));
    const res = await call("GET", siteUrl(siteId, "/logs"));
    expect(res.status).toBe(503);
    expect(res.body.error.code).toBe("DOCKER_ENGINE_UNAVAILABLE");
    expect(res.body.error.message).toBe("The logs are not available right now. Try again in a few minutes.");
    expect(res.raw).not.toContain("docker-executor");
  });

  it("a stop whose answer is lost shows the site's member one fixed sentence, and keeps the executor's words in the audit row", async () => {
    const { siteId } = await createAndRun();
    const said = "Timed out waiting for docker-executor IPC response after mutating command dispatch";
    vi.spyOn(sim, "stopService").mockRejectedValueOnce(new ExecutorIpcClientError(said, "OPERATION_AMBIGUOUS", 502, true));
    const stop = await call("POST", siteUrl(siteId, "/actions"), { action: "stop" }, key());
    expect(stop.status).toBe(202);
    await run();

    const res = await call("GET", org(`/operations/${stop.body.data.operationId}`));
    expect(res.status).toBe(200);
    expect(res.raw).not.toContain("docker-executor");
    expect(res.body.data).toMatchObject({ status: "unknown", errorCode: "OPERATION_AMBIGUOUS", errorMessage: APP_STACK_UNCERTAIN_TEXT });
    const unknownSteps = (res.body.data.steps as Json[]).filter((s) => s.status === "unknown");
    expect(unknownSteps.length).toBeGreaterThan(0);
    expect(unknownSteps.map((s) => s.message)).toEqual(unknownSteps.map(() => APP_STACK_UNCERTAIN_TEXT));

    const rows = await dbClient.db.select().from(auditEvents).where(eq(auditEvents.targetId, stop.body.data.operationId as string));
    expect(rows.find((r) => r.action === "operation.ambiguous")?.details).toMatchObject({ reason: said });
  });

  it("customer cannot act on a site of another organization", async () => {
    const foreign = (await createAndRun()).siteId;
    const [mine] = await dbClient.db.select().from(organizations).where(eq(organizations.id, orgId));
    const otherOrg = `org_${randomUUID()}`;
    await dbClient.db
      .insert(organizations)
      .values({ id: otherOrg, platformInstallationId: mine!.platformInstallationId, name: "Bar Sport", slug: "bar-sport" });
    const [alloc] = await dbClient.db.select().from(hostAllocations).where(eq(hostAllocations.organizationId, orgId));
    const otherAlloc = `alloc_${randomUUID()}`;
    await dbClient.db
      .insert(hostAllocations)
      .values({ id: otherAlloc, hostId: alloc!.hostId, organizationId: otherOrg, status: "active" });
    await moveSiteToOrganizationTransactional(dbClient.db, {
      siteId: foreign,
      fromOrganizationId: orgId,
      toOrganizationId: otherOrg,
      toHostAllocationId: otherAlloc,
      masterKey: KEY.toString("hex"),
    });
    const opsBefore = (await dbClient.db.select().from(operations)).length;

    const attempts = [
      call("POST", siteUrl(foreign, "/actions"), { action: "stop" }, key()),
      call("PATCH", siteUrl(foreign, "/runtime"), { phpVersion: "8.5" }, key()),
      call("DELETE", siteUrl(foreign), { confirmName: "Bar" }, key()),
      call("GET", siteUrl(foreign, "/logs")),
    ];
    expect((await Promise.all(attempts)).map((r) => r.status)).toEqual([404, 404, 404, 404]);
    expect(await dbClient.db.select().from(operations)).toHaveLength(opsBefore);
  });

  it("a delete that fails after the database drop can be requested again and removes everything", async () => {
    const { siteId } = await createAndRun();
    vi.spyOn(sim, "purgeSite").mockRejectedValueOnce(new Error("boom"));
    const first = await call("DELETE", siteUrl(siteId), { confirmName: SITE.name }, key());
    await run();
    expect((await getOp(first.body.data.operationId)).status).toBe("failed");
    expect((await call("GET", siteUrl(siteId))).body.data.status).toBe("degraded");

    const second = await call("DELETE", siteUrl(siteId), { confirmName: SITE.name }, key());
    expect(second.status).toBe(202);
    await run();
    expect((await getOp(second.body.data.operationId)).status).toBe("succeeded");
    expect(sim.jobs.filter((j) => j.kind === "db.drop")).toHaveLength(2);
    expect((await call("GET", siteUrl(siteId))).status).toBe(404);
    expect(await dbClient.db.select().from(serviceInstances).where(eq(serviceInstances.siteId, siteId))).toHaveLength(0);
  });

  it("customer-visible step and error texts never use internal words", async () => {
    const { siteId } = await createAndRun();
    const act = (action: string) => call("POST", siteUrl(siteId, "/actions"), { action }, key());
    await act("stop");
    await run();
    await act("start");
    await run();
    await act("restart");
    await run();
    await call("PATCH", siteUrl(siteId, "/runtime"), { phpVersion: "8.5" }, key());
    await run();
    sim.failNextDeploy();
    await call("PATCH", siteUrl(siteId, "/runtime"), { phpVersion: "8.3" }, key());
    await run();
    await call("DELETE", siteUrl(siteId), { confirmName: SITE.name }, key());
    await run();

    const ops = await dbClient.db.select().from(operations);
    expect(ops.map((o) => o.kind).sort()).toEqual(
      ["service.deploy", "service.deploy", "service.restart", "service.restart", "service.stop", "site.delete", "site.provision"],
    );
    expect(ops.filter((o) => o.status === "failed").length).toBe(1);
    const steps = await dbClient.db.select().from(operationSteps);
    const texts = [...steps.flatMap((x) => [x.label, x.message ?? ""]), ...ops.map((o) => o.errorMessage ?? "")];
    const forbidden = /\b(containers?|images?|docker|volumes?|networks?|revisions?|services?|templates?|mariadb|jobs?|organi[sz]ations?)\b/i;
    expect(texts.filter((t) => forbidden.test(t))).toEqual([]);
  });

  it("deleting a revision directly is still refused", async () => {
    const { siteId } = await createAndRun();
    await expect(
      dbClient.db.delete(stackRevisions).where(eq(stackRevisions.serviceInstanceId, (await webService(siteId)).id)),
    ).rejects.toThrow();
  });
});
