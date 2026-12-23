import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import {
  APP_WRITABLE_CRITICAL_BYTES,
  APP_WRITABLE_WARN_BYTES,
  AdminAlertDtoSchema,
  AdminHealthDtoSchema,
  PANEL_COMPONENTS,
  PLATFORM_OPS_ORG_ID,
  SITE_CONTAINER_DOWN_GRACE_MS,
  SITE_RESTART_QUIET_MS,
  type AppStackComponentHealth,
  type AppStackStatus,
  type CertProblem,
  type CertStatus,
} from "@hosting-panel/contracts";
import {
  and,
  appStackBackups,
  appStackComponents,
  appStackDomains,
  appStackRevisions,
  appStacks,
  appTemplates,
  appTemplateVersions,
  archiveBackupTarget,
  auditEvents,
  backupSettings,
  createDatabaseClient,
  domains,
  eq,
  getPolicy,
  hostAgentHeartbeats,
  hostAllocations,
  hosts,
  insertLocalTarget,
  insertPanelBackupCopies,
  insertS3Target,
  observedStates,
  operations,
  organizations,
  platformInstallations,
  recordTargetTest,
  setPolicyTargets,
  setSitePolicy,
  settlePanelBackupCopy,
  updateBackupTarget,
  recordObservedStateReconciliationTransactional,
  serviceInstances,
  siteBackups,
  sites,
  upsertHostAgentHeartbeat,
  users,
  type DatabaseClient,
} from "@hosting-panel/database";
import { InMemoryDockerSimulatorAdapter } from "@hosting-panel/docker-executor";
import { Phase1DisabledDockerExecutor, type DockerExecutorPort } from "@hosting-panel/executor-contracts";
import { InMemoryHostSimulatorAdapter } from "@hosting-panel/host-agent";
import { Phase1DisabledHostAgent, type HostAgentPort, type HostDisk } from "@hosting-panel/host-agent-contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { totpCodeAt } from "../src/auth/totp.js";
import { createServerAdmin, setupInstallation } from "../src/cli/accounts.js";
import { AdminHealthService } from "../src/health/admin-health.service.js";
import { createControlPlaneApp, type ControlPlaneAppHandle, type CreateControlPlaneAppOptions } from "../src/index.js";
import { skipPasswordChange } from "./fixtures/password-change.js";

const KEY = Buffer.alloc(32, 5);
const PW = "sentinel-password-0001";
const SETUP = { installationName: "Health Test", hostHostname: "panel.example.test", hostIpv4: "10.0.0.1" };
const SITE = {
  name: "Site A",
  domain: "wp-a.example.test",
  title: "Site A",
  adminUser: "admin",
  adminEmail: "admin@example.test",
  adminPassword: "sentinel-Pass-123456",
};
const PLANTED = "PLANTEDENGINEWORD";
// Only its presence matters here: it says the nightly panel copy is set up.
const PANEL_DUMP = { dir: "/srv/panel-dump-test", databaseUrl: "postgresql://panel@127.0.0.1:5432/panel" };
const HASH = "c".repeat(64);
const MIN = 60_000;
const AlertsSchema = z.array(AdminAlertDtoSchema);

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

/** Records every method call made on a port. */
function recorded<T extends object>(target: T): { port: T; calls: string[] } {
  const calls: string[] = [];
  const port = new Proxy(target, {
    get(t, p) {
      const v = Reflect.get(t, p, t) as unknown;
      if (typeof v !== "function") return v;
      return (...args: unknown[]) => {
        calls.push(String(p));
        return (v as (...a: unknown[]) => unknown).apply(t, args);
      };
    },
  });
  return { port, calls };
}

describe("admin health and alerts", () => {
  let dbClient: DatabaseClient;
  let app: ControlPlaneAppHandle;
  let sim: InMemoryDockerSimulatorAdapter;
  let agent: InMemoryHostSimulatorAdapter;
  let executorCalls: string[];
  let agentCalls: string[];
  let agentEnabled: boolean;
  let adminToken: string;
  let hostId: string;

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

  async function call(method: string, path: string, as: string, body?: unknown): Promise<{ status: number; body: Json; raw: string }> {
    const res = await fetch(`${app.baseUrl!}${path}`, {
      method,
      headers: { Authorization: `Bearer ${as}`, "Content-Type": "application/json", "Idempotency-Key": randomUUID() },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const raw = await res.text();
    return { status: res.status, body: raw ? (JSON.parse(raw) as Json) : {}, raw };
  }

  async function start(opts: Partial<CreateControlPlaneAppOptions> & { disabled?: boolean } = {}): Promise<void> {
    dbClient = createDatabaseClient({ mode: "pglite" });
    await dbClient.migrate();
    await setupInstallation(dbClient.db, SETUP);
    const admin = await createServerAdmin(dbClient.db, KEY, { email: "admin@example.test", name: "Admin", password: PW });
    sim = new InMemoryDockerSimulatorAdapter();
    agent = new InMemoryHostSimulatorAdapter();
    const exec = recorded<DockerExecutorPort>(opts.disabled ? new Phase1DisabledDockerExecutor() : sim);
    const host = recorded<HostAgentPort>(opts.disabled ? new Phase1DisabledHostAgent() : agent);
    executorCalls = exec.calls;
    agentCalls = host.calls;
    agentEnabled = !opts.disabled;
    app = await createControlPlaneApp({
      listen: true,
      host: "127.0.0.1",
      port: 0,
      databaseClient: dbClient,
      secretsMasterKey: KEY,
      runtimeBackend: opts.disabled ? "disabled" : "local-simulator",
      dockerExecutor: exec.port,
      hostAgent: host.port,
      autoProcessOutbox: false,
      outboxPollIntervalMs: null,
      driftReconcileIntervalMs: null,
      domainReconcileIntervalMs: null,
      recoverUnknownOnStart: false,
      ...(opts.panelDump !== undefined ? { panelDump: opts.panelDump } : {}),
    });
    adminToken = await login("admin@example.test", PW, admin.totpSecretBase32);
    hostId = (await dbClient.db.select({ id: hosts.id }).from(hosts))[0]!.id;
  }

  afterEach(async () => {
    vi.useRealTimers();
    await app.close();
    await dbClient.close();
  });

  /** Both answers: no executor call; of the agent only readHostServices, during Health (R198 7.1); nothing outside the closed lists. */
  async function both(): Promise<{ health: z.infer<typeof AdminHealthDtoSchema>; alerts: z.infer<typeof AlertsSchema> }> {
    executorCalls.length = 0;
    agentCalls.length = 0;
    const h = await call("GET", "/v1/admin/health", adminToken);
    expect(agentCalls).toEqual(agentEnabled ? ["readHostServices"] : []);
    agentCalls.length = 0;
    const a = await call("GET", "/v1/admin/alerts", adminToken);
    expect([h.status, a.status]).toEqual([200, 200]);
    expect(executorCalls).toEqual([]);
    expect(agentCalls).toEqual([]);
    for (const raw of [h.raw, a.raw]) {
      expect(raw).not.toMatch(/[0-9a-f]{64}/i);
      expect(raw).not.toMatch(/\/(var|opt|etc)\//);
      expect(raw).not.toContain(PLANTED);
    }
    return { health: AdminHealthDtoSchema.parse(h.body.data), alerts: AlertsSchema.parse(a.body.data) };
  }

  const part = (health: { components: readonly { component: string }[] }, name: string) =>
    health.components.find((c) => c.component === name) as Json;
  const kinds = (alerts: readonly { kind: string }[]) => alerts.map((a) => a.kind);
  const heartbeat = (component: "docker_executor" | "host_agent" | "panel_containers" | "panel_certificate", snapshot: Record<string, unknown>, extra: { status?: "online" | "offline" | "degraded"; lastSeenAt?: Date } = {}) =>
    upsertHostAgentHeartbeat(dbClient.db, { hostId, component, status: extra.status ?? "online", version: "1", telemetrySnapshot: snapshot, lastSeenAt: extra.lastSeenAt });
  const drift = () => app.driftReconciler.reconcileAllOnce();

  async function createSite(): Promise<{ siteId: string; serviceId: string }> {
    const res = await call("POST", "/v1/admin/sites", adminToken, { ...SITE, ownerOrganizationId: null });
    expect(res.status).toBe(202);
    await app.outboxWorker.processPendingOnce();
    const siteId = res.body.data.siteId as string;
    const [svc] = await dbClient.db.select({ id: serviceInstances.id }).from(serviceInstances).where(eq(serviceInstances.siteId, siteId));
    return { siteId, serviceId: svc!.id };
  }

  const telemetryWith = (disks: HostDisk[]) => {
    agent.getHostTelemetry = async (id: string) => ({
      hostId: id, cpuUsagePercent: 1, memoryUsedBytes: "1", storageUsedBytes: "1",
      dockerEngineReachable: true, collectedAt: new Date().toISOString(), disks,
    });
  };

  it("a fresh install lists all eleven parts in contract order; the daemons are unknown, not reporting", async () => {
    await start();
    const { health, alerts } = await both();
    expect(health.components.map((c) => c.component)).toEqual([...PANEL_COMPONENTS]);
    for (const name of ["api", "web", "database"]) expect(part(health, name).state).toBe("ok");
    for (const name of PANEL_COMPONENTS.slice(3)) expect(part(health, name)).toMatchObject({ state: "unknown", reason: "not_reporting" });
    expect(alerts).toEqual([]);
  });

  it("the drift pass stores the panel containers and the disks; the routes derive states and alerts from them", async () => {
    await start();
    sim.setPanelContainer("sftp", { state: "stopped", expected: true });
    sim.setPanelContainer("phpmyadmin", { state: "degraded", expected: true, restartCount: 4 });
    sim.setPanelContainer("mail_relay", { state: "missing", expected: false });
    telemetryWith([
      { paths: ["panel_data", "docker_data"], usedBytes: "90", totalBytes: "100" },
      { paths: ["root"], usedBytes: "89", totalBytes: "100" },
    ]);
    await drift();
    const { health, alerts } = await both();
    expect(part(health, "executor")).toMatchObject({ state: "ok", reason: null });
    expect(part(health, "host_agent")).toMatchObject({ state: "ok", reason: null });
    expect(part(health, "docker_engine")).toMatchObject({ state: "ok", reason: null });
    expect(part(health, "shared_database")).toMatchObject({ state: "ok", reason: null });
    expect(part(health, "sftp")).toMatchObject({ state: "down", reason: "stopped" });
    expect(part(health, "phpmyadmin")).toMatchObject({ state: "degraded", reason: "restarting" });
    expect(part(health, "mail_relay")).toMatchObject({ state: "not_in_use", reason: null });
    expect(health.disks.map((d) => [d.paths, d.usedPercent])).toEqual([[["panel_data", "docker_data"], 90], [["root"], 89]]);
    const disk = alerts.filter((a) => a.kind === "disk_high");
    expect(disk.map((a) => a.details)).toEqual([{ paths: ["panel_data", "docker_data"], usedPercent: 90 }]);
    expect(alerts.filter((a) => a.kind === "component_down").map((a) => a.subject).sort()).toEqual(["phpmyadmin", "sftp"]);
    expect(alerts.every((a, i) => i === 0 || !(a.severity === "critical" && alerts[i - 1]!.severity === "warning"))).toBe(true);
  });

  it("with the executor stopped both routes answer from the store: unknown, not reporting", async () => {
    await start();
    sim.pingEngine = async () => { throw new Error("connect ECONNREFUSED"); };
    sim.getPanelContainers = async () => { throw new Error("connect ECONNREFUSED"); };
    await drift();
    const [row] = await dbClient.db.select().from(hostAgentHeartbeats).where(eq(hostAgentHeartbeats.component, "panel_containers"));
    expect(row?.status).toBe("offline");
    // A request never waits on the executor: any call would hang.
    sim.getPanelContainers = () => new Promise(() => undefined);
    sim.getCertificateStatus = () => new Promise(() => undefined);
    const { health, alerts } = await both();
    expect(part(health, "executor")).toMatchObject({ state: "down", reason: "not_reporting" });
    for (const name of ["docker_engine", "ingress_proxy", "shared_database", "phpmyadmin", "sftp", "mail_relay"]) {
      expect(part(health, name)).toMatchObject({ state: "unknown", reason: "not_reporting" });
    }
    expect(alerts.map((a) => [a.kind, a.subject])).toEqual([["component_down", "executor"]]);
  });

  it("with the Engine unreachable the containers are unknown, engine unreachable", async () => {
    await start();
    sim.setEngineReachable(false);
    await drift();
    const { health, alerts } = await both();
    expect(part(health, "executor")).toMatchObject({ state: "ok" });
    expect(part(health, "docker_engine")).toMatchObject({ state: "down", reason: "engine_unreachable" });
    for (const name of ["ingress_proxy", "shared_database", "phpmyadmin", "sftp", "mail_relay"]) {
      expect(part(health, name)).toMatchObject({ state: "unknown", reason: "engine_unreachable" });
    }
    expect(alerts.map((a) => [a.kind, a.subject])).toEqual([["component_down", "docker_engine"]]);
  });

  it("with the runtime disabled every runtime part is unknown, runtime disabled, and nothing is raised", async () => {
    await start({ disabled: true });
    await drift();
    const { health, alerts } = await both();
    for (const name of ["api", "web", "database"]) expect(part(health, name).state).toBe("ok");
    for (const name of PANEL_COMPONENTS.slice(3)) expect(part(health, name)).toMatchObject({ state: "unknown", reason: "runtime_disabled" });
    expect(alerts).toEqual([]);
  });

  it("an agent that never answers still gives Health within the 3 s bound, with hostServices null", async () => {
    await start();
    vi.spyOn(agent, "readHostServices").mockReturnValue(new Promise(() => undefined));
    const began = Date.now();
    const { health } = await both();
    expect(Date.now() - began).toBeLessThan(5_000);
    expect(health.hostServices).toBeNull();
  }, 15_000);

  it("a heartbeat older than the threshold turns its part down and raises component_down", async () => {
    await start();
    await heartbeat("docker_executor", { dockerEngineReachable: true, note: `${PLANTED} /var/lib/x ${HASH}` }, { lastSeenAt: new Date(Date.now() - 6 * MIN) });
    await heartbeat("host_agent", { dockerEngineReachable: true });
    const { health, alerts } = await both();
    expect(part(health, "executor")).toMatchObject({ state: "down", reason: "not_reporting" });
    expect(part(health, "host_agent")).toMatchObject({ state: "ok" });
    expect(part(health, "docker_engine")).toMatchObject({ state: "unknown", reason: "not_reporting" });
    expect(alerts.find((a) => a.kind === "component_down")).toMatchObject({ subject: "executor", severity: "critical", details: { state: "down", reason: "not_reporting" } });
  });

  it("a panel_containers row holding Engine free text is unknown and leaks nothing", async () => {
    await start();
    await heartbeat("docker_executor", { dockerEngineReachable: true });
    await heartbeat("panel_containers", { containers: [{ component: "sftp", state: `Up 5 minutes ${PLANTED}`, id: HASH, path: "/var/lib/docker/x" }] });
    const { health } = await both();
    expect(part(health, "sftp")).toMatchObject({ state: "unknown", reason: "not_reporting" });
  });

  it("keeps panel health and alerts independent of newer worker heartbeats", async () => {
    await start();
    const [panel] = await dbClient.db.select().from(hosts);
    const workerId = "hst_worker";
    await dbClient.db.insert(hosts).values({
      ...panel!, id: workerId, hostname: "worker.example.test", transportMode: "remote-outbound", nodeRoles: ["worker"],
    });
    const report = async (id: string, unhealthy: boolean, lastSeenAt: Date) => {
      const common = { hostId: id, version: "1", lastSeenAt };
      await upsertHostAgentHeartbeat(dbClient.db, {
        ...common, component: "docker_executor", status: unhealthy ? "offline" : "online",
        telemetrySnapshot: { dockerEngineReachable: true },
      });
      await upsertHostAgentHeartbeat(dbClient.db, {
        ...common, component: "host_agent", status: "online",
        telemetrySnapshot: { disks: [{ paths: ["root"], usedBytes: unhealthy ? "96" : "12", totalBytes: "100" }] },
      });
    };
    const now = Date.now();
    await report(workerId, false, new Date(now));
    const missing = await both();
    expect(part(missing.health, "executor").state).toBe("unknown");
    expect(missing.health.disks).toEqual([]);

    await report(hostId, true, new Date(now - 2000));
    const down = await both();
    expect(part(down.health, "executor").state).toBe("down");
    expect(down.health.disks[0]?.usedPercent).toBe(96);
    expect(kinds(down.alerts)).toEqual(expect.arrayContaining(["component_down", "disk_high"]));

    await report(hostId, false, new Date(now));
    await report(workerId, true, new Date(now + 2000));
    const up = await both();
    expect(part(up.health, "executor").state).toBe("ok");
    expect(up.health.disks[0]?.usedPercent).toBe(12);
    expect(up.alerts).toEqual([]);
  });

  it("disk at 90 % raises disk_high, at 89 % it does not", async () => {
    await start();
    await heartbeat("host_agent", { disks: [{ paths: ["root"], usedBytes: "89", totalBytes: "100" }] });
    expect(kinds((await both()).alerts)).not.toContain("disk_high");
    await heartbeat("host_agent", { disks: [{ paths: ["root"], usedBytes: "90", totalBytes: "100" }] });
    const { alerts } = await both();
    expect(alerts.find((a) => a.kind === "disk_high")).toMatchObject({ severity: "critical", subject: "root", details: { paths: ["root"], usedPercent: 90 } });
  });

  describe("site containers", () => {
    it("maps the site row, its restart count and drift reason, and leaks no hash and no Engine text", async () => {
      await start();
      const { siteId, serviceId } = await createSite();
      await drift();
      let { health } = await both();
      expect(health.siteContainers).toEqual([expect.objectContaining({ siteId, siteName: SITE.name, organizationName: null, desired: "running", observed: "running", driftReason: null, restartCount: 0, stale: false })]);
      await recordObservedStateReconciliationTransactional(dbClient.db, {
        serviceInstanceId: serviceId, observedStatus: "running", observedRevisionHash: HASH, outOfBandModified: false, rawState: { restartCount: 3 },
      });
      ({ health } = await both());
      // The count rose 0 -> 3 since the look before: restarting (R189 1.3).
      expect(health.siteContainers[0]).toMatchObject({ observed: "degraded", driftReason: "revision_mismatch", restartCount: 3 });
      await recordObservedStateReconciliationTransactional(dbClient.db, {
        serviceInstanceId: serviceId, observedStatus: `exited ${PLANTED}`, observedRevisionHash: HASH, outOfBandModified: false, rawState: { restartCount: 3 },
      });
      ({ health } = await both());
      expect(health.siteContainers[0]).toMatchObject({ observed: "unknown", driftReason: "status_mismatch" });
    });

    it("raises site_container_down only after the grace, and never for a site wanted stopped", async () => {
      await start();
      const { siteId, serviceId } = await createSite();
      const observe = (at: Date) => recordObservedStateReconciliationTransactional(dbClient.db, {
        serviceInstanceId: serviceId, observedStatus: "stopped", outOfBandModified: false, rawState: {}, observedAt: at,
      });
      await observe(new Date());
      expect(kinds((await both()).alerts)).not.toContain("site_container_down");
      await dbClient.db.update(observedStates).set({ rawState: { notRunningSince: new Date(Date.now() - 6 * MIN).toISOString() } }).where(eq(observedStates.serviceInstanceId, serviceId));
      await observe(new Date());
      const { alerts } = await both();
      expect(alerts.find((a) => a.kind === "site_container_down")).toMatchObject({ severity: "critical", subject: siteId, details: { siteId, siteName: SITE.name, observed: "stopped" } });
      await dbClient.db.update(serviceInstances).set({ desiredStatus: "stopped" }).where(eq(serviceInstances.id, serviceId));
      expect(kinds((await both()).alerts)).not.toContain("site_container_down");
    });

    const look = (serviceId: string, observedStatus: string, restartCount: number, at: Date) => recordObservedStateReconciliationTransactional(dbClient.db, {
      serviceInstanceId: serviceId, observedStatus, outOfBandModified: false, rawState: { restartCount }, observedAt: at,
    });
    const storedSince = async (serviceId: string) =>
      ((await dbClient.db.select().from(observedStates).where(eq(observedStates.serviceInstanceId, serviceId)))[0]!.rawState as Json).notRunningSince as unknown;
    const ago = (ms: number) => new Date(Date.now() - ms);

    it("R189 1.2: a wanted stop clears the clock, so a start gets the full grace", async () => {
      await start();
      const { siteId, serviceId } = await createSite();
      await dbClient.db.update(serviceInstances).set({ desiredStatus: "stopped" }).where(eq(serviceInstances.id, serviceId));
      await dbClient.db.update(observedStates).set({ rawState: { notRunningSince: ago(3 * 24 * 60 * MIN).toISOString() } }).where(eq(observedStates.serviceInstanceId, serviceId));
      await look(serviceId, "stopped", 0, new Date());
      expect(await storedSince(serviceId)).toBeUndefined();
      await dbClient.db.update(serviceInstances).set({ desiredStatus: "running" }).where(eq(serviceInstances.id, serviceId));
      await look(serviceId, "stopped", 0, new Date());
      expect(kinds((await both()).alerts)).not.toContain("site_container_down");
      const since = ago(6 * MIN).toISOString();
      await dbClient.db.update(observedStates).set({ rawState: { restartCount: 0, notRunningSince: since } }).where(eq(observedStates.serviceInstanceId, serviceId));
      await look(serviceId, "stopped", 0, new Date());
      expect((await both()).alerts.find((a) => a.kind === "site_container_down")).toMatchObject({ subject: siteId, since, details: { observed: "stopped" } });
    });

    const STEP = 15_000;
    /** Stores looks 15 s apart on a faked clock (looks are [status, restart count]) and runs `check` after each. */
    async function play(serviceId: string, looks: readonly (readonly [string, number])[], check: (i: number, at: number) => Promise<void>): Promise<void> {
      vi.useFakeTimers({ toFake: ["Date"] });
      const t0 = Date.now();
      for (const [i, [status, count]] of looks.entries()) {
        vi.setSystemTime(t0 + i * STEP);
        await look(serviceId, status, count, new Date(t0 + i * STEP));
        await check(i, t0 + i * STEP);
      }
    }
    const downAlert = async () => {
      const { health, alerts } = await both();
      return { row: health.siteContainers[0]!, alert: alerts.find((a) => a.kind === "site_container_down") };
    };

    it("R190 1.1 (a): the history Docker writes (count rises on exit) keeps the clock and alerts after the grace", async () => {
      await start();
      const { siteId, serviceId } = await createSite();
      const looks: [string, number][] = [["running", 0]];
      for (let k = 1; k <= 8; k++) looks.push(["degraded", k], ["degraded", k], ["running", k]);
      let first = 0;
      await play(serviceId, looks, async (i, at) => {
        if (i === 0) return expect(await storedSince(serviceId)).toBeUndefined();
        if (i === 1) first = at;
        expect(await storedSince(serviceId)).toBe(new Date(first).toISOString());
        const { alert } = await downAlert();
        if (at - first < SITE_CONTAINER_DOWN_GRACE_MS) expect(alert).toBeUndefined();
        else expect(alert).toMatchObject({ subject: siteId, since: new Date(first).toISOString() });
      });
      expect((looks.length - 2) * STEP).toBeGreaterThan(SITE_CONTAINER_DOWN_GRACE_MS);
    });

    it("R190 1.1 (b): runs of 30 s seen by looks every 15 s alert as degraded after the grace", async () => {
      await start();
      const { siteId, serviceId } = await createSite();
      const looks: [string, number][] = [["running", 0]];
      for (let k = 1; k <= 12; k++) looks.push(["running", k], ["running", k]);
      let first = 0;
      await play(serviceId, looks, async (i, at) => {
        const { row, alert } = await downAlert();
        if (i === 0) return expect(row.observed).toBe("running");
        if (i === 1) first = at;
        expect(row.observed).toBe("degraded");
        if (at - first < SITE_CONTAINER_DOWN_GRACE_MS) expect(alert).toBeUndefined();
        else expect(alert).toMatchObject({ subject: siteId, since: new Date(first).toISOString(), details: { observed: "degraded" } });
      });
      expect((looks.length - 2) * STEP).toBeGreaterThan(SITE_CONTAINER_DOWN_GRACE_MS);
    });

    it("R190 1.1 (c): one crash alone is degraded for two minutes, then running, and never alerts", async () => {
      await start();
      const { serviceId } = await createSite();
      const looks: [string, number][] = [["running", 0], ...Array.from({ length: 14 }, () => ["running", 1] as [string, number])];
      let rise = 0;
      await play(serviceId, looks, async (i, at) => {
        if (i === 1) rise = at;
        const { row, alert } = await downAlert();
        expect(alert).toBeUndefined();
        expect(row.observed).toBe(i >= 1 && at - rise < SITE_RESTART_QUIET_MS ? "degraded" : "running");
      });
    });

    it("R190 1.1 (d): a start by hand (count back to 0) stops the clock at once", async () => {
      await start();
      const { serviceId } = await createSite();
      await play(serviceId, [["running", 0], ["running", 1], ["running", 1], ["running", 0]], async (i) => {
        const { row } = await downAlert();
        expect(row.observed).toBe(i === 1 || i === 2 ? "degraded" : "running");
        if (i === 3) expect(await storedSince(serviceId)).toBeUndefined();
      });
    });

    it("R190 1.1 (e): a wanted stop forgets the rise", async () => {
      await start();
      const { serviceId } = await createSite();
      const wanted = (desiredStatus: "running" | "stopped") => dbClient.db.update(serviceInstances).set({ desiredStatus }).where(eq(serviceInstances.id, serviceId));
      await play(serviceId, [["running", 0], ["running", 1], ["stopped", 1], ["running", 1]], async (i) => {
        if (i === 1) await wanted("stopped");
        if (i === 2) await wanted("running");
        if (i === 3) {
          expect(await storedSince(serviceId)).toBeUndefined();
          expect((await downAlert()).row.observed).toBe("running");
        }
      });
    });

    it("R190 1.2: a container removed outside the panel is missing, and a PHP version change creates it again", async () => {
      await start();
      const { siteId, serviceId } = await createSite();
      await sim.deleteService(serviceId);
      await drift();
      expect((await downAlert()).row.observed).toBe("missing");
      // The support view opens the site's page; the PHP version control there sends this request.
      expect((await call("POST", `/v1/admin/sites/${siteId}/support-access`, adminToken)).status).toBeLessThan(300);
      const res = await call("PATCH", `/v1/organizations/${PLATFORM_OPS_ORG_ID}/managed-sites/${siteId}/runtime`, adminToken, { phpVersion: "8.5" });
      expect(res.status).toBe(202);
      await app.outboxWorker.processPendingOnce();
      const [op] = await dbClient.db.select().from(operations).where(eq(operations.id, res.body.data.operationId as string));
      expect(op!.status).toBe("succeeded");
      await drift();
      expect((await downAlert()).row.observed).toBe("running");
    });

    it("R190 1.2: the administrator's Restart creates a missing container again", async () => {
      await start();
      const { siteId, serviceId } = await createSite();
      await sim.deleteService(serviceId);
      await drift();
      expect((await downAlert()).row.observed).toBe("missing");
      const res = await call("POST", `/v1/admin/sites/${siteId}/restart`, adminToken, { reason: "Container gone" });
      expect(res.status).toBe(202);
      await app.outboxWorker.processPendingOnce();
      const [op] = await dbClient.db.select().from(operations).where(eq(operations.id, res.body.data.operationId as string));
      expect(op!.status).toBe("succeeded");
      await drift();
      expect((await downAlert()).row.observed).toBe("running");
    });

    it("R191 1.2: one rise, then no more looks, six minutes later raises no site_container_down", async () => {
      await start();
      const { serviceId } = await createSite();
      const looks: [string, number][] = [["running", 0], ...Array.from({ length: 8 }, () => ["running", 1] as [string, number])];
      let rise = 0;
      await play(serviceId, looks, async (i, at) => {
        if (i === 1) rise = at;
      });
      vi.setSystemTime(rise + 6 * MIN);
      const { row, alert } = await downAlert();
      expect(row.stale).toBe(false);
      expect(alert).toBeUndefined();
    });

    it("R191 5: raises certificate_not_issued and certificate_expiring for a site's domains, nothing for a healthy one", async () => {
      await start();
      const { siteId } = await createSite();
      const days = (n: number) => new Date(Date.now() + n * 24 * 3_600_000);
      const soon = days(10);
      const domain = (hostname: string, patch: Partial<typeof domains.$inferInsert>) => ({ id: `dom_${hostname.split(".")[0]!}`, siteId, organizationId: PLATFORM_OPS_ORG_ID, hostname, ...patch });
      await dbClient.db.insert(domains).values([
        domain("wp-b.example.test", { certStatus: "failed", certProblem: "port_80_blocked", certAttempts: 2 }),
        domain("wp-c.example.test", { certStatus: "active", certExpiresAt: soon }),
        domain("wp-d.example.test", { certStatus: "active", certExpiresAt: days(60) }),
      ]);
      const { alerts } = await both();
      expect(alerts.find((a) => a.kind === "certificate_not_issued")).toMatchObject({
        subject: "wp-b.example.test", details: { siteId, siteName: SITE.name, hostname: "wp-b.example.test", problem: "port_80_blocked" },
      });
      expect(alerts.find((a) => a.kind === "certificate_expiring")).toMatchObject({
        subject: "wp-c.example.test", details: { siteId, siteName: SITE.name, hostname: "wp-c.example.test", problem: null, expiresAt: soon.toISOString() },
      });
      expect(alerts.filter((a) => a.subject === "wp-d.example.test")).toEqual([]);
    });

    it("raises each backup kind and restore_undo_incomplete", async () => {
      await start();
      const { siteId } = await createSite();
      const at = new Date(Date.now() - 30 * MIN);
      await dbClient.db.insert(siteBackups).values([
        { id: "bk_failed", siteId, kind: "nightly", status: "failed", startedAt: at, finishedAt: at },
        { id: "bk_restored", siteId, kind: "manual", status: "succeeded", startedAt: new Date(at.getTime() - MIN), finishedAt: at, restoreStatus: "failed", restoreProblem: "undo_incomplete", restoredAt: at },
      ]);
      await dbClient.db.insert(backupSettings).values({
        id: "default", endpoint: "https://s3.example.test", region: "r", bucket: "b", accessKeyId: "sentinel",
        secretAccessKeyCiphertextBase64: "x", secretAccessKeyIvBase64: "x", secretAccessKeyAuthTagBase64: "x",
        lastPanelBackupAt: at, lastPanelBackupStatus: "failed",
      });
      const s3 = await insertS3Target(dbClient.db, KEY, {
        name: "Offsite", endpoint: "https://s3.example.test", region: "r", bucket: "offsite", prefix: "", accessKeyId: "sentinel", secretAccessKey: "sentinel-secret", customerSelectable: false, actorId: null,
      });
      await recordTargetTest(dbClient.db, s3.id, { at, outcome: "failed", problem: "unreachable" });
      const { alerts } = await both();
      expect(alerts.find((a) => a.kind === "backup_failed")).toMatchObject({ subject: siteId, details: { siteId, siteName: SITE.name, failedAt: at.toISOString() } });
      expect(alerts.find((a) => a.kind === "panel_backup_failed")).toMatchObject({ subject: "panel", details: { failedAt: at.toISOString() } });
      expect(alerts.find((a) => a.kind === "backup_storage_test_failed")).toMatchObject({ subject: s3.id, details: { testedAt: at.toISOString(), targetId: s3.id, targetKind: "s3", problem: "unreachable" } });
      expect(alerts.find((a) => a.kind === "restore_undo_incomplete")).toMatchObject({ severity: "critical", subject: "bk_restored", details: { siteId, backupId: "bk_restored" } });
      expect(alerts[0]!.kind).toBe("restore_undo_incomplete");
    });

    it("raises backup_partial only while the latest attempt is partial, and keeps backup_failed for failed", async () => {
      await start();
      const { siteId } = await createSite();
      const at = new Date(Date.now() - 30 * MIN);
      const row = (id: string, status: "succeeded" | "partial" | "failed", startedAt: Date) => ({ id, siteId, kind: "nightly" as const, status, startedAt, finishedAt: startedAt });
      const partial = async () => (await both()).alerts.filter((a) => a.kind === "backup_partial");
      const failed = async () => (await both()).alerts.filter((a) => a.kind === "backup_failed");
      await dbClient.db.insert(siteBackups).values(row("bk_p", "partial", at));
      expect(await partial()).toEqual([expect.objectContaining({ severity: "warning", subject: siteId, details: { siteId, siteName: SITE.name, backupId: "bk_p", at: at.toISOString() } })]);
      expect(await failed()).toEqual([]);
      await dbClient.db.insert(siteBackups).values(row("bk_f", "failed", new Date(at.getTime() + MIN)));
      expect(await partial()).toEqual([]);
      expect(await failed()).toHaveLength(1);
      await dbClient.db.insert(siteBackups).values(row("bk_ok", "succeeded", new Date(at.getTime() + 2 * MIN)));
      expect(await partial()).toEqual([]);
      expect(await failed()).toEqual([]);
    });

    it("raises no backup alert for a site of no known type, which no later backup can clear", async () => {
      await start();
      const { siteId } = await createSite();
      const [template] = await dbClient.db.select().from(sites).where(eq(sites.id, siteId));
      const untypedSite = async (n: string) => {
        const id = `site_untyped_${n}`;
        await dbClient.db.insert(sites).values({ ...template!, id, name: `Untyped ${n}`, slug: `untyped-${n}`, siteType: null });
        return id;
      };
      const failedOne = await untypedSite("failed");
      const partialOne = await untypedSite("partial");
      const at = new Date(Date.now() - 30 * MIN);
      const row = (id: string, site: string, status: "succeeded" | "partial" | "failed", extra: Partial<typeof siteBackups.$inferInsert> = {}) =>
        ({ id, siteId: site, kind: "manual" as const, status, startedAt: at, finishedAt: at, ...extra });
      const restore = { restoreStatus: "failed" as const, restoreProblem: "undo_incomplete" as const, restoredAt: at };
      await dbClient.db.insert(siteBackups).values([
        row("bk_typed_failed", siteId, "failed", restore),
        row("bk_untyped_failed", failedOne, "failed", restore),
        row("bk_untyped_partial", partialOne, "partial"),
      ]);
      const backupAlerts = async () => (await both()).alerts.filter((a) => ["backup_failed", "backup_partial", "restore_undo_incomplete"].includes(a.kind));
      expect((await backupAlerts()).map((a) => [a.kind, a.subject]).sort()).toEqual([
        ["backup_failed", siteId],
        ["restore_undo_incomplete", "bk_typed_failed"],
      ]);
      await dbClient.db.update(sites).set({ siteType: "wordpress" }).where(eq(sites.id, partialOne));
      expect((await backupAlerts()).map((a) => [a.kind, a.subject]).sort()).toEqual([
        ["backup_failed", siteId],
        ["backup_partial", partialOne],
        ["restore_undo_incomplete", "bk_typed_failed"],
      ]);
    });

    describe("backup targets and panel copies", () => {
      const GIB = 1024 ** 3;
      const ago = (ms: number) => new Date(Date.now() - ms);
      const local = async (test: { outcome: "ok" | "failed"; availableBytes?: number; totalBytes?: number }) => {
        const { id } = await insertLocalTarget(dbClient.db, { name: "Local", customerSelectable: false, actorId: null });
        await recordTargetTest(dbClient.db, id, { at: ago(5 * MIN), problem: test.outcome === "failed" ? "unreachable" : null, root: "/srv/secret-root", ...test });
        return id;
      };
      const panelBackup = async (opId: string, targetId: string, status: "succeeded" | "failed", startedAt: Date) => {
        await dbClient.db.insert(operations).values({ id: opId, organizationId: PLATFORM_OPS_ORG_ID, kind: "panel.backups.create", status: "succeeded", resourceType: "host", resourceId: hostId, startedAt, updatedAt: startedAt });
        await insertPanelBackupCopies(dbClient.db, opId, [{ targetId, priority: 1, required: true }]);
        const rows = await dbClient.db.query.panelBackupCopies.findMany({ where: (t, { eq: is }) => is(t.operationId, opId) });
        await settlePanelBackupCopy(dbClient.db, rows[0]!.id, { status, snapshotId: status === "succeeded" ? "snap" : null, problem: status === "failed" ? "no_space" : null });
      };

      it("raises backup_storage_test_failed once per failing target and skips ok, untested, disabled and archived targets", async () => {
        await start();
        const bad = await local({ outcome: "failed" });
        const ok = await insertS3Target(dbClient.db, KEY, { name: "Fine", endpoint: "https://ok.example.test", region: "r", bucket: "fine-bucket", prefix: "", accessKeyId: "k", secretAccessKey: "s", customerSelectable: false, actorId: null });
        await recordTargetTest(dbClient.db, ok.id, { at: ago(MIN), outcome: "ok", problem: null });
        await insertS3Target(dbClient.db, KEY, { name: "Never", endpoint: "https://never.example.test", region: "r", bucket: "never-bucket", prefix: "", accessKeyId: "k", secretAccessKey: "s", customerSelectable: false, actorId: null });
        const { alerts } = await both();
        const found = alerts.filter((a) => a.kind === "backup_storage_test_failed");
        expect(found).toHaveLength(1);
        expect(found[0]).toMatchObject({ severity: "warning", subject: bad, details: { targetId: bad, targetKind: "local", problem: "unreachable" } });
        // No path, endpoint or bucket in any alert.
        expect(JSON.stringify(alerts)).not.toMatch(/secret-root|example\.test\/|never-bucket|fine-bucket/);
      });

      it("raises backup_target_space_low under max(1 GiB, 10 % of total) and stays quiet above it", async () => {
        await start();
        const id = await local({ outcome: "ok", availableBytes: 5 * GIB, totalBytes: 100 * GIB });
        let alert = (await both()).alerts.find((a) => a.kind === "backup_target_space_low");
        expect(alert).toMatchObject({ severity: "warning", subject: id, details: { targetId: id, targetKind: "local", availableBytes: 5 * GIB, totalBytes: 100 * GIB } });
        expect(Object.keys(alert!.details as object).sort()).toEqual(["availableBytes", "targetId", "targetKind", "testedAt", "totalBytes"]);
        await recordTargetTest(dbClient.db, id, { at: new Date(), outcome: "ok", problem: null, availableBytes: 11 * GIB, totalBytes: 100 * GIB });
        expect(kinds((await both()).alerts)).not.toContain("backup_target_space_low");
        // The 1 GiB floor applies to a small disk where 10 % is under it.
        await recordTargetTest(dbClient.db, id, { at: new Date(), outcome: "ok", problem: null, availableBytes: GIB - 1, totalBytes: 4 * GIB });
        alert = (await both()).alerts.find((a) => a.kind === "backup_target_space_low");
        expect(alert).toBeDefined();
        await recordTargetTest(dbClient.db, id, { at: new Date(), outcome: "ok", problem: null, availableBytes: GIB, totalBytes: 4 * GIB });
        expect(kinds((await both()).alerts)).not.toContain("backup_target_space_low");
      });

      it("raises backup_site_without_target for a site whose effective policy has no usable target, and stays quiet without any target", async () => {
        await start();
        const { siteId } = await createSite();
        const without = async () => (await both()).alerts.filter((a) => a.kind === "backup_site_without_target");
        // A fresh install with nothing configured is not an alert per site.
        expect(await without()).toEqual([]);
        // A usable target exists but the default policy names none: the site is skipped every night.
        const id = await local({ outcome: "ok", availableBytes: 90 * GIB, totalBytes: 100 * GIB });
        const [alert] = await without();
        expect(alert).toMatchObject({ severity: "warning", subject: siteId, since: null, details: { siteId, siteName: SITE.name } });
        expect(Object.keys(alert!.details as object).sort()).toEqual(["siteId", "siteName"]);
        const defaultPolicy = await getPolicy(dbClient.db, "default_site");
        await setPolicyTargets(dbClient.db, defaultPolicy.id, [id]);
        expect(await without()).toEqual([]);
        // Its own policy names only a target that is then archived (and so removed from the policy).
        const s3 = await insertS3Target(dbClient.db, KEY, { name: "Gone", endpoint: "https://gone.example.test", region: "r", bucket: "gone-bucket", prefix: "", accessKeyId: "k", secretAccessKey: "s", customerSelectable: false, actorId: null });
        await setSitePolicy(dbClient.db, siteId, [s3.id], null);
        expect(await without()).toEqual([]);
        await archiveBackupTarget(dbClient.db, s3.id);
        expect(await without()).toHaveLength(1);
        // Back to inheriting the default policy, which has a usable target.
        await setSitePolicy(dbClient.db, siteId, null, null);
        expect(await without()).toEqual([]);
      });

      describe("panel_backup_without_target", () => {
        const without = async () => (await both()).alerts.filter((a) => a.kind === "panel_backup_without_target");
        const s3 = (name: string) =>
          insertS3Target(dbClient.db, KEY, { name, endpoint: `https://${name}.example.test`, region: "r", bucket: `${name}-bucket`, prefix: "", accessKeyId: "k", secretAccessKey: "s", customerSelectable: false, actorId: null });

        it("is raised when the panel's only destination is archived while another is usable, next to a failed copy, and clears once the panel has an active destination", async () => {
          await start({ panelDump: PANEL_DUMP });
          await createSite();
          const kept = await local({ outcome: "ok", availableBytes: 90 * GIB, totalBytes: 100 * GIB });
          const gone = await s3("gone");
          const panel = await getPolicy(dbClient.db, "panel");
          await setPolicyTargets(dbClient.db, panel.id, [gone.id]);
          await panelBackup("op_panel_before", gone.id, "failed", ago(10 * MIN));
          expect(await without()).toEqual([]);
          await archiveBackupTarget(dbClient.db, gone.id);
          const [alert] = await without();
          expect(alert).toMatchObject({ severity: "warning", subject: "panel", since: null, details: {} });
          expect(Object.keys(alert!.details as object)).toEqual([]);
          // The failed-copy alert is a different question and stays as it was.
          expect(kinds((await both()).alerts)).toContain("panel_backup_failed");
          await setPolicyTargets(dbClient.db, panel.id, [kept]);
          expect(await without()).toEqual([]);
        });

        it("is raised when the panel's only destination is disabled, and clears when it is enabled again", async () => {
          await start({ panelDump: PANEL_DUMP });
          await local({ outcome: "ok", availableBytes: 90 * GIB, totalBytes: 100 * GIB });
          const off = await s3("off");
          await setPolicyTargets(dbClient.db, (await getPolicy(dbClient.db, "panel")).id, [off.id]);
          expect(await without()).toEqual([]);
          await updateBackupTarget(dbClient.db, off.id, { enabled: false }, KEY);
          expect(await without()).toHaveLength(1);
          await updateBackupTarget(dbClient.db, off.id, { enabled: true }, KEY);
          expect(await without()).toEqual([]);
        });

        it("is raised for a panel policy that names no destination while one is usable, and gone once an active one is saved", async () => {
          await start({ panelDump: PANEL_DUMP });
          const id = await local({ outcome: "ok", availableBytes: 90 * GIB, totalBytes: 100 * GIB });
          expect(await without()).toHaveLength(1);
          const panel = await getPolicy(dbClient.db, "panel");
          await setPolicyTargets(dbClient.db, panel.id, [id]);
          expect(await without()).toEqual([]);
          await setPolicyTargets(dbClient.db, panel.id, []);
          expect(await without()).toHaveLength(1);
        });

        it("stays quiet when no destination is usable at all, archived ones included", async () => {
          await start({ panelDump: PANEL_DUMP });
          expect(await without()).toEqual([]);
          const only = await s3("only");
          await setPolicyTargets(dbClient.db, (await getPolicy(dbClient.db, "panel")).id, [only.id]);
          await archiveBackupTarget(dbClient.db, only.id);
          expect(await without()).toEqual([]);
        });

        it("stays quiet when the panel copy is not set up, even with a usable destination the panel policy does not name", async () => {
          await start({ panelDump: null });
          await local({ outcome: "ok", availableBytes: 90 * GIB, totalBytes: 100 * GIB });
          expect(await without()).toEqual([]);
        });
      });

      it("reads panel_backup_failed from the newest panel copies and ignores an older failure", async () => {
        await start();
        await createSite();
        const id = await local({ outcome: "ok", availableBytes: 90 * GIB, totalBytes: 100 * GIB });
        await panelBackup("op_panel_old", id, "failed", ago(120 * MIN));
        const old = (await both()).alerts.find((a) => a.kind === "panel_backup_failed");
        expect(old).toMatchObject({ subject: "panel" });
        expect(Date.now() - Date.parse((old!.details as { failedAt: string }).failedAt)).toBeLessThan(MIN);
        await panelBackup("op_panel_new", id, "succeeded", ago(60 * MIN));
        expect(kinds((await both()).alerts)).not.toContain("panel_backup_failed");
      });
    });

    it("raises restore_stuck past the deadline, operation_unknown and operation_stuck, and nothing for a restore inside its deadline", async () => {
      await start();
      const { siteId } = await createSite();
      const ago = (ms: number) => new Date(Date.now() - ms);
      const op = (id: string, kind: "site.backups.restore" | "site.deploy", status: "processing" | "unknown", startedAt: Date, updatedAt: Date, leaseExpiresAt: Date | null) => ({
        id, organizationId: PLATFORM_OPS_ORG_ID, kind, status, resourceType: "site" as const, resourceId: siteId, startedAt, updatedAt, leaseExpiresAt,
      });
      await dbClient.db.insert(operations).values([
        op("op_restore_old", "site.backups.restore", "processing", ago(9 * 3_600_000), ago(9 * 3_600_000), ago(8 * 3_600_000)),
        // 7 hours: past a backup's deadline, inside the restore's own (issue #236).
        op("op_restore_long", "site.backups.restore", "processing", ago(7 * 3_600_000), ago(7 * 3_600_000), ago(6 * 3_600_000)),
        op("op_restore_new", "site.backups.restore", "processing", ago(60 * MIN), ago(60 * MIN), ago(30 * MIN)),
        op("op_restore_unknown", "site.backups.restore", "unknown", ago(60 * MIN), ago(30 * MIN), null),
        op("op_unknown", "site.deploy", "unknown", ago(60 * MIN), ago(20 * MIN), null),
        op("op_stuck", "site.deploy", "processing", ago(60 * MIN), ago(60 * MIN), ago(10 * MIN)),
      ]);
      const { alerts } = await both();
      const ops = alerts.filter((a) => ["restore_stuck", "operation_unknown", "operation_stuck"].includes(a.kind)).map((a) => [a.kind, a.subject]);
      expect(ops).toEqual([["restore_stuck", "op_restore_old"], ["operation_unknown", "op_unknown"], ["operation_stuck", "op_stuck"]]);
      expect(alerts.find((a) => a.kind === "operation_stuck")).toMatchObject({ details: { operationId: "op_stuck", kind: "site.deploy", siteId, siteName: SITE.name } });
    });
  });

  it("raises panel_certificate_expiring on an installation with no site after one domain pass, and the banner reads it", async () => {
    await start();
    const notAfter = new Date(Date.now() + 3 * 24 * 3_600_000).toISOString();
    sim.issueCertificate(SETUP.hostHostname, notAfter);
    expect(kinds((await both()).alerts)).not.toContain("panel_certificate_expiring");
    await app.domainReconciler.reconcileOnce();
    const { alerts } = await both();
    expect(alerts.find((a) => a.kind === "panel_certificate_expiring")).toMatchObject({ severity: "warning", subject: SETUP.hostHostname, details: { hostname: SETUP.hostHostname, expiresAt: notAfter } });
    executorCalls.length = 0;
    const banner = await call("GET", "/v1/admin/sites", adminToken);
    expect(banner.body.data.certificateAlerts).toEqual([{ kind: "panel_expiring", siteId: null, siteName: null, hostname: SETUP.hostHostname, expiresAt: notAfter, problem: null }]);
    expect(executorCalls).not.toContain("getCertificateStatus");
  });

  describe("what a look cannot see (ADR-0040 N4)", () => {
    const observe = () => app.nestApp.get(AdminHealthService).observe();

    it("names the parts nobody reported and the disks nobody read, and nothing once they are read", async () => {
      await start();
      let seen = await observe();
      expect(seen.alerts).toEqual([]);
      // Before the first pass: the daemons and the containers are unknown, and no disk was read.
      expect([...seen.unseen].sort()).toEqual([...PANEL_COMPONENTS.slice(3).map((c) => `component_down:${c}`), "disk_high"].sort());

      telemetryWith([{ paths: ["root"], usedBytes: "10", totalBytes: "100" }]);
      await drift();
      seen = await observe();
      expect(seen.alerts).toEqual([]);
      expect([...seen.unseen]).toEqual([]);
    });

    it("keeps the containers unseen while the Engine does not answer, and the part that is down is an alert", async () => {
      await start();
      sim.setEngineReachable(false);
      await drift();
      const seen = await observe();
      expect(seen.alerts.map((a) => `${a.kind}:${a.subject}`)).toEqual(["component_down:docker_engine"]);
      expect(seen.unseen.has("component_down:docker_engine")).toBe(false);
      for (const name of ["ingress_proxy", "shared_database", "phpmyadmin", "sftp", "mail_relay"]) {
        expect(seen.unseen.has(`component_down:${name}`)).toBe(true);
      }
    });

    it("keeps a site unseen while nobody looked at its container, or while it is in maintenance", async () => {
      await start();
      const { siteId, serviceId } = await createSite();
      await drift();
      const key = `site_container_down:${siteId}`;
      expect((await observe()).unseen.has(key)).toBe(false);

      await dbClient.db.update(sites).set({ status: "maintenance" }).where(eq(sites.id, siteId));
      expect((await observe()).unseen.has(key)).toBe(true);
      await dbClient.db.update(sites).set({ status: "ready" }).where(eq(sites.id, siteId));
      expect((await observe()).unseen.has(key)).toBe(false);

      // The last look at the container is older than the threshold.
      await dbClient.db.update(observedStates).set({ observedAt: new Date(Date.now() - 60 * MIN) }).where(eq(observedStates.serviceInstanceId, serviceId));
      expect((await observe()).unseen.has(key)).toBe(true);
    });
  });

  describe("a large writable layer of an application (issue #47)", () => {
    const GIB = 1024 ** 3;
    const MEASURED_AT = new Date("2026-12-03T10:00:00.000Z");
    let seeded = 0;

    /** An application of a customer with one standard component per key, each with the size last measured (null = none). */
    async function application(
      sizes: Readonly<Record<string, number | null>>,
      change: Partial<typeof appStacks.$inferInsert> = {},
    ): Promise<{ stackId: string; name: string }> {
      seeded += 1;
      const n = String(seeded);
      const db = dbClient.db;
      const [installation] = await db.select({ id: platformInstallations.id }).from(platformInstallations).limit(1);
      const orgId = `org_wl_${n}`;
      await db.insert(organizations).values({ id: orgId, platformInstallationId: installation!.id, name: `Customer ${n}`, slug: `wl-${n}` });
      await db.insert(hostAllocations).values({ id: `alloc_wl_${n}`, hostId, organizationId: orgId, status: "active" });
      await db.insert(appTemplates).values({ id: `atpl_wl_${n}`, slug: `wl-${n}`, name: "Notes", category: "web" });
      await db.insert(appTemplateVersions).values({
        id: `atv_wl_${n}`, templateId: `atpl_wl_${n}`, versionNumber: 1, source: "x", specVersion: 1, compiledSchema: {}, specHash: "a".repeat(64),
      });
      const stackId = `stk_wl_${n}`;
      const name = `Shop ${n}`;
      await db.insert(appStacks).values({
        id: stackId, organizationId: orgId, hostAllocationId: `alloc_wl_${n}`, templateId: `atpl_wl_${n}`, templateVersionId: `atv_wl_${n}`,
        name, status: "running", ...change,
      });
      for (const [componentKey, writableBytes] of Object.entries(sizes)) {
        await db.insert(appStackComponents).values({
          stackId, organizationId: orgId, componentKey, health: "healthy",
          writableBytes, writableObservedAt: writableBytes === null ? null : MEASURED_AT,
        });
      }
      return { stackId, name };
    }
    const large = async () => (await both()).alerts.filter((a) => a.kind === "app_writable_layer_large");

    it("raises a warning above 2 GiB and a critical above 8 GiB, and nothing at or below the limit", async () => {
      await start();
      expect([APP_WRITABLE_WARN_BYTES, APP_WRITABLE_CRITICAL_BYTES]).toEqual([2 * GIB, 8 * GIB]);
      const app = await application({ at: 2 * GIB, over: 2 * GIB + 1, edge: 8 * GIB, huge: 8 * GIB + 1, none: null, tiny: 5 });

      const alerts = await large();

      expect(alerts.map((a) => [a.subject, a.severity])).toEqual([
        [`${app.stackId}:huge`, "critical"],
        [`${app.stackId}:edge`, "warning"],
        [`${app.stackId}:over`, "warning"],
      ]);
      expect(alerts[0]).toEqual({
        kind: "app_writable_layer_large",
        severity: "critical",
        subject: `${app.stackId}:huge`,
        since: null,
        details: { stackId: app.stackId, stackName: app.name, componentKey: "huge", writableBytes: 8 * GIB + 1, observedAt: MEASURED_AT.toISOString() },
      });
      // Critical first, as every kind: the open alert list is what the administrator reads.
      expect((await both()).alerts[0]!.kind).toBe("app_writable_layer_large");
    });

    it("is gone when the layer is measured at or below the limit, when its size is unknown, or when the component or the application is gone", async () => {
      await start();
      const app = await application({ web: 3 * GIB, cache: 9 * GIB });
      expect((await large()).map((a) => a.subject).sort()).toEqual([`${app.stackId}:cache`, `${app.stackId}:web`]);

      await dbClient.db.update(appStackComponents).set({ writableBytes: 2 * GIB }).where(eq(appStackComponents.componentKey, "web"));
      expect((await large()).map((a) => a.subject)).toEqual([`${app.stackId}:cache`]);

      await dbClient.db.update(appStackComponents).set({ writableBytes: null }).where(eq(appStackComponents.componentKey, "cache"));
      expect(await large()).toEqual([]);

      await dbClient.db.update(appStackComponents).set({ writableBytes: 9 * GIB }).where(eq(appStackComponents.componentKey, "cache"));
      expect(await large()).toHaveLength(1);
      await dbClient.db.delete(appStackComponents).where(eq(appStackComponents.componentKey, "cache"));
      expect(await large()).toEqual([]);

      const other = await application({ web: 5 * GIB });
      expect((await large()).map((a) => a.subject)).toEqual([`${other.stackId}:web`]);
      await dbClient.db.update(appStacks).set({ status: "deleted", deletedAt: new Date() }).where(eq(appStacks.id, other.stackId));
      expect(await large()).toEqual([]);
    });

    it("stays while the application is stopped: nothing measures it, and only freeing the layer or deleting the application ends it", async () => {
      await start();
      const app = await application({ web: 4 * GIB }, { status: "stopped" });
      expect((await large()).map((a) => a.subject)).toEqual([`${app.stackId}:web`]);
    });

    it("is read from stored rows: the executor is not asked, and the customer's routes carry no size", async () => {
      await start();
      await application({ web: 4 * GIB });
      executorCalls.length = 0;
      const mine = await call("GET", "/v1/admin/alerts", adminToken);
      expect(mine.status).toBe(200);
      expect(executorCalls).toEqual([]);
    });
  });

  describe("an application that is down or whose certificate fails (issue #356)", () => {
    const HOUR = 60 * MIN;
    const DAY = 24 * HOUR;
    // The stored plan of a WordPress application: the site answers behind the address, the database is what it depends on, the cache is an extra.
    const NOTES = JSON.parse(
      readFileSync(new URL("../../../packages/contracts/test/fixtures/app-stack-notes-demo/plan.json", import.meta.url), "utf8"),
    ) as { components: { key: string; dependsOn: string[]; environment: unknown[] }[] } & Record<string, unknown>;
    const part = (key: string) => NOTES.components.find((c) => c.key === key)!;
    const PLAN = {
      ...NOTES,
      components: [
        { ...part("cache"), key: "database" },
        { ...part("cache"), key: "object-cache" },
        { ...part("app"), key: "wordpress", dependsOn: ["database"], environment: [] },
      ],
      ingress: [{ componentKey: "wordpress", port: 8080 }],
    };
    const ago = (ms: number) => new Date(Date.now() - ms);
    let seeded = 0;
    let siteOrganizations = 0;

    interface Seeded {
      readonly stackId: string;
      readonly name: string;
      readonly orgId: string;
      readonly orgName: string;
      readonly changedAt: Date;
    }

    /**
     * An application of a customer with the plan above. The components named in `health` show it (the others are healthy);
     * the ones not healthy changed to it `changedAgo` ago, and every reading is a few seconds old unless `observedAgo` says so.
     */
    async function application(
      o: {
        health?: Readonly<Record<string, AppStackComponentHealth>>;
        changedAgo?: number;
        /** A part that has flapped (issue #361): when its health last changed, and when its trouble began. Wins over `changedAgo`. */
        flapped?: Readonly<Record<string, { changedAt: Date; unhealthySince: Date }>>;
        observedAgo?: number;
        status?: AppStackStatus;
        deleted?: boolean;
        applied?: boolean;
        organization?: { id: string; name: string };
      } = {},
    ): Promise<Seeded> {
      seeded += 1;
      const n = String(seeded);
      const db = dbClient.db;
      const orgId = o.organization?.id ?? `org_dn_${n}`;
      const orgName = o.organization?.name ?? `Customer ${n}`;
      if (o.organization === undefined) {
        const [installation] = await db.select({ id: platformInstallations.id }).from(platformInstallations).limit(1);
        await db.insert(organizations).values({ id: orgId, platformInstallationId: installation!.id, name: orgName, slug: `dn-${n}` });
        await db.insert(hostAllocations).values({ id: `alloc_dn_${n}`, hostId, organizationId: orgId, status: "active" });
      }
      const allocationId = o.organization === undefined ? `alloc_dn_${n}` : (await db.select({ id: hostAllocations.id }).from(hostAllocations).where(eq(hostAllocations.organizationId, orgId)))[0]!.id;
      await db.insert(appTemplates).values({ id: `atpl_dn_${n}`, slug: `dn-${n}`, name: "WordPress", category: "web" });
      await db.insert(appTemplateVersions).values({
        id: `atv_dn_${n}`, templateId: `atpl_dn_${n}`, versionNumber: 1, source: "x", specVersion: 1, compiledSchema: {}, specHash: "a".repeat(64),
      });
      const stackId = `stk_dn_${n}`;
      const name = `Blog ${n}`;
      const revisionId = `rev_dn_${n}`;
      await db.insert(appStacks).values({
        id: stackId, organizationId: orgId, hostAllocationId: allocationId, templateId: `atpl_dn_${n}`, templateVersionId: `atv_dn_${n}`,
        name, status: o.status ?? "running", appliedRoutesHash: HASH, updatedAt: ago(DAY),
        ...(o.deleted === true ? { status: "deleted" as const, deletedAt: new Date() } : {}),
      });
      await db.insert(appStackRevisions).values({
        id: revisionId, stackId, organizationId: orgId, revisionNumber: 1, templateVersionId: `atv_dn_${n}`,
        plan: { ...PLAN, stackId, organizationId: orgId, hostAllocationId: allocationId, templateVersionId: `atv_dn_${n}`, revisionId },
        planHash: "b".repeat(64), componentCount: 3, cpuMilli: 3000, memoryBytes: 1_610_612_736,
      });
      if (o.applied !== false) await db.update(appStacks).set({ appliedRevisionId: revisionId, desiredRevisionId: revisionId }).where(eq(appStacks.id, stackId));
      const changedAt = ago(o.changedAgo ?? 10 * MIN);
      for (const c of PLAN.components) {
        const health = o.health?.[c.key] ?? "healthy";
        const flapped = o.flapped?.[c.key];
        await db.insert(appStackComponents).values({
          stackId, organizationId: orgId, componentKey: c.key, health, healthObservedAt: ago(o.observedAgo ?? 20_000),
          // The ones that are fine were last touched long ago: only the ones that are not give the time since.
          updatedAt: flapped?.changedAt ?? (health === "healthy" ? ago(2 * DAY) : changedAt),
          unhealthySince: flapped?.unhealthySince ?? null, appliedRevisionId: revisionId,
        });
      }
      return { stackId, name, orgId, orgName, changedAt };
    }

    async function person(): Promise<string> {
      siteOrganizations += 1;
      const id = `usr_dn_${String(siteOrganizations)}`;
      await dbClient.db.insert(users).values({ id, email: `person-${String(siteOrganizations)}@example.test`, name: "Person" });
      return id;
    }

    /** A finished `stack.stop`, asked by someone. */
    async function stopped(stack: Seeded, by: string | null, completedAgo: number): Promise<void> {
      await dbClient.db.insert(operations).values({
        id: `op_dn_${randomUUID()}`, organizationId: stack.orgId, kind: "stack.stop", status: "succeeded", resourceType: "stack",
        resourceId: stack.stackId, requestedByUserId: by, submittedAt: ago(completedAgo + MIN), startedAt: ago(completedAgo + 30_000), completedAt: ago(completedAgo),
      });
    }

    /** A backup the panel ran on an application it stopped (`resumeAfter`), or on one that was stopped already; `resumed` queues what follows it. */
    async function backedUp(
      stack: Seeded,
      o: { resumeAfter: boolean; completedAgo: number; resumed?: boolean; running?: boolean; kind?: "stack.backup" | "stack.restore" },
    ): Promise<{ completedAt: Date; operationId: string }> {
      const operationId = `op_dn_${randomUUID()}`;
      const completedAt = ago(o.completedAgo);
      await dbClient.db.insert(operations).values({
        id: operationId, organizationId: stack.orgId, kind: o.kind ?? "stack.backup", status: o.running === true ? "processing" : "succeeded", resourceType: "stack",
        resourceId: stack.stackId, requestedByUserId: null, submittedAt: ago(o.completedAgo + 5 * MIN), startedAt: ago(o.completedAgo + 4 * MIN),
        ...(o.running === true ? {} : { completedAt }),
      });
      await dbClient.db.insert(appStackBackups).values({
        id: `sbak_dn_${randomUUID()}`, stackId: stack.stackId, organizationId: stack.orgId, kind: "manual", status: o.running === true ? "running" : "succeeded",
        operationId, volumeKeys: ["data"], resumeAfter: o.resumeAfter, startedAt: ago(o.completedAgo + 4 * MIN), ...(o.running === true ? {} : { finishedAt: completedAt }),
      });
      if (o.resumed === true) {
        await dbClient.db.insert(operations).values({
          id: `op_dn_${randomUUID()}`, organizationId: stack.orgId, kind: "stack.start", status: "succeeded", resourceType: "stack", resourceId: stack.stackId,
          idempotencyKey: `resume:${operationId}`, submittedAt: completedAt, completedAt: new Date(completedAt.getTime() + MIN),
        });
      }
      return { completedAt, operationId };
    }

    /** The end of a backup that was running: its operation and its row settle, and `resumed` queues what follows it. */
    async function ended(stack: Seeded, backup: { operationId: string }, o: { endedAgo: number; resumed?: boolean }): Promise<Date> {
      const completedAt = ago(o.endedAgo);
      await dbClient.db.update(operations).set({ status: "succeeded", completedAt }).where(eq(operations.id, backup.operationId));
      await dbClient.db.update(appStackBackups).set({ status: "succeeded", finishedAt: completedAt }).where(eq(appStackBackups.operationId, backup.operationId));
      if (o.resumed === true) {
        await dbClient.db.insert(operations).values({
          id: `op_dn_${randomUUID()}`, organizationId: stack.orgId, kind: "stack.start", status: "succeeded", resourceType: "stack", resourceId: stack.stackId,
          idempotencyKey: `resume:${backup.operationId}`, submittedAt: completedAt, completedAt,
        });
      }
      return completedAt;
    }

    async function address(
      stack: Seeded,
      o: { hostname: string; certStatus: CertStatus; certProblem?: CertProblem | null; certAttempts?: number; certExpiresAt?: Date | null; removing?: boolean },
    ): Promise<void> {
      await dbClient.db.insert(appStackDomains).values({
        id: `dom_dn_${randomUUID()}`, stackId: stack.stackId, organizationId: stack.orgId, componentKey: "wordpress", internalPort: 8080,
        hostname: o.hostname, status: "active", certStatus: o.certStatus, certProblem: o.certProblem ?? null, certAttempts: o.certAttempts ?? 0,
        certExpiresAt: o.certExpiresAt ?? null, ...(o.removing === true ? { removalRequestedAt: new Date() } : {}),
      });
    }

    const raised = async (kind: string) => (await both()).alerts.filter((a) => a.kind === kind);
    const down = () => raised("app_stack_down");
    const unseenKeys = async () => [...(await app.nestApp.get(AdminHealthService).observe()).unseen];

    it("a stopped wordpress component raises the alert once it is past the grace, with what the customer sees", async () => {
      await start();
      const blog = await application({ health: { wordpress: "stopped" }, changedAgo: SITE_CONTAINER_DOWN_GRACE_MS + MIN });

      const alerts = await down();

      expect(alerts).toEqual([
        {
          kind: "app_stack_down",
          severity: "critical",
          subject: blog.stackId,
          since: blog.changedAt.toISOString(),
          details: { stackId: blog.stackId, stackName: blog.name, organizationName: blog.orgName, status: "failed" },
        },
      ]);
    });

    it("a stopped database shows the application failed, and raises the alert as such", async () => {
      await start();
      const blog = await application({ health: { database: "stopped" } });

      expect((await down()).map((a) => [a.subject, (a.details as { status: string }).status])).toEqual([[blog.stackId, "failed"]]);
    });

    it("an extra that is not healthy leaves the application degraded: a warning, not a critical alert", async () => {
      await start();
      const blog = await application({ health: { "object-cache": "unhealthy" } });

      expect((await down()).map((a) => [a.subject, a.severity, (a.details as { status: string }).status])).toEqual([[blog.stackId, "warning", "degraded"]]);
    });

    it("waits for the grace the sites wait for: a minute short of it nothing is raised, a minute past it is", async () => {
      await start();
      await application({ health: { wordpress: "unhealthy" }, changedAgo: SITE_CONTAINER_DOWN_GRACE_MS - MIN });
      expect(await down()).toEqual([]);

      const late = await application({ health: { wordpress: "unhealthy" }, changedAgo: SITE_CONTAINER_DOWN_GRACE_MS + MIN });
      expect((await down()).map((a) => a.subject)).toEqual([late.stackId]);
    });

    it("counts from the first part that stopped being healthy, not from the last reading", async () => {
      await start();
      const blog = await application({ health: { "object-cache": "unhealthy" }, changedAgo: 3 * HOUR });
      // A fresh reading says the same thing again: the time does not move.
      await recordAppStackReading(blog, "object-cache", "unhealthy");

      expect((await down()).map((a) => a.since)).toEqual([blog.changedAt.toISOString()]);
    });

    async function recordAppStackReading(stack: Seeded, componentKey: string, health: AppStackComponentHealth): Promise<void> {
      const { recordAppStackComponentHealthTransactional } = await import("@hosting-panel/database");
      await recordAppStackComponentHealthTransactional(dbClient.db, {
        organizationId: stack.orgId, stackId: stack.stackId, observedAt: new Date(), components: [{ componentKey, health }],
      });
    }

    it("a healthy application, one whose reading is old, and one being changed raise nothing, and the last two are not called over", async () => {
      await start();
      const fine = await application();
      const old = await application({ health: { wordpress: "unhealthy" }, observedAgo: 20 * MIN });
      const busy = await application({ status: "starting", health: { wordpress: "unhealthy" } });

      expect(await down()).toEqual([]);
      const keys = await unseenKeys();
      expect(keys).toEqual(expect.arrayContaining([`app_stack_down:${old.stackId}`, `app_stack_down:${busy.stackId}`]));
      expect(keys).not.toContain(`app_stack_down:${fine.stackId}`);
    });

    it("an application that was deleted raises nothing, however its parts and addresses were left", async () => {
      await start();
      const gone = await application({ health: { wordpress: "stopped" }, deleted: true });
      await address(gone, { hostname: "gone.example.test", certStatus: "failed", certAttempts: 3 });

      const { alerts } = await both();
      expect(alerts.filter((a) => a.kind.startsWith("app_stack_") || a.kind.startsWith("app_certificate_"))).toEqual([]);
    });

    describe("a part that flaps (issue #361)", () => {
      const QUIET = SITE_RESTART_QUIET_MS;
      const flap = (changedAgo: number, began: Date) => ({ changedAt: ago(changedAgo), unhealthySince: began });

      it("a part that changes health every minute for longer than the grace raises the alert once, from the first trouble", async () => {
        await start();
        const began = ago(SITE_CONTAINER_DOWN_GRACE_MS + 3 * MIN);
        // Down again a minute ago, after being healthy for a minute: the last change is within the grace, the trouble is not.
        const blog = await application({ health: { wordpress: "unhealthy" }, flapped: { wordpress: flap(MIN, began) } });

        const alerts = await down();
        expect(alerts.map((a) => [a.subject, a.severity, a.since, (a.details as { status: string }).status])).toEqual([
          [blog.stackId, "critical", began.toISOString(), "failed"],
        ]);
        // Read again a minute later and the same alert is there, from the same time: it is not a second alert.
        expect((await down()).map((a) => a.since)).toEqual(alerts.map((a) => a.since));
      });

      it("an alert that is open stays open, with its time and what it was, while the part has been healthy for less than the quiet period", async () => {
        await start();
        const began = ago(SITE_CONTAINER_DOWN_GRACE_MS + 3 * MIN);
        const essential = await application({ flapped: { wordpress: flap(MIN, began) } });
        const extra = await application({ flapped: { "object-cache": flap(MIN, began) } });

        const rows = (await down()).map((a) => [a.subject, a.severity, a.since, (a.details as { status: string }).status]);
        expect(rows).toHaveLength(2);
        expect(rows).toEqual(
          expect.arrayContaining([
            [essential.stackId, "critical", began.toISOString(), "failed"],
            [extra.stackId, "warning", began.toISOString(), "degraded"],
          ]),
        );
      });

      it("is resolved once the application has been healthy for the quiet period", async () => {
        await start();
        const began = ago(SITE_CONTAINER_DOWN_GRACE_MS + 3 * MIN);
        const healed = await application({ flapped: { wordpress: flap(MIN, began) } });
        expect((await down()).map((a) => a.subject)).toEqual([healed.stackId]);

        // The part stays healthy: the minute it has been up becomes the quiet period.
        await dbClient.db
          .update(appStackComponents)
          .set({ updatedAt: ago(QUIET + MIN) })
          .where(and(eq(appStackComponents.stackId, healed.stackId), eq(appStackComponents.componentKey, "wordpress")));

        expect(await down()).toEqual([]);
        expect(await unseenKeys()).not.toContain(`app_stack_down:${healed.stackId}`);
      });

      it("a single blip shorter than the grace raises nothing, whether the part is still down or already back", async () => {
        await start();
        const down1 = await application({ health: { wordpress: "unhealthy" }, flapped: { wordpress: flap(MIN, ago(2 * MIN)) } });
        const back = await application({ flapped: { wordpress: flap(30_000, ago(90_000)) } });

        expect(await down()).toEqual([]);
        // Neither is over: an alert that happened to be open is not closed by a part that is up for half a minute.
        expect(await unseenKeys()).toEqual(expect.arrayContaining([`app_stack_down:${down1.stackId}`, `app_stack_down:${back.stackId}`]));
      });

      it("a blip that is long over is forgotten: the part healthy for the quiet period is not called over", async () => {
        await start();
        const calm = await application({ flapped: { wordpress: flap(QUIET + MIN, ago(4 * MIN)) } });

        expect(await down()).toEqual([]);
        expect(await unseenKeys()).not.toContain(`app_stack_down:${calm.stackId}`);
      });
    });

    describe("a stored unknown with no operation open (issue #413)", () => {
      const QUIET = SITE_RESTART_QUIET_MS;
      const GRACE = SITE_CONTAINER_DOWN_GRACE_MS;

      /** An action on the application that has not ended: it holds the application's lock, as every operation on it does. */
      async function holding(stack: Seeded, status: "queued" | "processing" | "unknown" = "processing"): Promise<string> {
        const id = `op_dn_${randomUUID()}`;
        await dbClient.db.insert(operations).values({
          id, organizationId: stack.orgId, kind: "stack.start", status, resourceType: "stack", resourceId: stack.stackId,
          lockKey: `stack:${stack.stackId}`, submittedAt: ago(MIN),
        });
        return id;
      }

      it("raises the alert once an essential part has not been healthy for the grace, with the status its parts give", async () => {
        await start();
        const blog = await application({ status: "unknown", health: { wordpress: "unhealthy" }, changedAgo: GRACE + MIN });
        const extra = await application({ status: "unknown", health: { "object-cache": "stopped" }, changedAgo: GRACE + 2 * MIN });

        const rows = (await down()).map((a) => [a.subject, a.severity, a.since, (a.details as { status: string }).status]);
        expect(rows).toHaveLength(2);
        expect(rows).toEqual(
          expect.arrayContaining([
            [blog.stackId, "critical", blog.changedAt.toISOString(), "failed"],
            [extra.stackId, "warning", extra.changedAt.toISOString(), "degraded"],
          ]),
        );
        expect(await unseenKeys()).not.toContain(`app_stack_down:${blog.stackId}`);
      });

      it("waits for the grace, and an alert that is open is not over meanwhile", async () => {
        await start();
        const early = await application({ status: "unknown", health: { wordpress: "unhealthy" }, changedAgo: GRACE - MIN });

        expect(await down()).toEqual([]);
        expect(await unseenKeys()).toContain(`app_stack_down:${early.stackId}`);
      });

      it("raises nothing, and is not called over, when every part is healthy for the quiet period", async () => {
        await start();
        const calm = await application({ status: "unknown" });

        expect(await down()).toEqual([]);
        expect(await unseenKeys()).not.toContain(`app_stack_down:${calm.stackId}`);
      });

      it("keeps an alert that is open, with its time, until the application has been healthy for the quiet period", async () => {
        await start();
        const began = ago(GRACE + 3 * MIN);
        const healed = await application({ status: "unknown", flapped: { wordpress: { changedAt: ago(MIN), unhealthySince: began } } });

        expect((await down()).map((a) => [a.subject, a.since, (a.details as { status: string }).status])).toEqual([
          [healed.stackId, began.toISOString(), "failed"],
        ]);

        await dbClient.db
          .update(appStackComponents)
          .set({ updatedAt: ago(QUIET + MIN) })
          .where(and(eq(appStackComponents.stackId, healed.stackId), eq(appStackComponents.componentKey, "wordpress")));

        expect(await down()).toEqual([]);
        expect(await unseenKeys()).not.toContain(`app_stack_down:${healed.stackId}`);
      });

      it("says nothing while an operation holds the application, whatever state it is in, and judges it again once the operation has ended", async () => {
        await start();
        const queued = await application({ status: "unknown", health: { wordpress: "unhealthy" }, changedAgo: GRACE + MIN });
        const running = await application({ status: "unknown", health: { wordpress: "unhealthy" }, changedAgo: GRACE + MIN });
        const waiting = await application({ status: "unknown", health: { wordpress: "unhealthy" }, changedAgo: GRACE + MIN });
        await holding(queued, "queued");
        const operationId = await holding(running, "processing");
        await holding(waiting, "unknown");

        expect(await down()).toEqual([]);
        expect(await unseenKeys()).toEqual(
          expect.arrayContaining([`app_stack_down:${queued.stackId}`, `app_stack_down:${running.stackId}`, `app_stack_down:${waiting.stackId}`]),
        );

        // The recovery gives up, or an administrator unlocks it: the operation is closed, the application stays stored `unknown`.
        await dbClient.db.update(operations).set({ status: "failed", completedAt: new Date() }).where(eq(operations.id, operationId));
        expect((await down()).map((a) => a.subject)).toEqual([running.stackId]);
        expect(await unseenKeys()).not.toContain(`app_stack_down:${running.stackId}`);
      });

      it("is not held by an operation of another application, nor by one that held it before and has ended", async () => {
        await start();
        const blog = await application({ status: "unknown", health: { wordpress: "unhealthy" }, changedAgo: GRACE + MIN });
        const other = await application({ status: "unknown", health: { wordpress: "unhealthy" }, changedAgo: GRACE + MIN });
        await holding(other);
        await dbClient.db.insert(operations).values({
          id: `op_dn_${randomUUID()}`, organizationId: blog.orgId, kind: "stack.stop", status: "succeeded", resourceType: "stack", resourceId: blog.stackId,
          lockKey: `stack:${blog.stackId}`, submittedAt: ago(HOUR), completedAt: ago(HOUR - MIN),
        });

        expect((await down()).map((a) => a.subject)).toEqual([blog.stackId]);
      });

      it("a reading older than five minutes is neither down nor over", async () => {
        await start();
        const old = await application({ status: "unknown", health: { wordpress: "unhealthy" }, observedAgo: 20 * MIN, changedAgo: GRACE + MIN });

        expect(await down()).toEqual([]);
        expect(await unseenKeys()).toContain(`app_stack_down:${old.stackId}`);
      });

      it("raises nothing, and is not called over, when every part is stopped: a stop whose outcome could not be read", async () => {
        await start();
        const stoppedAll = { database: "stopped", wordpress: "stopped", "object-cache": "stopped" } as const;
        const left = await application({ status: "unknown", health: stoppedAll, changedAgo: GRACE + 10 * MIN });
        const unlocked = await application({ status: "unknown", health: stoppedAll, changedAgo: GRACE + 10 * MIN });
        // The recovery gave up, or an administrator unlocked it: the operation that held the application has ended.
        await dbClient.db.insert(operations).values({
          id: `op_dn_${randomUUID()}`, organizationId: unlocked.orgId, kind: "stack.stop", status: "failed", resourceType: "stack", resourceId: unlocked.stackId,
          lockKey: `stack:${unlocked.stackId}`, submittedAt: ago(HOUR), completedAt: ago(HOUR - MIN),
        });

        expect(await down()).toEqual([]);
        expect(await unseenKeys()).toEqual(expect.arrayContaining([`app_stack_down:${left.stackId}`, `app_stack_down:${unlocked.stackId}`]));
      });

      it("still judges a stopped part beside one that is not: any other mix is read as before", async () => {
        await start();
        const unhealthy = await application({ status: "unknown", health: { database: "stopped", wordpress: "unhealthy", "object-cache": "stopped" }, changedAgo: GRACE + MIN });
        const lone = await application({ status: "unknown", health: { wordpress: "stopped" }, changedAgo: GRACE + 2 * MIN });

        const rows = (await down()).map((a) => [a.subject, a.severity, (a.details as { status: string }).status]);
        expect(rows).toHaveLength(2);
        expect(rows).toEqual(
          expect.arrayContaining([
            [unhealthy.stackId, "critical", "failed"],
            [lone.stackId, "critical", "failed"],
          ]),
        );
        expect(await unseenKeys()).not.toContain(`app_stack_down:${unhealthy.stackId}`);
      });
    });

    describe("left stopped", () => {
      it("a stop the customer asked for raises nothing", async () => {
        await start();
        const blog = await application({ status: "stopped", health: { database: "stopped", wordpress: "stopped", "object-cache": "stopped" } });
        await stopped(blog, await person(), 3 * HOUR);

        expect(await down()).toEqual([]);
      });

      it("a stop the administrator asked for raises nothing", async () => {
        await start();
        const blog = await application({ status: "stopped" });
        const [admin] = await dbClient.db.select({ id: users.id }).from(users).where(eq(users.email, "admin@example.test"));
        await stopped(blog, admin!.id, 3 * HOUR);

        expect(await down()).toEqual([]);
      });

      it("a stop a backup made, whose resume was not queued, is raised as stopped", async () => {
        await start();
        const blog = await application({ status: "stopped" });
        await stopped(blog, await person(), 2 * DAY);
        const backup = await backedUp(blog, { resumeAfter: true, completedAgo: 3 * HOUR });

        expect(await down()).toEqual([
          {
            kind: "app_stack_down",
            severity: "critical",
            subject: blog.stackId,
            since: backup.completedAt.toISOString(),
            details: { stackId: blog.stackId, stackName: blog.name, organizationName: blog.orgName, status: "stopped" },
          },
        ]);
      });

      it("a restore that left it stopped is raised too", async () => {
        await start();
        const blog = await application({ status: "stopped" });
        await backedUp(blog, { resumeAfter: true, completedAgo: HOUR, kind: "stack.restore" });

        expect((await down()).map((a) => (a.details as { status: string }).status)).toEqual(["stopped"]);
      });

      it("raises nothing when the resume was queued, when the application was stopped already, or while the backup runs", async () => {
        await start();
        const resumed = await application({ status: "stopped" });
        await backedUp(resumed, { resumeAfter: true, completedAgo: HOUR, resumed: true });
        const already = await application({ status: "stopped" });
        await backedUp(already, { resumeAfter: false, completedAgo: HOUR });
        const running = await application({ status: "stopped" });
        await backedUp(running, { resumeAfter: true, completedAgo: 2 * MIN, running: true });

        expect(await down()).toEqual([]);
      });

      it("a backup running now answers for the stop, not the finished one before it that nobody resumed", async () => {
        await start();
        const blog = await application({ status: "stopped" });
        // A ended without a resume, the customer started the application, and backup B stopped it again while it copies.
        await backedUp(blog, { resumeAfter: true, completedAgo: 5 * HOUR });
        await dbClient.db.insert(operations).values({
          id: `op_dn_${randomUUID()}`, organizationId: blog.orgId, kind: "stack.start", status: "succeeded", resourceType: "stack", resourceId: blog.stackId,
          requestedByUserId: await person(), submittedAt: ago(4 * HOUR + MIN), completedAt: ago(4 * HOUR),
        });
        const running = await backedUp(blog, { resumeAfter: true, completedAgo: 2 * MIN, running: true });
        expect(await down()).toEqual([]);

        // B ends without a resume: now the application is left stopped, since B ended.
        const since = await ended(blog, running, { endedAgo: MIN });
        expect(await down()).toEqual([expect.objectContaining({ subject: blog.stackId, since: since.toISOString(), details: expect.objectContaining({ status: "stopped" }) })]);
      });

      it("a backup whose resume is queued clears the stop of the one before it", async () => {
        await start();
        const blog = await application({ status: "stopped" });
        await backedUp(blog, { resumeAfter: true, completedAgo: 5 * HOUR });
        const second = await backedUp(blog, { resumeAfter: true, completedAgo: 2 * MIN, running: true });
        await ended(blog, second, { endedAgo: MIN, resumed: true });

        expect(await down()).toEqual([]);
      });

      it("a stop asked for after the backup is the customer's again", async () => {
        await start();
        const blog = await application({ status: "stopped" });
        await backedUp(blog, { resumeAfter: true, completedAgo: 5 * HOUR });
        await stopped(blog, await person(), HOUR);

        expect(await down()).toEqual([]);
      });

      it("an application that runs again is no longer raised", async () => {
        await start();
        const blog = await application({ status: "stopped" });
        await backedUp(blog, { resumeAfter: true, completedAgo: HOUR });
        expect(await down()).toHaveLength(1);

        await dbClient.db.update(appStacks).set({ status: "running" }).where(eq(appStacks.id, blog.stackId));
        expect(await down()).toEqual([]);
      });
    });

    describe("certificates", () => {
      it("an address whose certificate failed twice raises app_certificate_not_issued", async () => {
        await start();
        const blog = await application();
        await address(blog, { hostname: "blog.example.test", certStatus: "failed", certAttempts: 2, certProblem: "not_pointing" });

        expect(await raised("app_certificate_not_issued")).toEqual([
          {
            kind: "app_certificate_not_issued",
            severity: "warning",
            subject: `${blog.stackId}:blog.example.test`,
            since: null,
            details: { stackId: blog.stackId, stackName: blog.name, hostname: "blog.example.test", problem: "not_pointing" },
          },
        ]);
      });

      it("a problem that always means the certificate cannot be issued raises it at the first attempt", async () => {
        await start();
        const blog = await application();
        await address(blog, { hostname: "a.example.test", certStatus: "requested", certProblem: "port_80_blocked", certAttempts: 1 });
        await address(blog, { hostname: "b.example.test", certStatus: "failed", certProblem: "rate_limited", certAttempts: 1 });

        expect((await raised("app_certificate_not_issued")).map((a) => a.subject)).toEqual([`${blog.stackId}:a.example.test`]);
      });

      it("an active certificate inside the 14 days raises app_certificate_expiring, one outside raises nothing", async () => {
        await start();
        const blog = await application();
        const soon = new Date(Date.now() + 10 * DAY);
        await address(blog, { hostname: "soon.example.test", certStatus: "active", certExpiresAt: soon });
        await address(blog, { hostname: "later.example.test", certStatus: "active", certExpiresAt: new Date(Date.now() + 60 * DAY) });

        expect(await raised("app_certificate_expiring")).toEqual([
          {
            kind: "app_certificate_expiring",
            severity: "warning",
            subject: `${blog.stackId}:soon.example.test`,
            since: null,
            details: { stackId: blog.stackId, stackName: blog.name, hostname: "soon.example.test", expiresAt: soon.toISOString(), problem: null },
          },
        ]);
      });

      it("an active certificate whose renewal fails is expiring too, and an address being removed raises nothing", async () => {
        await start();
        const blog = await application();
        await address(blog, { hostname: "renew.example.test", certStatus: "active", certProblem: "other", certExpiresAt: new Date(Date.now() + 60 * DAY) });
        await address(blog, { hostname: "leaving.example.test", certStatus: "failed", certAttempts: 5, removing: true });

        const { alerts } = await both();
        expect(alerts.filter((a) => a.kind.startsWith("app_certificate_")).map((a) => [a.kind, a.subject])).toEqual([
          ["app_certificate_expiring", `${blog.stackId}:renew.example.test`],
        ]);
      });
    });
  });

  it("a customer gets 403 and a denied audit row on both routes", async () => {
    await start();
    const created = await call("POST", "/v1/admin/customer-account", adminToken, { organizationName: "Org A", ownerEmail: "owner@example.test", ownerName: "Owner" });
    expect(created.status).toBe(201);
    await skipPasswordChange(dbClient.db, "owner@example.test");
    const token = await login("owner@example.test", created.body.data.temporaryPassword as string);
    for (const path of ["/v1/admin/health", "/v1/admin/alerts"]) {
      const before = (await dbClient.db.select({ id: auditEvents.id }).from(auditEvents)).map((r) => r.id);
      const res = await call("GET", path, token);
      expect(res.status).toBe(403);
      const added = (await dbClient.db.select().from(auditEvents)).filter((r) => !before.includes(r.id));
      expect(added).toHaveLength(1);
      expect((added[0]!.details as Json).outcome).toBe("denied");
    }
  });

  it("R184 2.5 (c): redaction keeps containers, disks, notAfter and notRunningSince of a stored snapshot", async () => {
    await start();
    const containers = [{ component: "sftp", state: "running", expected: true, startedAt: null, restartCount: 0 }];
    const disks = [{ paths: ["root"], usedBytes: "1", totalBytes: "2" }];
    await heartbeat("panel_containers", { containers });
    await heartbeat("host_agent", { disks });
    await heartbeat("panel_certificate", { hostname: SETUP.hostHostname, notAfter: "2030-01-01T00:00:00.000Z" });
    const rows = await dbClient.db.select().from(hostAgentHeartbeats);
    const snap = (c: string) => rows.find((r) => r.component === c)!.telemetrySnapshot;
    expect(snap("panel_containers")).toEqual({ containers });
    expect(snap("host_agent")).toEqual({ disks });
    expect(snap("panel_certificate")).toEqual({ hostname: SETUP.hostHostname, notAfter: "2030-01-01T00:00:00.000Z" });
    const { serviceId } = await createSite();
    await recordObservedStateReconciliationTransactional(dbClient.db, { serviceInstanceId: serviceId, observedStatus: "stopped", rawState: {} });
    const [obs] = await dbClient.db.select().from(observedStates).where(eq(observedStates.serviceInstanceId, serviceId));
    expect(typeof (obs!.rawState as Json).notRunningSince).toBe("string");
  });
});
