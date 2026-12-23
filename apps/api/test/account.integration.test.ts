import { DOCKER_EXECUTOR_TOKEN } from "../src/tokens.js";
import type { DockerExecutorPort } from "@hosting-panel/executor-contracts";
import {
  auditEvents,
  createDatabaseClient,
  decryptSecretAesGcm,
  encryptSecretAesGcm,
  eq,
  users,
  type DatabaseClient,
} from "@hosting-panel/database";
import { findForbiddenPublicDtoKeys } from "@hosting-panel/contracts";
import * as crypto from "node:crypto";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { hashPassword } from "../src/auth/password.js";
import { generateTotpSecret, totpCodeAt } from "../src/auth/totp.js";
import { AccountController } from "../src/controllers/account.controller.js";
import { createControlPlaneApp, type ControlPlaneAppHandle } from "../src/index.js";

vi.mock("node:crypto", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:crypto")>();
  return { ...actual, scrypt: vi.fn(actual.scrypt) };
});

const MASTER_KEY = Buffer.alloc(32, 7);
const PASSWORD = "correct horse battery";
const NEW_PASSWORD = "another long passphrase";
const codeNow = (secret: string, offset = 0) => totpCodeAt(secret, Math.floor(Date.now() / 30_000) + offset);

describe("self-service account API", () => {
  let dbClient: DatabaseClient;
  let app: ControlPlaneAppHandle;
  let passwordHash: string;

  beforeAll(async () => {
    passwordHash = await hashPassword(PASSWORD);
  });

  beforeEach(async () => {
    dbClient = createDatabaseClient({ mode: "pglite" });
    await dbClient.migrate();
    app = await createControlPlaneApp({
      listen: true,
      host: "127.0.0.1",
      port: 0,
      databaseClient: dbClient,
      secretsMasterKey: MASTER_KEY,
    });
  });

  afterEach(async () => {
    await app.close();
    await dbClient.close();
  });

  async function seed(id: string, opts: { admin?: boolean; totpSecret?: string; mustChange?: boolean } = {}) {
    let totp = {};
    if (opts.totpSecret) {
      const env = encryptSecretAesGcm({
        plaintext: opts.totpSecret,
        masterKey: MASTER_KEY,
        organizationId: "platform",
        siteId: null,
        secretKey: `totp:${id}`,
      });
      totp = {
        totpCiphertextBase64: env.ciphertextBase64,
        totpIvBase64: env.ivBase64,
        totpAuthTagBase64: env.authTagBase64,
        totpEnabledAt: new Date(),
      };
    }
    await dbClient.db.insert(users).values({
      id,
      email: `${id}@hotel.it`,
      name: id,
      passwordHash,
      platformRole: opts.admin ? "infrastructure_admin" : null,
      mustChangePassword: opts.mustChange ?? false,
      ...totp,
    });
  }

  async function loginToken(id: string, password = PASSWORD, totpCode?: string): Promise<string> {
    const res = await fetch(`${app.baseUrl!}/v1/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: `${id}@hotel.it`, password, totpCode }),
    });
    const json = (await res.json()) as { data: { accessToken: string } };
    return json.data.accessToken;
  }

  function call(token: string, method: string, path: string, body?: unknown) {
    return fetch(`${app.baseUrl!}${path}`, {
      method,
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  }

  const me = async (token: string) =>
    ((await (await call(token, "GET", "/v1/me")).json()) as { data: { user: Record<string, unknown> } }).data.user;

  it("change password revokes other sessions", async () => {
    await seed("usr_a", { mustChange: true });
    const a = await loginToken("usr_a");
    const b = await loginToken("usr_a");
    const res = await call(a, "POST", "/v1/me/password", { currentPassword: PASSWORD, newPassword: NEW_PASSWORD });
    expect(res.status).toBe(204);
    expect((await call(a, "GET", "/v1/me")).status).toBe(200);
    expect((await call(b, "GET", "/v1/me")).status).toBe(401);
    expect((await me(a)).mustChangePassword).toBe(false);
    expect(await loginToken("usr_a", NEW_PASSWORD)).toBeTruthy();
    const audits = await dbClient.db.select().from(auditEvents).where(eq(auditEvents.action, "account.password.change"));
    expect(audits).toHaveLength(1);
    expect(JSON.stringify(audits)).not.toContain(NEW_PASSWORD);
    expect(JSON.stringify(audits)).not.toContain(PASSWORD);
  });

  it("a session that must change its password is refused elsewhere until it does, then the same session works", async () => {
    await seed("usr_a", { mustChange: true });
    const token = await loginToken("usr_a");
    expect((await call(token, "GET", "/v1/me")).status).toBe(200);
    for (const [method, path, body] of [
      ["GET", "/v1/me/organizations", undefined],
      ["POST", "/v1/me/totp/setup", undefined],
      ["PATCH", "/v1/me/locale", { locale: "en" }],
    ] as const) {
      const res = await call(token, method, path, body);
      expect(res.status, `${method} ${path}`).toBe(403);
      expect(((await res.json()) as { error: { code: string } }).error.code).toBe("PASSWORD_CHANGE_REQUIRED");
    }
    const audits = await dbClient.db.select().from(auditEvents);
    expect(audits.filter((a) => (a.details as { outcome?: string }).outcome === "denied")).toHaveLength(0);
    const res = await call(token, "POST", "/v1/me/password", { currentPassword: PASSWORD, newPassword: NEW_PASSWORD });
    expect(res.status).toBe(204);
    expect((await call(token, "GET", "/v1/me/organizations")).status).toBe(200);
  });

  it("a session that must change its password can still sign out", async () => {
    await seed("usr_a", { mustChange: true });
    const token = await loginToken("usr_a");
    expect((await call(token, "POST", "/v1/auth/revoke")).status).toBe(200);
    expect((await call(token, "GET", "/v1/me")).status).toBe(401);
  });

  it("wrong current password is rejected", async () => {
    await seed("usr_a");
    const a = await loginToken("usr_a");
    const res = await call(a, "POST", "/v1/me/password", { currentPassword: "nope nope nope", newPassword: NEW_PASSWORD });
    expect(res.status).toBe(401);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe("INVALID_CREDENTIALS");
  });

  it("new password under 12 chars is rejected", async () => {
    await seed("usr_a");
    const a = await loginToken("usr_a");
    const res = await call(a, "POST", "/v1/me/password", { currentPassword: PASSWORD, newPassword: "short" });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe("VALIDATION_ERROR");
  });

  it("a right current password with a new one that is too short counts no try", async () => {
    await seed("usr_a");
    const a = await loginToken("usr_a");
    // Six refusals, one more than the limit: none of them is a wrong password.
    for (let i = 0; i < 6; i++) {
      const res = await call(a, "POST", "/v1/me/password", { currentPassword: PASSWORD, newPassword: "short" });
      expect(res.status, `try ${i + 1}`).toBe(400);
      expect(((await res.json()) as { error: { code: string } }).error.code).toBe("VALIDATION_ERROR");
    }
    expect(await userRow("usr_a")).toMatchObject({ failedLoginCount: 0, lockedUntil: null });
    const ok = await call(a, "POST", "/v1/me/password", { currentPassword: PASSWORD, newPassword: NEW_PASSWORD });
    expect(ok.status).toBe(204);
  });

  it("requires authentication", async () => {
    const res = await fetch(`${app.baseUrl!}/v1/me/totp/setup`, { method: "POST" });
    expect(res.status).toBe(401);
  });

  it("totp setup then enable", async () => {
    await seed("usr_a");
    const a = await loginToken("usr_a");
    const setup = await call(a, "POST", "/v1/me/totp/setup");
    expect(setup.status).toBe(200);
    const { secretBase32, otpauthUri } = ((await setup.json()) as { data: { secretBase32: string; otpauthUri: string } }).data;
    expect(otpauthUri).toContain("Hosting%20Panel");
    expect((await me(a)).totpEnabled).toBe(false);
    expect((await call(a, "POST", "/v1/me/totp/enable", { code: "000000" })).status).toBe(401);
    const res = await call(a, "POST", "/v1/me/totp/enable", { code: codeNow(secretBase32) });
    expect(res.status).toBe(204);
    expect((await me(a)).totpEnabled).toBe(true);
    expect((await call(a, "POST", "/v1/me/totp/setup")).status).toBe(400);
    const audits = await dbClient.db.select().from(auditEvents);
    expect(JSON.stringify(audits)).not.toContain(secretBase32);
  });

  it("setting up or enabling two-step verification when it is already on names the reason totp_already_enabled", async () => {
    const secret = generateTotpSecret();
    await seed("usr_a", { totpSecret: secret });
    const a = await loginToken("usr_a", PASSWORD, codeNow(secret));
    // One detail with no field, because the web reads `details[0].reason`: there is nothing to highlight.
    const reason = [{ message: expect.any(String), reason: "totp_already_enabled" }];
    for (const [path, body] of [
      ["/v1/me/totp/setup", undefined],
      ["/v1/me/totp/enable", { code: codeNow(secret, 1) }],
    ] as const) {
      const res = await call(a, "POST", path, body);
      expect(res.status, path).toBe(400);
      const error = ((await res.json()) as { error: { code: string; details: unknown[] } }).error;
      expect(error.code, path).toBe("VALIDATION_ERROR");
      expect(error.details, path).toEqual(reason);
    }
  });

  it("requires a fresh administrator code for each encrypted recovery kit and keeps secrets out of audit", async () => {
    const path = "/v1/admin/backups/recovery";
    const secret = generateTotpSecret();
    await seed("usr_admin", { admin: true, totpSecret: secret });
    await seed("usr_customer");
    const token = await loginToken("usr_admin", PASSWORD, codeNow(secret));
    const input = { password: NEW_PASSWORD, code: codeNow(secret, 1) };
    const executor = app.nestApp.get<DockerExecutorPort>(DOCKER_EXECUTOR_TOKEN);
    const armored = "-----BEGIN AGE ENCRYPTED FILE-----\nYWdl\n-----END AGE ENCRYPTED FILE-----\n";
    const kit = vi.spyOn(executor, "backups").mockResolvedValue({ armored });
    expect((await call(await loginToken("usr_customer"), "POST", path, input)).status).toBe(403);
    expect((await call(token, "POST", path, { ...input, password: "short" })).ok).toBe(false);
    expect((await call(token, "GET", path)).ok).toBe(true);
    expect(await (await call(token, "POST", path, input)).json()).toEqual({ data: { armored } });
    expect((await call(token, "POST", path, input)).ok).toBe(false);
    expect(kit).toHaveBeenCalledTimes(1);
    expect(kit).toHaveBeenCalledWith({ action: "recoveryKit", password: NEW_PASSWORD, destinations: [] });
    const logs = JSON.stringify(await dbClient.db.select().from(auditEvents));
    expect(logs).not.toContain(NEW_PASSWORD);
    expect(logs).not.toContain("BEGIN AGE");
  });

  it("server admin cannot disable totp", async () => {
    const secret = generateTotpSecret();
    await seed("usr_admin", { admin: true, totpSecret: secret });
    const t = await loginToken("usr_admin", PASSWORD, codeNow(secret));
    const res = await call(t, "POST", "/v1/me/totp/disable", { password: PASSWORD, code: codeNow(secret, 1) });
    expect(res.status).toBe(403);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe("PERMISSION_DENIED");
  });

  it("customer can disable totp with password and code", async () => {
    const secret = generateTotpSecret();
    await seed("usr_a", { totpSecret: secret });
    const t = await loginToken("usr_a", PASSWORD, codeNow(secret));
    const bad = await call(t, "POST", "/v1/me/totp/disable", { password: "wrong wrong wrong", code: codeNow(secret, 1) });
    expect(bad.status).toBe(401);
    const res = await call(t, "POST", "/v1/me/totp/disable", { password: PASSWORD, code: codeNow(secret, 1) });
    expect(res.status).toBe(204);
    expect((await me(t)).totpEnabled).toBe(false);
    const [row] = await dbClient.db.select().from(users).where(eq(users.id, "usr_a"));
    expect(row!.totpCiphertextBase64).toBeNull();
    expect(row!.totpLastStep).toBeNull();
  });

  it("locale round-trip", async () => {
    await seed("usr_a");
    const a = await loginToken("usr_a");
    expect((await call(a, "PATCH", "/v1/me/locale", { locale: "en" })).status).toBe(204);
    expect((await me(a)).locale).toBe("en");
    const bad = await call(a, "PATCH", "/v1/me/locale", { locale: "fr" });
    expect(bad.status).toBe(400);
  });

  it("/v1/me exposes no secret material", async () => {
    const secret = generateTotpSecret();
    await seed("usr_a", { totpSecret: secret });
    const t = await loginToken("usr_a", PASSWORD, codeNow(secret));
    const res = await call(t, "GET", "/v1/me");
    const text = await res.text();
    expect(findForbiddenPublicDtoKeys(JSON.parse(text))).toEqual([]);
    expect(text).not.toContain(secret);
    expect(text).not.toContain("passwordHash");
    expect(((JSON.parse(text) as { data: { user: Record<string, unknown> } }).data.user).isServerAdmin).toBe(false);
  });

  it("password guessing is throttled and locks the account", async () => {
    await seed("usr_a");
    const a = await loginToken("usr_a");
    const codes: number[] = [];
    for (let i = 0; i < 6; i++) {
      const res = await call(a, "POST", "/v1/me/password", { currentPassword: "wrong wrong wrong", newPassword: NEW_PASSWORD });
      codes.push(res.status);
    }
    expect(codes).toEqual([401, 401, 401, 401, 401, 423]);
    const ok = await call(a, "POST", "/v1/me/password", { currentPassword: PASSWORD, newPassword: NEW_PASSWORD });
    expect(ok.status).toBe(423);
    expect(((await ok.json()) as { error: { code: string } }).error.code).toBe("ACCOUNT_LOCKED");
  });

  it("success on the 5th reserved attempt does not leave the account locked", async () => {
    await seed("usr_a");
    const a = await loginToken("usr_a");
    for (let i = 0; i < 4; i++) {
      await call(a, "POST", "/v1/me/password", { currentPassword: "wrong wrong wrong", newPassword: NEW_PASSWORD });
    }
    const ok = await call(a, "POST", "/v1/me/password", { currentPassword: PASSWORD, newPassword: NEW_PASSWORD });
    expect(ok.status).toBe(204);
    expect((await dbClient.db.select().from(users).where(eq(users.id, "usr_a")))[0]!.lockedUntil).toBeNull();
    await loginToken("usr_a", NEW_PASSWORD);

    const secret = generateTotpSecret();
    await seed("usr_b", { totpSecret: secret });
    const b = await loginToken("usr_b", PASSWORD, codeNow(secret));
    for (let i = 0; i < 4; i++) {
      await call(b, "POST", "/v1/me/totp/disable", { password: "wrong wrong wrong", code: "000000" });
    }
    const off = await call(b, "POST", "/v1/me/totp/disable", { password: PASSWORD, code: codeNow(secret, 1) });
    expect(off.status).toBe(204);
    expect((await dbClient.db.select().from(users).where(eq(users.id, "usr_b")))[0]!.lockedUntil).toBeNull();
  });

  it("with the password gate full, changing the password or turning off 2FA answers 429 and counts no try", async () => {
    const secret = generateTotpSecret();
    await seed("usr_a");
    await seed("usr_b", { totpSecret: secret });
    const a = await loginToken("usr_a");
    const b = await loginToken("usr_b", PASSWORD, codeNow(secret));
    const actual = await vi.importActual<typeof import("node:crypto")>("node:crypto");
    const held: Parameters<typeof actual.scrypt>[] = [];
    vi.mocked(crypto.scrypt).mockImplementation(((...args: Parameters<typeof actual.scrypt>) => {
      held.push(args);
    }) as typeof actual.scrypt);
    // 2 run (held inside scrypt) and 16 wait: the gate is full.
    const busy = Array.from({ length: 18 }, () => hashPassword("sentinel-busy-pass"));
    try {
      for (const [token, path, body] of [
        [a, "/v1/me/password", { currentPassword: PASSWORD, newPassword: NEW_PASSWORD }],
        [b, "/v1/me/totp/disable", { password: PASSWORD, code: codeNow(secret, 1) }],
      ] as const) {
        const res = await call(token, "POST", path, body);
        expect(res.status).toBe(429);
        expect(((await res.json()) as { error: { code: string } }).error.code).toBe("RATE_LIMITED");
      }
    } finally {
      vi.mocked(crypto.scrypt).mockImplementation(actual.scrypt);
      for (const args of held) actual.scrypt(...args);
      await Promise.all(busy);
    }
    const rows = await dbClient.db.select().from(users);
    expect(rows.map((r) => [r.id, r.failedLoginCount, r.lockedUntil]).sort()).toEqual([["usr_a", 0, null], ["usr_b", 0, null]]);
  });

  it("wrong codes on disable are capped", async () => {
    const secret = generateTotpSecret();
    await seed("usr_a", { totpSecret: secret });
    const t = await loginToken("usr_a", PASSWORD, codeNow(secret));
    const codes: number[] = [];
    for (let i = 0; i < 6; i++) {
      codes.push((await call(t, "POST", "/v1/me/totp/disable", { password: PASSWORD, code: "000000" })).status);
    }
    expect(codes).toEqual([401, 401, 401, 401, 401, 423]);
    const good = await call(t, "POST", "/v1/me/totp/disable", { password: PASSWORD, code: codeNow(secret, 1) });
    expect(good.status).toBe(423);
  });

  it("wrong codes on enable are capped", async () => {
    await seed("usr_a");
    const a = await loginToken("usr_a");
    await call(a, "POST", "/v1/me/totp/setup");
    const codes: number[] = [];
    for (let i = 0; i < 6; i++) codes.push((await call(a, "POST", "/v1/me/totp/enable", { code: "000000" })).status);
    expect(codes).toEqual([401, 401, 401, 401, 401, 423]);
  });

  it("a reused code on enable is rejected", async () => {
    await seed("usr_a");
    const a = await loginToken("usr_a");
    const { secretBase32 } = ((await (await call(a, "POST", "/v1/me/totp/setup")).json()) as { data: { secretBase32: string } }).data;
    await dbClient.db.update(users).set({ totpLastStep: Math.floor(Date.now() / 30_000) }).where(eq(users.id, "usr_a"));
    const res = await call(a, "POST", "/v1/me/totp/enable", { code: codeNow(secretBase32) });
    expect(res.status).toBe(401);
    expect((await me(a)).totpEnabled).toBe(false);
  });

  async function startSetup(token: string): Promise<string> {
    const res = await call(token, "POST", "/v1/me/totp/setup");
    return ((await res.json()) as { data: { secretBase32: string } }).data.secretBase32;
  }

  it("setup after enable is refused", async () => {
    await seed("usr_a");
    const a = await loginToken("usr_a");
    const secret = await startSetup(a);
    expect((await call(a, "POST", "/v1/me/totp/enable", { code: codeNow(secret) })).status).toBe(204);
    expect((await call(a, "POST", "/v1/me/totp/setup")).status).toBe(400);
  });

  it("an enable with no code or an empty one is a validation error on the field code", async () => {
    await seed("usr_a");
    const a = await loginToken("usr_a");
    await startSetup(a);
    for (const body of [{}, { code: "" }]) {
      const res = await call(a, "POST", "/v1/me/totp/enable", body);
      expect(res.status, JSON.stringify(body)).toBe(400);
      const error = ((await res.json()) as { error: { code: string; details: Array<{ field?: string }> } }).error;
      expect(error.code).toBe("VALIDATION_ERROR");
      expect(error.details[0]?.field).toBe("code");
    }
  });

  /** An enable with a right code that loses the race: another tab switches 2FA on after this request read the account and before it saves. */
  async function enableThatLosesTheRace(token: string, secret: string): Promise<Response> {
    const proto = AccountController.prototype as unknown as { reserveTotp: (...args: unknown[]) => Promise<unknown> };
    const reserve = proto.reserveTotp;
    const lost = vi.spyOn(proto, "reserveTotp").mockImplementationOnce(async function (this: unknown, ...args: unknown[]) {
      await dbClient.db
        .update(users)
        .set({ totpEnabledAt: new Date(), totpLastStep: Math.floor(Date.now() / 30_000) })
        .where(eq(users.id, "usr_a"));
      return reserve.apply(this, args);
    });
    try {
      return await call(token, "POST", "/v1/me/totp/enable", { code: codeNow(secret) });
    } finally {
      lost.mockRestore();
    }
  }

  const userRow = async (id: string) => (await dbClient.db.select().from(users).where(eq(users.id, id)))[0]!;

  it("an enable that loses the race to another tab says two-step verification is already on, not a wrong code", async () => {
    await seed("usr_a");
    const a = await loginToken("usr_a");
    const secret = await startSetup(a);
    const res = await enableThatLosesTheRace(a, secret);
    expect(res.status).toBe(400);
    const error = ((await res.json()) as { error: { code: string; details: unknown[] } }).error;
    expect(error.code).toBe("VALIDATION_ERROR");
    expect(error.details).toEqual([{ message: expect.any(String), reason: "totp_already_enabled" }]);
    // It is not a failed code: no failed enable is recorded for it.
    const audits = await dbClient.db.select().from(auditEvents).where(eq(auditEvents.action, "account.totp.enable"));
    expect(JSON.stringify(audits)).not.toContain("TOTP_INVALID");
    expect((await me(a)).totpEnabled).toBe(true);
  });

  it.each([0, 4])(
    "an enable that loses the race counts no wrong try and leaves the account unlocked, after %i wrong codes",
    async (wrongBefore) => {
      await seed("usr_a");
      const a = await loginToken("usr_a");
      const secret = await startSetup(a);
      await dbClient.db.update(users).set({ totpFailedCount: wrongBefore }).where(eq(users.id, "usr_a"));
      expect((await enableThatLosesTheRace(a, secret)).status).toBe(400);
      // The right code was reserved as a try, the 5th one when 4 were counted: it gives that try back and the lock it set.
      expect(await userRow("usr_a")).toMatchObject({ totpFailedCount: 0, lockedUntil: null });
    },
  );

  it("a right code on the 5th try of an enable leaves the account unlocked", async () => {
    await seed("usr_a");
    const a = await loginToken("usr_a");
    const secret = await startSetup(a);
    await dbClient.db.update(users).set({ totpFailedCount: 4 }).where(eq(users.id, "usr_a"));
    expect((await call(a, "POST", "/v1/me/totp/enable", { code: codeNow(secret) })).status).toBe(204);
    expect(await userRow("usr_a")).toMatchObject({ totpFailedCount: 0, lockedUntil: null });
  });

  it("a right code on an enable keeps a lock set by wrong passwords", async () => {
    await seed("usr_a");
    const a = await loginToken("usr_a");
    const secret = await startSetup(a);
    const lock = new Date(Date.now() + 10 * 60_000);
    await dbClient.db.update(users).set({ lockedUntil: lock, totpFailedCount: 2 }).where(eq(users.id, "usr_a"));
    expect((await call(a, "POST", "/v1/me/totp/enable", { code: codeNow(secret) })).status).toBe(204);
    const row = await userRow("usr_a");
    expect(row.totpFailedCount).toBe(0);
    expect(row.lockedUntil?.getTime()).toBe(lock.getTime());
  });

  it("a right code as the 5th try of an enable leaves a lock set by wrong passwords", async () => {
    await seed("usr_a");
    const a = await loginToken("usr_a");
    const secret = await startSetup(a);
    // The reserve of the 5th try lifts this lock to 15 minutes; the save puts back the one the account had.
    const lock = new Date(Date.now() + 10 * 60_000);
    await dbClient.db.update(users).set({ lockedUntil: lock, totpFailedCount: 4 }).where(eq(users.id, "usr_a"));
    expect((await call(a, "POST", "/v1/me/totp/enable", { code: codeNow(secret) })).status).toBe(204);
    const row = await userRow("usr_a");
    expect(row.totpFailedCount).toBe(0);
    expect(row.lockedUntil?.getTime()).toBe(lock.getTime());
  });

  it("an enable that loses the race as the 5th try leaves a lock set by wrong passwords", async () => {
    await seed("usr_a");
    const a = await loginToken("usr_a");
    const secret = await startSetup(a);
    const lock = new Date(Date.now() + 10 * 60_000);
    await dbClient.db.update(users).set({ lockedUntil: lock, totpFailedCount: 4 }).where(eq(users.id, "usr_a"));
    expect((await enableThatLosesTheRace(a, secret)).status).toBe(400);
    const row = await userRow("usr_a");
    expect(row.totpFailedCount).toBe(0);
    expect(row.lockedUntil?.getTime()).toBe(lock.getTime());
  });

  it("a right code leaves the lock that a parallel 5th wrong code set between its reserve and its save", async () => {
    await seed("usr_a");
    const a = await loginToken("usr_a");
    const secret = await startSetup(a);
    await dbClient.db.update(users).set({ totpFailedCount: 2 }).where(eq(users.id, "usr_a"));
    // pglite runs one statement at a time: the other request's 5th wrong code is written by hand, right after this reserve.
    const lock = new Date(Date.now() + 15 * 60_000);
    const proto = AccountController.prototype as unknown as { reserveTotp: (...args: unknown[]) => Promise<unknown> };
    const reserve = proto.reserveTotp;
    const parallel = vi.spyOn(proto, "reserveTotp").mockImplementationOnce(async function (this: unknown, ...args: unknown[]) {
      const reserved = await reserve.apply(this, args);
      await dbClient.db.update(users).set({ totpFailedCount: 5, lockedUntil: lock }).where(eq(users.id, "usr_a"));
      return reserved;
    });
    try {
      expect((await call(a, "POST", "/v1/me/totp/enable", { code: codeNow(secret) })).status).toBe(204);
    } finally {
      parallel.mockRestore();
    }
    const row = await userRow("usr_a");
    expect(row.totpFailedCount).toBe(0);
    expect(row.lockedUntil?.getTime()).toBe(lock.getTime());
  });

  it("a right code as the 5th try leaves a password lock that started after the account was read and before the reserve", async () => {
    await seed("usr_a");
    const a = await loginToken("usr_a");
    const secret = await startSetup(a);
    await dbClient.db.update(users).set({ totpFailedCount: 4 }).where(eq(users.id, "usr_a"));
    // The 5th wrong password of another request lands after this request read the account (no lock then) and before its reserve.
    const lock = new Date(Date.now() + 10 * 60_000);
    const proto = AccountController.prototype as unknown as { reserveTotp: (...args: unknown[]) => Promise<unknown> };
    const reserve = proto.reserveTotp;
    const parallel = vi.spyOn(proto, "reserveTotp").mockImplementationOnce(async function (this: unknown, ...args: unknown[]) {
      await dbClient.db.update(users).set({ lockedUntil: lock }).where(eq(users.id, "usr_a"));
      return reserve.apply(this, args);
    });
    try {
      expect((await call(a, "POST", "/v1/me/totp/enable", { code: codeNow(secret) })).status).toBe(204);
    } finally {
      parallel.mockRestore();
    }
    const row = await userRow("usr_a");
    expect(row.totpFailedCount).toBe(0);
    expect(row.lockedUntil?.getTime()).toBe(lock.getTime());
  });

  it("concurrent setup and enable never leave 2FA enabled with an unconfirmed secret", async () => {
    await seed("usr_a");
    const a = await loginToken("usr_a");
    const secret = await startSetup(a);
    const [en, setup] = await Promise.all([
      call(a, "POST", "/v1/me/totp/enable", { code: codeNow(secret) }),
      call(a, "POST", "/v1/me/totp/setup"),
    ]);
    const [row] = await dbClient.db.select().from(users).where(eq(users.id, "usr_a"));
    if (en.status === 204) {
      expect(setup.status).toBe(400);
      expect(row!.totpEnabledAt).not.toBeNull();
      // The enabled secret is the one the user confirmed.
      const stored = decryptSecretAesGcm({
        ciphertextBase64: row!.totpCiphertextBase64!,
        ivBase64: row!.totpIvBase64!,
        authTagBase64: row!.totpAuthTagBase64!,
        masterKey: MASTER_KEY,
        organizationId: "platform",
        siteId: null,
        secretKey: "totp:usr_a",
      });
      expect(stored).toBe(secret);
    } else {
      // Setup rotated the pending secret first, so the old code is legitimately refused.
      expect(en.status).toBe(401);
      expect(setup.status).toBe(200);
      expect(row!.totpEnabledAt).toBeNull();
    }
  });
});
