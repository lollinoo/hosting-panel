import { DEFAULT_ADMIN_BRANDING, DEFAULT_BRANDING, DEFAULT_BRANDING_EMAIL_CONFIG, EMPTY_BRANDING_LINKS } from "@hosting-panel/contracts";
import { auditEvents, createDatabaseClient, eq, getBranding, panelBranding, type DatabaseClient } from "@hosting-panel/database";
import { InMemoryDockerSimulatorAdapter } from "@hosting-panel/docker-executor";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { totpCodeAt } from "../src/auth/totp.js";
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
    await skipPasswordChange(dbClient.db, "mario@hotel.it");
    customerToken = await login("mario@hotel.it", created.body.data.temporaryPassword as string);
  });

  afterEach(async () => {
    await app.close();
    await dbClient.close();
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
