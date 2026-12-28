import { randomUUID } from "node:crypto";
import {
  auditEvents,
  createDatabaseClient,
  eq,
  hosts,
  memberships,
  membershipRoles,
  sql,
  users,
  type DatabaseClient,
} from "@hosting-panel/database";
import { InMemoryDockerSimulatorAdapter } from "@hosting-panel/docker-executor";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createControlPlaneApp, type ControlPlaneAppHandle } from "../src/index.js";
import { hashPassword } from "../src/auth/password.js";
import { totpCodeAt } from "../src/auth/totp.js";
import { createServerAdmin, setupInstallation } from "../src/cli/accounts.js";
import { skipPasswordChange } from "./fixtures/password-change.js";

const KEY = Buffer.alloc(32, 7);
// The sweeps visit every administrator route and slow down with each new one: 5 s (the default under apps/api) cuts them.
const SWEEP_TIMEOUT_MS = 60_000;
// A refused call writes a denied audit row, and an actor is capped at 120 of them a minute: no user takes more routes
// than this in a sweep, so the number of routes never decides whether the last rows of a sweep are written.
const ROUTES_PER_USER = 100;
const PW = "sentinel-admin-pass-0001";
const SETUP = { installationName: "Test", hostHostname: "panel.example.test", hostIpv4: "10.0.0.1" };
const GUARDED = /^\/v1\/(admin(\/|$)|hosts(\/|$)|allocations(\/|$))/;
const NODE_ADMIN_GUARDED =
  /^\/v1\/(clusters(\/|$)|fault-domains(\/|$)|nodes\/enrollments(\/|$)|nodes\/bootstrap-info(\/|$)|nodes\/provisioning(\/|$)|node-pools(\/|$)|edge(\/|$)|certificates\/acme(\/|$)|ha(\/|$))/;
const isGuardedPath = (path: string): boolean => GUARDED.test(path) || NODE_ADMIN_GUARDED.test(path);
// Open on purpose, each one checked in the report: health probes, the panel's name and accent (the sign-in pages show them
// before anyone signs in), login, the two reset routes, worker enrollment completion, ACME HTTP-01 challenge, dev OIDC (404 when disabled).
const OPEN_ROUTES = [
  "GET /health/live",
  "GET /health/ready",
  "GET /v1/branding",
  "GET /v1/branding/assets/:slot",
  "POST /v1/auth/login",
  "POST /v1/auth/password-reset/request",
  "POST /v1/auth/password-reset/confirm",
  "POST /v1/auth/email-change/confirm",
  "POST /v1/nodes/enroll",
  "GET /v1/nodes/bootstrap-script",
  "GET /.well-known/acme-challenge/:token",
  "GET /v1/dev/auth/personas",
  "POST /v1/dev/auth/token",
];
// Internal worker tunnel routes authenticate solely via Ed25519 node keys and never accept user JWT sessions.
const INTERNAL_IPC_ROUTES = [
  "GET /v1/internal/node-tunnel/:nodeId/stream",
  "POST /v1/internal/node-tunnel/:nodeId/reply/:requestId",
];
// The only routes a session that must change its password may still use (#8).
const PASSWORD_CHANGE_ROUTES = ["GET /v1/me", "POST /v1/me/password", "POST /v1/auth/revoke"];

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
type Route = { method: string; path: string };

/** Routes of the running app, parsed from Fastify's printRoutes tree (HEAD and OPTIONS dropped). */
function listRoutes(tree: string): Route[] {
  const stack: string[] = [];
  const out: Route[] = [];
  for (const line of tree.split("\n")) {
    const m = /^((?:│ {3}| {4})*)[├└]── (\S+)(?: \(([^)]*)\))?/.exec(line);
    if (!m) continue;
    const depth = m[1]!.length / 4;
    stack.length = depth;
    stack.push(m[2]!);
    for (const method of (m[3] ?? "").split(",").map((s) => s.trim()).filter(Boolean)) {
      if (method !== "HEAD" && method !== "OPTIONS") out.push({ method, path: stack.join("") });
    }
  }
  return out;
}

describe("every administrator route refuses a customer before it does anything", () => {
  let dbClient: DatabaseClient;
  let app: ControlPlaneAppHandle;
  let routes: Route[];
  let adminToken: string;
  let params: Record<string, string>;
  const customers: Record<"owner" | "member", { id: string; token: string }> = {} as never;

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
    const body = (await res.json()) as Json;
    expect(res.status, JSON.stringify(body)).toBe(200);
    return body.data.accessToken as string;
  }

  async function call(method: string, path: string, as: string | null, body: unknown = {}): Promise<{ status: number; body: Json }> {
    const res = await fetch(`${app.baseUrl!}${path}`, {
      method,
      headers: {
        ...(as ? { Authorization: `Bearer ${as}` } : {}),
        "Content-Type": "application/json",
        "Idempotency-Key": randomUUID(),
      },
      body: method === "GET" || method === "DELETE" ? undefined : JSON.stringify(body),
    });
    const raw = await res.text();
    const isJson = (res.headers.get("content-type") ?? "").includes("application/json");
    return { status: res.status, body: raw && isJson ? (JSON.parse(raw) as Json) : {} };
  }

  /** A user in the first customer's organisation (or in none: no role) that has written no audit row yet. */
  async function freshUser(who: string, roleId: string | null): Promise<{ id: string; token: string }> {
    const id = `usr_${randomUUID()}`;
    const email = `${who}-${randomUUID()}@example.test`;
    await dbClient.db.insert(users).values({ id, email, name: `${who} fresh`, passwordHash: await hashPassword(PW) });
    if (roleId !== null) {
      const membershipId = `mem_${randomUUID()}`;
      await dbClient.db.insert(memberships).values({ id: membershipId, organizationId: params.orgId!, userId: id });
      await dbClient.db.insert(membershipRoles).values({ id: `mrl_${randomUUID()}`, membershipId, roleId });
    }
    return { id, token: await login(email, PW) };
  }

  const fill = (path: string) =>
    path.replace(/:(\w+)/g, (_, name: string) => {
      expect(params[name], `no value for path parameter :${name}`).toBeDefined();
      return params[name]!;
    });
  const auditIds = async () => new Set((await dbClient.db.select({ id: auditEvents.id }).from(auditEvents)).map((r) => r.id));
  const auditSince = async (seen: Set<string>) => (await dbClient.db.select().from(auditEvents)).filter((r) => !seen.has(r.id));
  const guarded = () => routes.filter((r) => isGuardedPath(r.path));

  /** Content hash of every table but the audit log, so any write a refused call made shows up. */
  async function snapshot(): Promise<Record<string, string>> {
    const tables = (await dbClient.db.execute(
      sql.raw("SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE' ORDER BY 1"),
    )).rows as Array<{ table_name: string }>;
    const out: Record<string, string> = {};
    for (const { table_name: t } of tables) {
      if (t === "audit_events" || t === "auth_rate_limits") continue;
      const [row] = (await dbClient.db.execute(
        sql.raw(`SELECT count(*)::text || ':' || coalesce(md5(string_agg(x::text, '|' ORDER BY x::text)), '') AS h FROM "${t}" x`),
      )).rows as Array<{ h: string }>;
      out[t] = row!.h;
    }
    return out;
  }

  beforeAll(async () => {
    dbClient = createDatabaseClient({ mode: "pglite" });
    await dbClient.migrate();
    await setupInstallation(dbClient.db, SETUP);
    const admin = await createServerAdmin(dbClient.db, KEY, { email: "admin@example.test", name: "Admin", password: PW });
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
    routes = listRoutes(app.fastify.printRoutes({ commonPrefix: false }));
    adminToken = await login("admin@example.test", PW, admin.totpSecretBase32);

    const created = await call("POST", "/v1/admin/customer-account", adminToken, {
      organizationName: "Customer a",
      ownerEmail: "owner-a@example.test",
      ownerName: "Owner a",
    });
    expect(created.status).toBe(201);
    const orgId = created.body.data.organizationId as string;
    await skipPasswordChange(dbClient.db, "owner-a@example.test");
    customers.owner = { id: created.body.data.userId as string, token: await login("owner-a@example.test", created.body.data.temporaryPassword as string) };

    // An ordinary member: no invitation route exists in M5a, so the row is written directly.
    const memberId = `usr_${randomUUID()}`;
    const membershipId = `mem_${randomUUID()}`;
    await dbClient.db.insert(users).values({ id: memberId, email: "member-a@example.test", name: "Member a", passwordHash: await hashPassword(PW) });
    await dbClient.db.insert(memberships).values({ id: membershipId, organizationId: orgId, userId: memberId });
    await dbClient.db.insert(membershipRoles).values({ id: `mrl_${randomUUID()}`, membershipId, roleId: "role_customer_collaborator" });
    customers.member = { id: memberId, token: await login("member-a@example.test", PW) };

    const siteRes = await call("POST", "/v1/admin/sites", adminToken, {
      name: "Site a",
      domain: "wp-a.example.test",
      title: "Site a",
      adminUser: "siteadmin",
      adminEmail: "wp-a@example.test",
      adminPassword: "sentinel-Wp-Pass-123456",
      ownerOrganizationId: orgId,
    });
    expect(siteRes.status).toBe(202);
    await app.outboxWorker.processPendingOnce();
    const [host] = await dbClient.db.select().from(hosts).limit(1);
    params = {
      id: `imp_${randomUUID().replace(/-/g, "")}`,
      orgId,
      // DELETE /v1/admin/customer-account/:organizationId (#14): refused before it reads the id, so the real one is safe.
      organizationId: orgId,
      siteId: siteRes.body.data.siteId as string,
      userId: admin.userId,
      domainId: `dom_${randomUUID()}`,
      certificateId: `cti_${randomUUID().replace(/-/g, "")}`,
      versionId: `ctv_${randomUUID().replace(/-/g, "")}`,
      templateId: `stpl_${randomUUID().replace(/-/g, "")}`,
      loginId: `rlg_${randomUUID().replace(/-/g, "")}`,
      hostId: host!.id,
      opId: `op_${randomUUID()}`,
      backupId: `bkp_${randomUUID()}`,
      targetId: `bkt_${randomUUID().replace(/-/g, "")}`,
      scope: "default",
      secretId: `sec_${randomUUID()}`,
      serviceId: `svc_${randomUUID()}`,
      managedServiceId: `msvc_${randomUUID().replace(/-/g, "")}`,
      memberId: `mem_${randomUUID()}`,
      name: "db_a",
      database: "db_a",
      slot: "1",
      component: "ingress_proxy",
      sessionId: `term_${randomUUID().replace(/-/g, "")}`,
      operationId: `op_${randomUUID()}`,
      blockId: `fwb_${randomUUID().replace(/-/g, "")}`,
      service: "api",
      stackId: `stk_${randomUUID().replace(/-/g, "").slice(0, 24)}`,
      componentKey: "web",
      volumeKey: "data",
      taskKey: "save",
      linkId: `slnk_${randomUUID().replace(/-/g, "").slice(0, 24)}`,
      channel: "webhook",
      enrollmentId: `enr_${randomUUID().replace(/-/g, "")}`,
      jobId: `nprov_${randomUUID().replace(/-/g, "").slice(0, 24)}`,
      poolId: "pool_default",
      nodeId: host!.id,
      requestId: `rpc_${randomUUID().replace(/-/g, "")}`,
      recordId: `dfr_${randomUUID().replace(/-/g, "")}`,
      clusterId: "cluster_default",
      faultDomainId: "fd_default",
      token: `acme_tok_${randomUUID().replace(/-/g, "")}`,
    };
  });

  afterAll(async () => {
    await app.close();
    await dbClient.close();
  });

  it("the router holds at least 40 administrator, hosts and allocations routes", () => {
    expect(guarded().length).toBeGreaterThanOrEqual(40);
    expect(guarded()).toContainEqual({ method: "POST", path: "/v1/admin/administrators" });
    expect(guarded()).toContainEqual({ method: "POST", path: "/v1/admin/sites/:siteId/support-access" });
    expect(guarded()).toContainEqual({ method: "DELETE", path: "/v1/admin/support-access" });
    for (const path of ["/v1/admin/sites/:siteId/terminal", ...["write", "read", "close"].map((v) => `/v1/admin/terminal/:sessionId/${v}`)]) {
      expect(guarded()).toContainEqual({ method: "POST", path });
    }
    for (const [method, path] of [
      ["GET", "/v1/admin/impersonation"],
      ["POST", "/v1/admin/impersonation"],
      ["DELETE", "/v1/admin/impersonation/:id"],
      ["GET", "/v1/admin/change-requests"],
      ["GET", "/v1/admin/change-requests/count"],
      ["POST", "/v1/admin/change-requests/:id/decision"],
      ["GET", "/v1/admin/tls-certificates"],
      ["GET", "/v1/admin/tls-certificates/alerts"],
      ["DELETE", "/v1/admin/tls-certificates/:certificateId"],
      ["GET", "/v1/admin/sites/:siteId/tls-certificates"],
      ["POST", "/v1/admin/sites/:siteId/tls-certificates"],
      ["GET", "/v1/admin/sites/:siteId/tls-certificates/:certificateId"],
      ["DELETE", "/v1/admin/sites/:siteId/tls-certificates/:certificateId"],
      ["POST", "/v1/admin/sites/:siteId/tls-certificates/:certificateId/versions"],
      ["POST", "/v1/admin/sites/:siteId/tls-certificates/:certificateId/versions/:versionId/activate"],
      ["POST", "/v1/admin/sites/:siteId/domains/:domainId/tls"],
      ["POST", "/v1/admin/sites/:siteId/domains/:domainId/manual-dns"],
      ["GET", "/v1/admin/updates"],
      ["POST", "/v1/admin/updates/panel/check"],
      ["POST", "/v1/admin/updates/panel/apply"],
      ["POST", "/v1/admin/updates/components/:component/apply"],
      ["POST", "/v1/admin/sites/:siteId/image-update"],
      ["GET", "/v1/admin/site-templates"],
      ["POST", "/v1/admin/site-templates"],
      ["POST", "/v1/admin/site-templates/validate"],
      ["GET", "/v1/admin/site-templates/:templateId"],
      ["PATCH", "/v1/admin/site-templates/:templateId"],
      ["DELETE", "/v1/admin/site-templates/:templateId"],
      ["POST", "/v1/admin/site-templates/:templateId/versions"],
      ["GET", "/v1/admin/site-templates/:templateId/versions/:versionId"],
      ["POST", "/v1/admin/sites/:siteId/template-version"],
      ["GET", "/v1/admin/os-packages"],
      ["POST", "/v1/admin/os-packages/refresh"],
      ["POST", "/v1/admin/os-packages/upgrade"],
      ["POST", "/v1/admin/host-services/:service/restart"],
    ]) {
      expect(guarded()).toContainEqual({ method, path });
    }
    for (const [method, path] of [
      ["GET", "/v1/admin/backup-targets"],
      ["POST", "/v1/admin/backup-targets"],
      ["PATCH", "/v1/admin/backup-targets/:targetId"],
      ["DELETE", "/v1/admin/backup-targets/:targetId"],
      ["POST", "/v1/admin/backup-targets/:targetId/test"],
      ["POST", "/v1/admin/backup-targets/:targetId/initialize"],
      ["GET", "/v1/admin/backup-policies/:scope"],
      ["PATCH", "/v1/admin/backup-policies/:scope"],
      ["GET", "/v1/admin/backups"],
      ["PATCH", "/v1/admin/backups"],
      ["DELETE", "/v1/admin/backups"],
      ["POST", "/v1/admin/backups/test"],
      ["GET", "/v1/admin/backups/sites"],
      ["POST", "/v1/admin/backups/sites/:siteId/run"],
      ["POST", "/v1/admin/backups/sites/:siteId/restore"],
    ]) {
      expect(guarded()).toContainEqual({ method, path });
    }
    for (const [method, path] of [
      ["GET", "/v1/admin/firewall"],
      ["POST", "/v1/admin/firewall/ports/:name/open"],
      ["POST", "/v1/admin/firewall/ports/:name/close"],
      ["POST", "/v1/admin/firewall/blocks"],
      ["DELETE", "/v1/admin/firewall/blocks/:blockId"],
    ]) {
      expect(guarded()).toContainEqual({ method, path });
    }
    for (const [method, path] of [
      ["GET", "/v1/admin/site-templates/catalog"],
      ["GET", "/v1/admin/app-templates"],
      ["GET", "/v1/admin/app-templates/catalog"],
      ["GET", "/v1/admin/app-templates/catalog/:templateId"],
      ["POST", "/v1/admin/app-templates/validate"],
      ["POST", "/v1/admin/app-templates/import-compose"],
      ["POST", "/v1/admin/app-templates"],
      ["GET", "/v1/admin/app-templates/:templateId"],
      ["PATCH", "/v1/admin/app-templates/:templateId"],
      ["POST", "/v1/admin/app-templates/:templateId/versions"],
      ["GET", "/v1/admin/app-templates/:templateId/versions/:versionId"],
      ["POST", "/v1/admin/app-templates/:templateId/archive"],
      ["GET", "/v1/admin/app-templates/:templateId/usage"],
      ["GET", "/v1/admin/app-stacks"],
      ["POST", "/v1/admin/app-stacks"],
      ["GET", "/v1/admin/app-stacks/:stackId"],
      ["POST", "/v1/admin/app-stacks/:stackId/secrets"],
      ["POST", "/v1/admin/app-stacks/:stackId/deploy"],
      ["GET", "/v1/admin/app-stacks/:stackId/backup-targets"],
      ["PUT", "/v1/admin/app-stacks/:stackId/backup-targets"],
      ["GET", "/v1/admin/app-stacks/:stackId/components/:componentKey/logs"],
      ["POST", "/v1/admin/app-stacks/:stackId/components/:componentKey/terminal"],
      ["POST", "/v1/admin/app-stacks/:stackId/components/:componentKey/recreate"],
      ["GET", "/v1/admin/app-stacks/:stackId/volumes/:volumeKey/files"],
      ["GET", "/v1/admin/app-stacks/:stackId/volumes/:volumeKey/files/content"],
      ["PUT", "/v1/admin/app-stacks/:stackId/volumes/:volumeKey/files/content"],
      ["POST", "/v1/admin/app-stacks/:stackId/volumes/:volumeKey/files/folders"],
      ["POST", "/v1/admin/app-stacks/:stackId/volumes/:volumeKey/files/move"],
      ["POST", "/v1/admin/app-stacks/:stackId/volumes/:volumeKey/files/delete"],
      ["PATCH", "/v1/admin/organizations/:orgId/app-stack-limit"],
      ["PATCH", "/v1/admin/organizations/:orgId/resource-limits"],
      ["GET", "/v1/admin/registry-logins"],
      ["POST", "/v1/admin/registry-logins"],
      ["PUT", "/v1/admin/registry-logins/:loginId"],
      ["DELETE", "/v1/admin/registry-logins/:loginId"],
      ["POST", "/v1/admin/registry-logins/:loginId/test"],
    ]) {
      expect(guarded()).toContainEqual({ method, path });
    }
    for (const [method, path] of [
      ["GET", "/v1/admin/notifications"],
      ["PUT", "/v1/admin/notifications/channels/:channel"],
      ["DELETE", "/v1/admin/notifications/channels/:channel"],
      ["POST", "/v1/admin/notifications/channels/:channel/test"],
      ["GET", "/v1/admin/sites/:siteId/logs"],
      ["GET", "/v1/admin/logs/:component"],
    ]) {
      expect(guarded()).toContainEqual({ method, path });
    }
    for (const [method, path] of [
      ["GET", "/v1/node-pools"],
      ["POST", "/v1/node-pools"],
      ["POST", "/v1/node-pools/:poolId/nodes"],
      ["GET", "/v1/node-pools/:poolId/allocations"],
      ["POST", "/v1/node-pools/:poolId/allocations"],
      ["POST", "/v1/node-pools/:poolId/schedule-preview"],
      ["GET", "/v1/hosts/:hostId/shared-readiness"],
      ["GET", "/v1/edge/tls-status"],
      ["POST", "/v1/edge/tls-sync"],
      ["POST", "/v1/certificates/acme/issue"],
      ["GET", "/v1/edge/dns-failover"],
      ["GET", "/v1/edge/dns-failover/status"],
      ["PUT", "/v1/edge/dns-failover"],
      ["POST", "/v1/edge/dns-failover/:recordId/verify"],
      ["POST", "/v1/edge/dns-failover/:recordId/sync"],
      ["DELETE", "/v1/edge/dns-failover/:recordId"],
      ["GET", "/v1/edge/dns-failover/zone/:clusterId"],
      ["POST", "/v1/ha/observer-reports"],
      ["POST", "/v1/ha/nodes/:hostId/evaluate-failover"],
      ["GET", "/v1/admin/sites/:siteId/availability"],
      ["PUT", "/v1/admin/sites/:siteId/availability"],
      ["POST", "/v1/admin/sites/:siteId/move"],
      ["GET", "/v1/admin/sites/:siteId/managed-services"],
      ["POST", "/v1/admin/sites/:siteId/managed-services"],
      ["POST", "/v1/admin/sites/:siteId/external-managed-services"],
      ["DELETE", "/v1/admin/sites/:siteId/managed-services/:managedServiceId"],
      ["POST", "/v1/hosts/:hostId/drain"],
      ["POST", "/v1/hosts/:hostId/resume"],
    ]) {
      expect(guarded()).toContainEqual({ method, path });
    }
  });

  it("a member and an owner get 403 PERMISSION_DENIED and exactly one denied audit row naming them, and nothing changes", async () => {
    // The users are made first, so the snapshots below see them: each takes at most ROUTES_PER_USER routes.
    const all = guarded();
    const visits: Array<{ who: string; user: { id: string; token: string }; routes: Route[] }> = [];
    for (const [who, roleId] of [["member", "role_customer_collaborator"], ["owner", "role_customer_owner"]] as const) {
      for (let from = 0; from < all.length; from += ROUTES_PER_USER) {
        visits.push({ who, user: await freshUser(who, roleId), routes: all.slice(from, from + ROUTES_PER_USER) });
      }
    }
    const before = await snapshot();
    const usersBefore = await dbClient.db.select({ id: users.id, status: users.userStatus, role: users.platformRole }).from(users);
    const failures: string[] = [];
    for (const { who, user, routes: visited } of visits) {
      for (const r of visited) {
        const seen = await auditIds();
        const res = await call(r.method, fill(r.path), user.token);
        const added = await auditSince(seen);
        const ok =
          res.status === 403 &&
          res.body.error?.code === "PERMISSION_DENIED" &&
          added.length === 1 &&
          added[0]!.actorId === user.id &&
          (added[0]!.details as Json).outcome === "denied";
        if (!ok) failures.push(`${r.method} ${r.path} as ${who}: ${res.status} ${res.body.error?.code ?? ""} audit+${added.length}`);
      }
    }
    expect(failures).toEqual([]);
    expect(await snapshot()).toEqual(before);
    expect(await dbClient.db.select({ id: users.id, status: users.userStatus, role: users.platformRole }).from(users)).toEqual(usersBefore);
  }, SWEEP_TIMEOUT_MS);

  it("R202 5: a path parameter holding %00 still answers a customer 403 with one denied row", async () => {
    const before = await snapshot();
    const failures: string[] = [];
    for (const [method, path] of [
      ["DELETE", "/v1/admin/firewall/blocks/fwb_sentinel%00x"],
      ["POST", "/v1/admin/firewall/ports/http_alt%00/open"],
      ["POST", "/v1/admin/host-services/web%00/restart"],
    ] as const) {
      const seen = await auditIds();
      const res = await call(method, path, customers.member.token, { reason: "Sentinel reason for the restart" });
      const added = await auditSince(seen);
      const ok = res.status === 403 && added.length === 1 && (added[0]!.details as Json).outcome === "denied" && !(added[0]!.targetId ?? "").includes("\u0000");
      if (!ok) failures.push(`${method} ${path}: ${res.status} ${res.body.error?.code ?? ""} audit+${added.length}`);
    }
    expect(failures).toEqual([]);
    expect(await snapshot()).toEqual(before);
  });

  it("#17: a malformed JSON body is answered only after the route has authorised the caller, and changes nothing", async () => {
    const send = async (method: string, path: string, as: string | null) => {
      const res = await fetch(`${app.baseUrl!}${path}`, {
        method,
        headers: { ...(as ? { Authorization: `Bearer ${as}` } : {}), "Content-Type": "application/json", "Idempotency-Key": randomUUID() },
        body: "{not json",
      });
      const raw = await res.text();
      return `${res.status}:${(((raw ? JSON.parse(raw) : {}) as Json).error?.code as string | undefined) ?? ""}`;
    };
    // GET and HEAD bodies are never parsed; every other method is. Revoking the session last: it ends a token.
    const lastly = (r: Route) => (r.path === "/v1/auth/revoke" ? 1 : 0);
    const withBody = routes.filter((r) => r.method !== "GET").sort((a, b) => lastly(a) - lastly(b));
    expect(withBody.length).toBeGreaterThanOrEqual(100);
    // Fresh users per ROUTES_PER_USER chunk: each writes its own denied rows, which an actor is capped at 120 a minute.
    const chunks: Array<{
      routes: Route[];
      stranger: { id: string; token: string };
      callers: Record<"anonymous" | "stranger" | "member" | "owner" | "admin", string | null>;
    }> = [];
    for (let from = 0; from < withBody.length; from += ROUTES_PER_USER) {
      // Signed in, but in no organisation and with no platform role.
      const stranger = await freshUser("stranger", null);
      const member = await freshUser("member", "role_customer_collaborator");
      const owner = await freshUser("owner", "role_customer_owner");
      chunks.push({
        routes: withBody.slice(from, from + ROUTES_PER_USER),
        stranger,
        callers: {
          anonymous: null,
          stranger: stranger.token,
          member: member.token,
          owner: owner.token,
          admin: adminToken,
        },
      });
    }
    const BAD = "400:VALIDATION_ERROR";
    const NOT_FOUND = "404:NOT_FOUND";
    const DENIED = "403:PERMISSION_DENIED";
    // Not found before the body: the walk's service id does not exist, and the lookup comes before the permission.
    const UNKNOWN_SERVICE = /\/services\/:serviceId\//;
    const expected = (r: Route, who: keyof (typeof chunks)[number]["callers"]): readonly string[] => {
      const key = `${r.method} ${r.path}`;
      if (key === "POST /v1/dev/auth/token") return [NOT_FOUND]; // dev OIDC is off
      if (INTERNAL_IPC_ROUTES.includes(key)) return ["401:UNAUTHENTICATED"];
      if (OPEN_ROUTES.includes(key)) return [BAD];
      if (who === "anonymous") return ["401:UNAUTHENTICATED"];
      if (key === "PATCH /v1/me/profile" || key === "POST /v1/me/email-change") {
        return who === "admin" ? [BAD] : [DENIED];
      }
      if (isGuardedPath(r.path) || key === "POST /v1/cloud-backups/apps" || key === "POST /v1/cloud-backups/approvals") {
        return who === "admin" ? [BAD] : [DENIED];
      }
      if (r.path.startsWith("/v1/organizations/")) {
        if (who === "stranger" || who === "admin") return [NOT_FOUND];
        if (UNKNOWN_SERVICE.test(r.path)) return [NOT_FOUND];
        return who === "owner" ? [BAD] : [DENIED];
      }
      if (key === "POST /v1/service-templates") return [DENIED]; // template.manage: no one here holds it
      return [BAD]; // the caller's own account and session
    };

    const before = await snapshot();
    const seen = await auditIds();
    const failures: string[] = [];
    const expectedStrangerDenied = new Map<string, number>();
    for (const chunk of chunks) {
      let strangerDenied = 0;
      for (const r of chunk.routes) {
        const path = fill(r.path);
        if (expected(r, "stranger").includes(DENIED)) strangerDenied += 1;
        for (const who of Object.keys(chunk.callers) as Array<keyof typeof chunk.callers>) {
          const got = await send(r.method, path, chunk.callers[who]);
          if (!expected(r, who).includes(got)) failures.push(`${r.method} ${r.path} as ${who}: ${got}, expected ${expected(r, who).join(" or ")}`);
        }
      }
      expectedStrangerDenied.set(chunk.stranger.id, strangerDenied);
    }
    expect(failures).toEqual([]);
    expect(await snapshot()).toEqual(before);
    // Each 403 is the route's own refusal, with its denied row.
    const added = await auditSince(seen);
    for (const [strangerId, count] of expectedStrangerDenied) {
      const denied = added.filter((e) => e.actorId === strangerId && (e.details as Json).outcome === "denied");
      expect(denied).toHaveLength(count);
    }
  }, SWEEP_TIMEOUT_MS);

  it("without credentials every route answers 401 except the pinned open ones", async () => {
    const open: string[] = [];
    for (const r of routes) {
      const res = await call(r.method, fill(r.path), null);
      if (res.status !== 401) open.push(`${r.method} ${r.path}`);
    }
    expect(open.sort()).toEqual([...OPEN_ROUTES].sort());
  });

  it("a session that must change its password gets 403 PASSWORD_CHANGE_REQUIRED on every route but the three it needs, and nothing changes", async () => {
    await dbClient.db.update(users).set({ mustChangePassword: true }).where(eq(users.id, customers.member.id));
    try {
      const before = await snapshot();
      const seen = await auditIds();
      const failures: string[] = [];
      for (const r of routes) {
        const key = `${r.method} ${r.path}`;
        if (OPEN_ROUTES.includes(key) || PASSWORD_CHANGE_ROUTES.includes(key)) continue;
        if (INTERNAL_IPC_ROUTES.includes(key)) {
          const res = await call(r.method, fill(r.path), customers.member.token);
          if (res.status !== 401 || res.body.error?.code !== "UNAUTHENTICATED") failures.push(`${key}: ${res.status} ${res.body.error?.code ?? ""}`);
          continue;
        }
        const res = await call(r.method, fill(r.path), customers.member.token);
        if (res.status !== 403 || res.body.error?.code !== "PASSWORD_CHANGE_REQUIRED") failures.push(`${key}: ${res.status} ${res.body.error?.code ?? ""}`);
      }
      expect(failures).toEqual([]);
      expect(await snapshot()).toEqual(before);
      expect(await auditSince(seen)).toEqual([]);
    } finally {
      await dbClient.db.update(users).set({ mustChangePassword: false }).where(eq(users.id, customers.member.id));
    }
  });

  it("a disabled administrator and a revoked session get 401 on every administrator route", async () => {
    const other = await createServerAdmin(dbClient.db, KEY, { email: "admin-b@example.test", name: "Admin b", password: PW });
    const disabledToken = await login("admin-b@example.test", PW, other.totpSecretBase32);
    const third = await createServerAdmin(dbClient.db, KEY, { email: "admin-c@example.test", name: "Admin c", password: PW });
    const revokedToken = await login("admin-c@example.test", PW, third.totpSecretBase32);
    expect((await call("GET", "/v1/admin/users", disabledToken)).status).toBe(200);
    expect((await call("GET", "/v1/admin/users", revokedToken)).status).toBe(200);

    expect((await call("PATCH", `/v1/admin/users/${other.userId}`, adminToken, { status: "disabled" })).status).toBe(200);
    expect((await call("POST", "/v1/auth/revoke", revokedToken)).status).toBe(200);

    const failures: string[] = [];
    for (const [who, token] of [["disabled", disabledToken], ["revoked", revokedToken]] as const) {
      for (const r of guarded()) {
        const res = await call(r.method, fill(r.path), token);
        if (res.status !== 401) failures.push(`${r.method} ${r.path} as ${who}: ${res.status} ${res.body.error?.code ?? ""}`);
      }
    }
    expect(failures).toEqual([]);
  });
});
