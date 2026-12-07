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
const DEFAULTS = { name: "Hosting Panel", accent: "blue" };

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

describe("panel branding API", () => {
  let dbClient: DatabaseClient;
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
      headers: { ...(as === null ? {} : { Authorization: `Bearer ${as}` }), "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const raw = await res.text();
    return { status: res.status, body: raw ? (JSON.parse(raw) as Json) : {}, raw };
  }

  const audits = () => dbClient.db.select().from(auditEvents).where(eq(auditEvents.action, "admin.branding.update"));

  beforeEach(async () => {
    dbClient = createDatabaseClient({ mode: "pglite" });
    await dbClient.migrate();
    await setupInstallation(dbClient.db, SETUP);
    const admin = await createServerAdmin(dbClient.db, KEY, { email: "admin@x.it", name: "Admin", password: PW });
    adminId = admin.userId;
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
    expect(first.body).toEqual({ data: DEFAULTS });

    const saved = await call("PATCH", ADMIN, { name: "  Studio Rossi  ", accent: "teal" });
    expect(saved.status).toBe(200);
    expect(saved.body).toEqual({ data: { name: "Studio Rossi", accent: "teal" } });

    expect((await call("GET", ADMIN)).body).toEqual({ data: { name: "Studio Rossi", accent: "teal" } });
    expect(await getBranding(dbClient.db)).toMatchObject({ name: "Studio Rossi", accent: "teal", updatedByUserId: adminId });
  });

  it("a second save replaces the first and keeps one row", async () => {
    await call("PATCH", ADMIN, { name: "Uno", accent: "rose" });
    await call("PATCH", ADMIN, { name: "Due", accent: "violet" });
    expect((await call("GET", ADMIN)).body).toEqual({ data: { name: "Due", accent: "violet" } });
    expect(await dbClient.db.select().from(panelBranding)).toHaveLength(1);
  });

  it("refuses a customer and a caller with no session on both admin routes, and changes nothing", async () => {
    for (const [as, status] of [
      [customerToken, 403],
      [null, 401],
    ] as const) {
      expect((await call("GET", ADMIN, undefined, as)).status).toBe(status);
      expect((await call("PATCH", ADMIN, { name: "Mine", accent: "rose" }, as)).status).toBe(status);
    }
    expect(await getBranding(dbClient.db)).toBeNull();
    expect(await audits()).toEqual([]);
  });

  it("answers the public route with exactly the name and the accent, with no session and with one", async () => {
    await call("PATCH", ADMIN, { name: "Studio Rossi", accent: "violet" });
    for (const as of [null, customerToken, adminToken]) {
      const res = await call("GET", PUBLIC, undefined, as);
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ data: { name: "Studio Rossi", accent: "violet" } });
      expect(Object.keys(res.body)).toEqual(["data"]);
      expect(Object.keys(res.body.data).sort()).toEqual(["accent", "name"]);
    }
  });

  it("answers the public route with the defaults before anything is saved", async () => {
    expect((await call("GET", PUBLIC, undefined, null)).body).toEqual({ data: DEFAULTS });
  });

  it("answers the public route for a session that was ended, and for a token that never was one", async () => {
    expect((await call("POST", "/v1/auth/revoke", undefined, customerToken)).status).toBe(200);
    expect((await call("GET", ADMIN, undefined, customerToken)).status).toBe(401);
    for (const as of [customerToken, "not-a-token"]) {
      const res = await call("GET", PUBLIC, undefined, as);
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ data: DEFAULTS });
    }
  });

  it("writes one audit row per save, with the old and the new name and accent", async () => {
    await call("PATCH", ADMIN, { name: "Studio Rossi", accent: "teal" });
    await call("PATCH", ADMIN, { name: "Rossi Web", accent: "rose" });
    const rows = (await audits()).sort((a, b) => a.timestamp.getTime() - b.timestamp.getTime());
    expect(rows.map((r) => r.details)).toEqual([
      { name: "Studio Rossi", accent: "teal", previousName: "Hosting Panel", previousAccent: "blue" },
      { name: "Rossi Web", accent: "rose", previousName: "Studio Rossi", previousAccent: "teal" },
    ]);
    expect(rows[0]).toMatchObject({ actorId: adminId, actorType: "user", targetType: "panel_branding", targetId: null });
  });

  // One connection serialises whole transactions, so the race cannot be staged here; what can be shown is the order inside
  // the one transaction: the lock first, so a second save that overlaps waits before it reads the value it will record.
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
      { name: "Studio Rossi", accent: "teal", previousName: "Hosting Panel", previousAccent: "blue" },
    ]);
  });

  it("writes no audit row and no change when the save is refused", async () => {
    for (const body of [
      { name: "", accent: "blue" },
      { name: "   ", accent: "blue" },
      { name: "a".repeat(41), accent: "blue" },
      { name: "a‮b", accent: "blue" },
      { name: "Rossi", accent: "pink" },
      { name: "Rossi" },
      { accent: "blue" },
      { name: "Rossi", accent: "blue", extra: true },
      { name: 7, accent: "blue" },
    ]) {
      const res = await call("PATCH", ADMIN, body);
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(res.body.error.code).toBe("VALIDATION_ERROR");
    }
    expect(await getBranding(dbClient.db)).toBeNull();
    expect(await audits()).toEqual([]);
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
