import { DEFAULT_ADMIN_BRANDING, DEFAULT_BRANDING, DEFAULT_BRANDING_EMAIL_CONFIG, EMPTY_BRANDING_LINKS } from "@hosting-panel/contracts";
import { customerBranding, customerBrandingDomains, retiringBrandingDomains, hosts, memberships, organizations, passwordResetTokens, auditEvents, createDatabaseClient, eq, getBranding, panelBranding, type DatabaseClient } from "@hosting-panel/database";
import { InMemoryDockerSimulatorAdapter } from "@hosting-panel/docker-executor";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { PasswordResetService } from "../src/auth/password-reset.service.js";
import { totpCodeAt } from "../src/auth/totp.js";
import { activeBrandingDomain, brandingDomainOrganization } from "../src/branding/branding-domains.js";
import type { DnsLookup } from "../src/sites/dns-check.js";
import { DNS_LOOKUP_TOKEN } from "../src/tokens.js";
import { BrandingService } from "../src/branding/branding.service.js";
import { createServerAdmin, setupInstallation } from "../src/cli/accounts.js";
import { createControlPlaneApp, type ControlPlaneAppHandle } from "../src/index.js";
import { skipPasswordChange } from "./fixtures/password-change.js";

const KEY = Buffer.alloc(32, 7);
const PW = "correct horse battery";
const SETUP = { installationName: "Test", hostHostname: "panel.test", hostIpv4: "10.0.0.1" };
const ADMIN = "/v1/admin/branding";
const PUBLIC = "/v1/branding";

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

function makePngBase64(width = 160, height = 40): string {
  const bytes = new Uint8Array(33);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  bytes.set([0x00, 0x00, 0x00, 0x0d], 8);
  bytes.set([0x49, 0x48, 0x44, 0x52], 12);
  const view = new DataView(bytes.buffer);
  view.setUint32(16, width, false);
  view.setUint32(20, height, false);
  return Buffer.from(bytes).toString("base64");
}

describe("panel branding API", () => {
  let dbClient: DatabaseClient;
  let sim: InMemoryDockerSimulatorAdapter;
  let app: ControlPlaneAppHandle;
  let adminToken: string;
  let customerToken: string;
  let adminId: string;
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

  /** `as: null` sends no credentials at all. */
  async function call(method: string, path: string, body?: unknown, as: string | null = adminToken) {
    const res = await fetch(`${app.baseUrl!}${path}`, {
      method,
      headers: { ...(as === null ? {} : { Authorization: `Bearer ${as}` }), ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const raw = await res.text();
    return { status: res.status, headers: res.headers, body: raw ? (JSON.parse(raw) as Json) : {}, raw };
  }

  const audits = (action = "admin.branding.update") =>
    dbClient.db.select().from(auditEvents).where(eq(auditEvents.action, action));

  beforeEach(async () => {
    dbClient = createDatabaseClient({ mode: "pglite" });
    await dbClient.migrate();
    await setupInstallation(dbClient.db, SETUP);
    const admin = await createServerAdmin(dbClient.db, KEY, { email: "admin@x.it", name: "Admin", password: PW });
    adminId = admin.userId;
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
      domainReconcileIntervalMs: null,
      mailRelayRetryIntervalMs: null,
      recoverUnknownOnStart: false,
    });
    adminToken = await login("admin@x.it", PW, admin.totpSecretBase32);
    const created = await call("POST", "/v1/admin/customer-account", {
      organizationName: "Hotel Mario",
      ownerEmail: "mario@hotel.it",
      ownerName: "Mario",
    });
    expect(created.status).toBe(201);
    orgId = created.body.data.organizationId as string;
    await skipPasswordChange(dbClient.db, "mario@hotel.it");
    customerToken = await login("mario@hotel.it", created.body.data.temporaryPassword as string);
  });

  afterEach(async () => {
    await app.close();
    await dbClient.close();
  });

  it("lists every customer for the admin, including unallocated organizations without an owner", async () => {
    const db = dbClient.db;
    const [org] = await db.select().from(organizations).where(eq(organizations.id, orgId));
    const platformInstallationId = org!.platformInstallationId;
    await db.insert(organizations).values([
      { id: "org_beta", platformInstallationId, name: "Beta", slug: "beta" },
      { id: "org_deleted", platformInstallationId, name: "Deleted", slug: "deleted", deletedAt: new Date() },
    ]);
    const path = `${ADMIN}/customers`;
    expect((await call("GET", path, undefined, customerToken)).status).toBe(403);
    expect((await call("GET", path, undefined, null)).status).toBe(401);
    expect((await call("GET", path)).body.data).toEqual([
      { id: "org_beta", name: "Beta" },
      { id: orgId, name: "Hotel Mario" },
    ]);
  });

  it("publishes assets atomically and allows only the delegated fields, with independent mail approval", async () => {
    const customer = `${ADMIN}/customers/${orgId}`;
    const view = `/v1/organizations/${orgId}/branding`;
    const owner = `${view}/editor`;
    const png = makePngBase64();
    const custom = makePngBase64(45, 28);
    expect((await call("GET", owner, undefined, customerToken)).status).toBe(403);
    expect((await call("GET", customer, undefined, customerToken)).status).toBe(403);
    expect((await call("GET", view, undefined, customerToken)).body.data).toEqual(DEFAULT_BRANDING);
    expect((await call("GET", "/v1/organizations/org_other/branding", undefined, customerToken)).status).toBe(404);
    const failed = await call("PATCH", ADMIN, { name: "Partial", accent: "rose", assets: {
      logo_light: { dataBase64: png }, favicon: { dataBase64: "bm90YW5pY29u" },
    } });
    expect(failed.status).toBe(400);
    expect((await call("GET", PUBLIC)).body.data).toEqual(DEFAULT_BRANDING);
    const global = await call("PATCH", ADMIN, {
      name: "Provider", accent: "teal", links: { websiteUrl: "https://provider.test" },
      assets: { logo_light: { dataBase64: png } },
    });
    expect(global.body.data.assets.logoLight).toMatchObject({ width: 160 });
    const first = await call("PATCH", customer, {
      revision: 0, delegation: { identity: true, access: false },
      fields: { name: "Approved", "links.websiteUrl": null, "email.replyTo": "team@example.test" },
    });
    expect(first.body.data.branding).toMatchObject({ name: "Approved", accent: "teal", links: { websiteUrl: null } });
    const settings = await call("GET", owner, undefined, customerToken);
    expect(settings.status).toBe(200);
    expect(settings.raw).not.toContain("team@example.test");
    expect(settings.raw).not.toContain("email.replyTo");
    expect(settings.body.data).not.toHaveProperty("approved");
    for (const edit of [
      { fields: { "links.websiteUrl": null } }, { fields: { "email.fromName": "Send as" } },
      { inherit: ["email.replyTo"] }, { delegation: { identity: true, access: true } }, { approve: ["name"] },
    ]) {
      expect((await call("PATCH", owner, { revision: 1, ...edit }, customerToken)).status).toBe(403);
    }
    const saved = await call("PATCH", owner, {
      revision: 1, fields: { name: "  Owner  " }, assets: { logo_light: { dataBase64: custom } },
    }, customerToken);
    expect(saved.body.data.branding).toMatchObject({ name: "Owner", assets: { logoLight: { organizationId: orgId } } });
    const url = `${app.baseUrl!}${PUBLIC}/assets/logo_light?v=${saved.body.data.branding.assets.logoLight.sha256}&org=${orgId}`;
    expect(Buffer.from(await (await fetch(url)).arrayBuffer()).toString("base64")).toBe(custom);
    expect((await fetch(url.replace(orgId, "another"))).status).toBe(404);
    expect((await call("GET", PUBLIC)).body.data.name).toBe("Provider");
    const brand = app.nestApp.get(BrandingService);
    expect(await brand.getMailBranding(orgId)).toMatchObject({ name: "Approved", inlineLogo: { dataBase64: png } });
    expect((await call("PATCH", customer, { revision: 1, approve: ["name"] })).status).toBe(409);
    expect((await call("PATCH", customer, {
      revision: 2, approve: ["name", "assets.logoLight"], delegation: { identity: false, access: true },
    })).status).toBe(200);
    expect((await call("PATCH", owner, { revision: 2, fields: { name: "Revoked" } }, customerToken)).status).toBe(403);
    expect(await brand.getMailBranding(orgId)).toMatchObject({ name: "Owner", inlineLogo: { dataBase64: custom } });
    await call("PATCH", ADMIN, { name: "Provider", accent: "violet", links: { websiteUrl: "https://changed.test" } });
    expect((await brand.get(orgId))).toMatchObject({ name: "Owner", accent: "violet", links: { websiteUrl: null } });
    const reset = await call("PATCH", customer, { revision: 3, inherit: ["name", "links.websiteUrl", "assets.logoLight"] });
    expect(reset.body.data.branding).toMatchObject({ name: "Provider", links: { websiteUrl: "https://changed.test" }, assets: { logoLight: { width: 160 } } });
    expect((await fetch(url)).status).toBe(404);
    expect(JSON.stringify(await audits("customer.branding.update"))).not.toContain(custom);
  });

  it("keeps suspended branding readable and drops archived companies from existing sessions", async () => {
    const path = `/v1/organizations/${orgId}/branding`;
    await dbClient.db.update(organizations).set({ status: "suspended" }).where(eq(organizations.id, orgId));
    expect((await call("GET", path, undefined, customerToken)).status).toBe(200);
    await dbClient.db.update(organizations).set({ status: "archived" }).where(eq(organizations.id, orgId));
    expect((await call("GET", path, undefined, customerToken)).status).toBe(404);
  });

  it("selects only approved reset content for live memberships and removes the customer without deleting audit", async () => {
    const hostname = "panel.mario.test";
    const customer = `${ADMIN}/customers/${orgId}`;
    const db = dbClient.db;
    await db.insert(customerBrandingDomains).values({
      organizationId: orgId, hostname, txtValue: "example", status: "active",
      checkedAt: new Date(), expiresAt: new Date(Date.now() + 3_600_000),
    });
    await call("PATCH", customer, {
      revision: 0, fields: { name: "Mario", "email.replyTo": "private@mario.test" },
      assets: { logo_light: { dataBase64: makePngBase64() } },
    });
    const publicResponse = await fetch(`${app.baseUrl!}${PUBLIC}`, { headers: { "x-hp-panel-host": hostname } });
    expect(await publicResponse.json()).toMatchObject({ data: { name: "Mario" } });
    expect((await fetch(`${app.baseUrl!}${PUBLIC}`, { headers: { "x-hp-panel-host": "unknown.test" } })).status).toBe(404);
    await call("PATCH", "/v1/admin/mail-relay", {
      host: "smtp.example.test", port: 587, username: "relay", password: "example-password", senderDomain: "smtp.example.test",
    });
    await app.mailRelay.ensureApplied();
    expect((await call("POST", `${customer}/test-email`, { to: "test@example.test", locale: "en", kind: "password_reset" })).status).toBe(200);
    expect(sim.mailDeliveries[0]).toMatchObject({ branding: { name: "Mario" }, panelUrl: "https://panel.test" });
    expect((await call("POST", `${customer}/test-email`, { to: "test@example.test", locale: "en", kind: "notification" })).status).toBe(200);
    expect(sim.mailDeliveries[1]).toMatchObject({ audience: "customer", panelUrl: `https://${hostname}` });
    const reset = app.nestApp.get(PasswordResetService);
    await reset.deliver("mario@hotel.it");
    const [org] = await db.select().from(organizations).where(eq(organizations.id, orgId));
    await db.insert(organizations).values({ id: "org_beta", platformInstallationId: org!.platformInstallationId, name: "Beta", slug: "beta" });
    const [member] = await db.select().from(memberships).where(eq(memberships.organizationId, orgId));
    await db.insert(memberships).values({ id: "mem_beta", userId: member!.userId, organizationId: "org_beta" });
    await reset.deliver("mario@hotel.it");
    await reset.deliver("mario@hotel.it", hostname);
    expect(sim.panelMails.map((mail) => mail.branding?.name)).toEqual(["Mario", "Hosting Panel", "Mario"]);
    for (const mail of sim.panelMails) expect(mail.link).toMatch(/^https:\/\/panel\.test\/reset-password#/);
    await db.update(organizations).set({ status: "archived" }).where(eq(organizations.id, "org_beta"));
    expect(await app.mailRelay.accountOrganization(member!.userId)).toBe(orgId);
    await db.delete(memberships).where(eq(memberships.organizationId, orgId));
    expect(await app.mailRelay.accountOrganization(member!.userId)).toBeNull();
    await db.delete(passwordResetTokens);
    await reset.deliver("mario@hotel.it", hostname);
    expect(await db.select().from(passwordResetTokens)).toEqual([]);
    sim.brandingRoutes = [hostname];
    sim.setEngineReachable(false);
    const removed = await fetch(`${app.baseUrl!}/v1/admin/customer-account/${orgId}`, {
      method: "DELETE", headers: { Authorization: `Bearer ${adminToken}`, "Content-Type": "application/json", "Idempotency-Key": "delete-with-branding" },
      body: JSON.stringify({ confirmName: "Hotel Mario" }),
    });
    expect(removed.status).toBe(200);
    expect(await db.select().from(retiringBrandingDomains)).toEqual([{ hostname }]);
    expect((await call("PUT", `${ADMIN}/customers/org_beta/domain`, { hostname })).status).toBe(409);
    expect(sim.brandingRoutes).toEqual([hostname]);
    sim.setEngineReachable(true);
    await app.domainReconciler.reconcileOnce();
    expect(sim.brandingRoutes).toEqual([]);
    expect(await db.select().from(retiringBrandingDomains)).toEqual([]);
    expect(await db.select().from(customerBranding)).toEqual([]);
    expect(await db.select().from(customerBrandingDomains)).toEqual([]);
    expect(await audits("admin.branding.customer.update")).toHaveLength(1);
    expect((await call("PATCH", customer, { revision: 0, fields: { name: "After" } })).status).toBe(404);
  });

  it("reserves a name for one customer and requires live ownership, destination and HTTPS", async () => {
    const db = dbClient.db;
    const dns = app.nestApp.get<DnsLookup>(DNS_LOOKUP_TOKEN);
    const hostname = "panel.alfa.test";
    const route = `${ADMIN}/customers/${orgId}/domain`;
    const beta = `${ADMIN}/customers/org_beta/domain`;
    const [org] = await db.select().from(organizations).where(eq(organizations.id, orgId));
    await db.insert(organizations).values({ id: "org_beta", platformInstallationId: org!.platformInstallationId, name: "Beta", slug: "beta" });
    for (const method of ["GET", "PUT", "DELETE", "POST"]) {
      expect((await call(method, method === "POST" ? route + "/verify" : route,
        method === "PUT" ? { hostname } : undefined, customerToken)).status).toBe(403);
    }
    expect((await call("GET", route)).body.data).toBeNull();
    expect((await call("PUT", route, { hostname: "*.test" })).status).toBe(400);
    expect((await call("PUT", route, { hostname: SETUP.hostHostname })).status).toBe(409);
    // A restore can retain the old public_ipv4 backfilled by migration 0050.
    await db.update(hosts).set({ publicIpv4: "192.0.2.5" }).where(eq(hosts.transportMode, "local-uds"));
    const configured = await call("PUT", route, { hostname: "Panel.Alfa.Test." });
    expect(configured.body.data).toMatchObject({
      status: "pending", hostname, txtName: "_hp-verify.panel.alfa.test", target: SETUP.hostIpv4,
    });
    const proof = configured.body.data.txtValue as string;
    expect(proof).toMatch(/^[a-f0-9]{48}$/);
    expect((await call("PUT", route, { hostname })).body.data.txtValue).toBe(proof);
    expect((await call("PUT", beta, { hostname })).status).toBe(409);
    const verify = async () => (await call("POST", route + "/verify")).body.data;
    const access = async (active: boolean) => {
      expect(await activeBrandingDomain(db, orgId)).toBe(active ? hostname : null);
      expect(await brandingDomainOrganization(db, hostname)).toBe(active ? orgId : null);
    };
    dns.lookupTxt = async () => [];
    expect(await verify()).toMatchObject({ problem: "ownership" });
    expect(sim.brandingRoutes).toEqual([]);
    dns.lookupTxt = async (name) => name === configured.body.data.txtName ? [proof] : [];
    dns.lookup = async () => ({ a: [SETUP.hostIpv4, "192.0.2.5"], aaaa: [] });
    expect(await verify()).toMatchObject({ problem: "destination" });
    dns.lookup = async () => ({ a: [SETUP.hostIpv4], aaaa: ["::1"] });
    expect(await verify()).toMatchObject({ problem: "destination" });
    expect(sim.brandingRoutes).toEqual([]);
    dns.lookup = async () => ({ a: [SETUP.hostIpv4], aaaa: [] });
    expect(await verify()).toMatchObject({ status: "pending", problem: "certificate" });
    expect(sim.brandingRoutes).toEqual([hostname]);
    await access(false);
    const expiresAt = new Date(Date.now() + 3600_000).toISOString();
    sim.issueCertificate(hostname, expiresAt);
    await app.domainReconciler.reconcileOnce();
    expect((await call("GET", route)).body.data).toMatchObject({ status: "active", problem: null, expiresAt });
    await access(true);
    await db.update(organizations).set({ status: "suspended" }).where(eq(organizations.id, orgId));
    await app.domainReconciler.reconcileOnce();
    expect(sim.brandingRoutes).toEqual([]);
    await access(false);
    await db.update(organizations).set({ status: "active" }).where(eq(organizations.id, orgId));
    await app.domainReconciler.reconcileOnce();
    expect(sim.brandingRoutes).toEqual([hostname]);
    await db.update(customerBrandingDomains).set({ expiresAt: new Date(0) });
    await access(false);
    await db.update(customerBrandingDomains).set({ expiresAt: new Date(expiresAt), checkedAt: new Date(0) });
    await access(false);
    dns.lookupTxt = async () => [];
    await app.domainReconciler.reconcileOnce();
    expect((await call("GET", route)).body.data).toMatchObject({ status: "suspended", problem: "ownership" });
    expect(sim.brandingRoutes).toEqual([]);
    expect((await call("GET", "/v1/admin/alerts")).body.data).toContainEqual(
      expect.objectContaining({ kind: "branding_domain_unavailable", subject: hostname }),
    );
    dns.lookupTxt = async () => [proof];
    expect(await verify()).toMatchObject({ status: "active" });
    await access(true);
    expect((await call("PUT", route, { hostname: "replacement.alfa.test" })).status).toBe(409);
    expect((await call("DELETE", route, { txtValue: "stale" })).status).toBe(409);
    await access(true);
    sim.setEngineReachable(false);
    expect((await call("DELETE", route, { txtValue: proof })).body.data).toBeNull();
    await access(false);
    expect((await call("PUT", beta, { hostname })).status).toBe(409);
    expect(await db.select().from(retiringBrandingDomains)).toEqual([{ hostname }]);
    expect(sim.brandingRoutes).toEqual([hostname]);
    sim.setEngineReachable(true);
    await app.domainReconciler.reconcileOnce();
    expect(sim.brandingRoutes).toEqual([]);
    expect(await db.select().from(retiringBrandingDomains)).toEqual([]);
    expect((await call("PUT", beta, { hostname })).body.data.txtValue).not.toBe(proof);
    expect((await call("POST", beta + "/verify")).body.data.problem).toBe("ownership");
    expect(await audits("admin.branding.domain.disable")).toHaveLength(1);
    expect(JSON.stringify(await audits("admin.branding.domain.configure"))).not.toContain(proof);
  });

  it("an administrator reads the defaults, saves, and reads back", async () => {
    const first = await call("GET", ADMIN);
    expect(first.status).toBe(200);
    expect(first.body).toEqual({ data: DEFAULT_ADMIN_BRANDING });

    const saved = await call("PATCH", ADMIN, { name: "  Studio Rossi  ", accent: "teal" });
    expect(saved.status).toBe(200);
    expect(saved.body.data).toMatchObject({ name: "Studio Rossi", accent: "teal" });

    expect((await call("GET", ADMIN)).body.data).toMatchObject({ name: "Studio Rossi", accent: "teal" });
    expect(await getBranding(dbClient.db)).toMatchObject({ name: "Studio Rossi", accent: "teal", updatedByUserId: adminId });
  });

  it("a second save replaces the first, preserves omitted sections, and keeps one row", async () => {
    await call("PATCH", ADMIN, {
      name: "Uno",
      accent: "rose",
      hideNameWithLogo: true,
      links: { ...EMPTY_BRANDING_LINKS, supportEmail: "help@uno.test", supportUrl: "https://help.uno.test" },
      loginTagline: { it: "Area clienti Uno", en: "Uno Portal" },
    });
    await call("PATCH", ADMIN, { name: "Due", accent: "violet" });
    const after = (await call("GET", ADMIN)).body.data;
    expect(after).toMatchObject({
      name: "Due",
      accent: "violet",
      hideNameWithLogo: true,
      links: { supportEmail: "help@uno.test", supportUrl: "https://help.uno.test" },
      loginTagline: { it: "Area clienti Uno", en: "Uno Portal" },
    });
    expect(await dbClient.db.select().from(panelBranding)).toHaveLength(1);
  });

  it("refuses a customer and a caller with no session on all admin branding routes, and changes nothing", async () => {
    const png = makePngBase64();
    for (const [as, status] of [
      [customerToken, 403],
      [null, 401],
    ] as const) {
      expect((await call("GET", ADMIN, undefined, as)).status).toBe(status);
      expect((await call("PATCH", ADMIN, { name: "Mine", accent: "rose" }, as)).status).toBe(status);
      expect((await call("PUT", `${ADMIN}/assets/logo_light`, { dataBase64: png }, as)).status).toBe(status);
      expect((await call("DELETE", `${ADMIN}/assets/logo_light`, undefined, as)).status).toBe(status);
      expect((await call("POST", `${ADMIN}/test-email`, { to: "a@b.test", kind: "test", locale: "it" }, as)).status).toBe(status);
    }
    expect(await getBranding(dbClient.db)).toBeNull();
    expect(await audits()).toEqual([]);
  });

  it("answers the public route with public branding only (never email internals), with or without a session", async () => {
    await call("PATCH", ADMIN, {
      name: "Studio Rossi",
      accent: "violet",
      loginTagline: { it: "Benvenuto", en: "Welcome" },
      links: { ...EMPTY_BRANDING_LINKS, websiteUrl: "https://rossi.test" },
      email: {
        ...DEFAULT_BRANDING_EMAIL_CONFIG,
        fromName: "Secret Sender",
        replyTo: "private-reply@rossi.test",
        subjectPrefix: "[Rossi]",
      },
    });
    for (const as of [null, customerToken, adminToken]) {
      const res = await call("GET", PUBLIC, undefined, as);
      expect(res.status).toBe(200);
      expect(res.body.data).toMatchObject({
        name: "Studio Rossi",
        accent: "violet",
        loginTagline: { it: "Benvenuto", en: "Welcome" },
        links: { websiteUrl: "https://rossi.test" },
      });
      expect("email" in res.body.data).toBe(false);
      expect(res.raw).not.toContain("private-reply@rossi.test");
      expect(res.raw).not.toContain("Secret Sender");
    }
  });

  it("answers the public route with the defaults before anything is saved", async () => {
    expect((await call("GET", PUBLIC, undefined, null)).body).toEqual({ data: DEFAULT_BRANDING });
  });

  it("answers the public route for a session that was ended, and for a token that never was one", async () => {
    expect((await call("POST", "/v1/auth/revoke", undefined, customerToken)).status).toBe(200);
    expect((await call("GET", ADMIN, undefined, customerToken)).status).toBe(401);
    for (const as of [customerToken, "not-a-token"]) {
      const res = await call("GET", PUBLIC, undefined, as);
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ data: DEFAULT_BRANDING });
    }
  });

  it("writes one audit row per save, with the old and the new name and accent", async () => {
    await call("PATCH", ADMIN, { name: "Studio Rossi", accent: "teal" });
    await call("PATCH", ADMIN, { name: "Rossi Web", accent: "rose" });
    const rows = (await audits()).sort((a, b) => a.timestamp.getTime() - b.timestamp.getTime());
    expect(rows.map((r) => r.details)).toEqual([
      {
        name: "Studio Rossi",
        accent: "teal",
        previousName: "Hosting Panel",
        previousAccent: "blue",
        hideNameWithLogo: false,
        emailHeaderStyle: "accent",
      },
      {
        name: "Rossi Web",
        accent: "rose",
        previousName: "Studio Rossi",
        previousAccent: "teal",
        hideNameWithLogo: false,
        emailHeaderStyle: "accent",
      },
    ]);
    expect(rows[0]).toMatchObject({ actorId: adminId, actorType: "user", targetType: "panel_branding", targetId: null });
  });

  it("takes the advisory lock before it reads the previous value, in the transaction that writes it", async () => {
    const calls: string[] = [];
    const watch = <T extends object>(target: T): T =>
      new Proxy(target, {
        get(t, prop) {
          const value = Reflect.get(t, prop, t) as unknown;
          if (typeof value !== "function") return value;
          return (...args: unknown[]) => {
            calls.push(prop === "execute" ? `execute ${JSON.stringify((args[0] as { queryChunks?: unknown })?.queryChunks)}` : String(prop));
            return (value as (...a: unknown[]) => unknown).apply(t, args);
          };
        },
      });
    const watched = {
      ...dbClient,
      db: { transaction: (run: (tx: unknown) => Promise<unknown>) => dbClient.db.transaction((tx) => run(watch(tx))) },
    } as unknown as DatabaseClient;

    await new BrandingService(watched).save({ name: "Studio Rossi", accent: "teal" }, adminId);

    expect(calls[0]).toMatch(/^execute .*pg_advisory_xact_lock/);
    expect(calls.indexOf("select")).toBeGreaterThan(0);
    expect(calls.filter((c) => c.includes("pg_advisory_xact_lock"))).toHaveLength(1);
    expect(calls.indexOf("insert")).toBeGreaterThan(calls.indexOf("select"));
    expect((await audits()).map((r) => r.details)).toEqual([
      {
        name: "Studio Rossi",
        accent: "teal",
        previousName: "Hosting Panel",
        previousAccent: "blue",
        hideNameWithLogo: false,
        emailHeaderStyle: "accent",
      },
    ]);
  });

  it("refuses invalid payloads and dangling placeholders across merged saves", async () => {
    for (const body of [
      { name: "", accent: "blue" },
      { name: "   ", accent: "blue" },
      { name: "a".repeat(41), accent: "blue" },
      { name: "a\u202Eb", accent: "blue" },
      { name: "Rossi", accent: "pink" },
      { name: "Rossi" },
      { accent: "blue" },
      { name: "Rossi", accent: "blue", extra: true },
      { name: 7, accent: "blue" },
      { name: "Rossi", accent: "blue", links: { ...EMPTY_BRANDING_LINKS, websiteUrl: "http://insecure.test" } },
    ]) {
      const res = await call("PATCH", ADMIN, body);
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(res.body.error.code).toBe("VALIDATION_ERROR");
    }
    expect(await getBranding(dbClient.db)).toBeNull();
    expect(await audits()).toEqual([]);

    // Save email template referencing {{support_email}} while configured, then verify clearing supportEmail is refused!
    const ok = await call("PATCH", ADMIN, {
      name: "Studio Rossi",
      accent: "blue",
      links: { ...EMPTY_BRANDING_LINKS, supportEmail: "help@rossi.test" },
      email: {
        ...DEFAULT_BRANDING_EMAIL_CONFIG,
        footerText: { it: "Scrivi a {{support_email}}", en: null },
      },
    });
    expect(ok.status).toBe(200);

    const dangling = await call("PATCH", ADMIN, {
      name: "Studio Rossi",
      accent: "blue",
      links: { ...EMPTY_BRANDING_LINKS, supportEmail: null },
    });
    expect(dangling.status).toBe(400);
    expect(dangling.body.error.code).toBe("VALIDATION_ERROR");
    expect(dangling.body.error.details).toEqual([
      { field: "email.footerText.it", reason: "unconfigured_placeholder", message: "unconfigured_placeholder:support_email" },
    ]);
  });

  it("uploads, serves with immutable caching & sandbox CSP, supports ETag 304, rejects SVG, and deletes branding assets", async () => {
    // Missing asset -> 404
    const missing = await fetch(`${app.baseUrl!}${PUBLIC}/assets/logo_light`);
    expect(missing.status).toBe(404);
    expect((await fetch(`${app.baseUrl!}${PUBLIC}/assets/unknown_slot`)).status).toBe(404);

    // SVG rejected
    const svgBase64 = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>').toString("base64");
    const badSvg = await call("PUT", `${ADMIN}/assets/logo_light`, { dataBase64: svgBase64 });
    expect(badSvg.status).toBe(400);
    expect(badSvg.body.error.details[0].reason).toBe("unsupported_format");

    // Valid PNG upload
    const pngBase64 = makePngBase64(200, 50);
    const up = await call("PUT", `${ADMIN}/assets/logo_light`, { dataBase64: pngBase64 });
    expect(up.status).toBe(200);
    const meta = up.body.data.assets.logoLight;
    expect(meta).toMatchObject({ slot: "logo_light", mimeType: "image/png", width: 200, height: 50, byteSize: 33 });

    // Audit row never contains base64 payload
    const assetAudits = await audits("admin.branding.asset.update");
    expect(assetAudits).toHaveLength(1);
    expect(JSON.stringify(assetAudits[0]!.details)).not.toContain(pngBase64);

    // Public unauthenticated fetch serves binary bytes + security headers
    const pub = await fetch(`${app.baseUrl!}${PUBLIC}/assets/logo_light?v=${meta.sha256.slice(0, 16)}`);
    expect(pub.status).toBe(200);
    expect(pub.headers.get("content-type")).toBe("image/png");
    expect(pub.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
    expect(pub.headers.get("x-content-type-options")).toBe("nosniff");
    expect(pub.headers.get("content-security-policy")).toBe("default-src 'none'; sandbox");
    const etag = pub.headers.get("etag")!;
    expect(etag).toBe(`"${meta.sha256}"`);
    const buf = Buffer.from(await pub.arrayBuffer());
    expect(buf.toString("base64")).toBe(pngBase64);

    // ETag conditional request -> 304
    const notMod = await fetch(`${app.baseUrl!}${PUBLIC}/assets/logo_light?v=${meta.sha256.slice(0, 16)}`, {
      headers: { "If-None-Match": etag },
    });
    expect(notMod.status).toBe(304);

    // Delete asset -> removed and 404 on public endpoint
    const del = await call("DELETE", `${ADMIN}/assets/logo_light`);
    expect(del.status).toBe(200);
    expect(del.body.data.assets.logoLight).toBeNull();
    expect((await fetch(`${app.baseUrl!}${PUBLIC}/assets/logo_light`)).status).toBe(404);
    expect(await audits("admin.branding.asset.delete")).toHaveLength(1);
  });

  it("sends a branded test email using saved branding and inline logo when mail relay is active", async () => {
    // Unconfigured relay -> 400
    const noRelay = await call("POST", `${ADMIN}/test-email`, {
      to: "admin@x.it",
      kind: "password_reset",
      locale: "it",
    });
    expect(noRelay.status).toBe(400);

    // Configure & apply mail relay
    const saveRelay = await call("PATCH", "/v1/admin/mail-relay", {
      host: "smtp.example.test",
      port: 587,
      username: "relay-user",
      password: "relay-password-123",
      senderDomain: "mail.rossi.test",
    });
    expect(saveRelay.status).toBe(200);
    await app.mailRelay.ensureApplied();

    // Save branding + logo
    const pngBase64 = makePngBase64(180, 44);
    await call("PATCH", ADMIN, {
      name: "Studio Rossi",
      accent: "teal",
      email: {
        ...DEFAULT_BRANDING_EMAIL_CONFIG,
        fromName: "Studio Rossi",
        headerStyle: "surface",
        showLogo: true,
        templates: {
          ...DEFAULT_BRANDING_EMAIL_CONFIG.templates,
          emailConfirmation: {
            ...DEFAULT_BRANDING_EMAIL_CONFIG.templates.emailConfirmation,
            subject: { it: null, en: "Confirm for {{panel_name}}" },
          },
        },
      },
    });
    await call("PUT", `${ADMIN}/assets/logo_light`, { dataBase64: pngBase64 });

    const sent = await call("POST", `${ADMIN}/test-email`, {
      to: "admin@x.it",
      kind: "password_reset",
      locale: "it",
    });
    expect(sent.status).toBe(200);
    expect(sent.body.data).toEqual({ outcome: "sent", problem: null, detail: null });
    expect(sim.mailDeliveries).toHaveLength(1);
    expect(sim.mailDeliveries[0]).toMatchObject({
      to: "admin@x.it",
      from: "noreply@mail.rossi.test",
      kind: "password_reset",
      locale: "it",
      branding: {
        name: "Studio Rossi",
        accent: "teal",
        inlineLogo: { mimeType: "image/png", dataBase64: pngBase64 },
      },
    });
    for (const kind of ["email_confirmation", "email_approval", "email_changed"]) {
      const preview = await call("POST", `${ADMIN}/test-email`, { to: "admin@x.it", kind, locale: "en" });
      expect(preview.status).toBe(200);
      expect(sim.mailDeliveries.at(-1)).toMatchObject({
        kind,
        locale: "en",
        branding: { email: { templates: { emailConfirmation: { subject: { en: "Confirm for {{panel_name}}" } } } } },
      });
    }
    expect(sim.emailChangeMails).toHaveLength(0);
    expect(await audits("admin.branding.test_email")).toHaveLength(4);
  });

  it("refuses a body that is not JSON with 400, to an administrator only", async () => {
    const send = (as: string) =>
      fetch(`${app.baseUrl!}${ADMIN}`, {
        method: "PATCH",
        headers: { Authorization: `Bearer ${as}`, "Content-Type": "application/json" },
        body: "{not json",
      });
    expect((await send(adminToken)).status).toBe(400);
    expect((await send(customerToken)).status).toBe(403);
  });

  it("accepts a name with an accented letter and an emoji", async () => {
    const res = await call("PATCH", ADMIN, { name: "Caffè \u{1F680}", accent: "blue" });
    expect(res.status).toBe(200);
    expect((await call("GET", PUBLIC, undefined, null)).body.data.name).toBe("Caffè \u{1F680}");
  });
});
