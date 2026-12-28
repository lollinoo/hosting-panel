import { type ImpersonationDto } from "@hosting-panel/contracts";
import {
  DEMO_INFRA_TOTP_SECRET,
  auditEvents,
  customerImpersonations,
  eq,
  memberships,
  organizations,
  users,
  userSessions,
} from "@hosting-panel/database";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { ImpersonationService } from "../src/auth/impersonation.service.js";
import { totpCodeAt } from "../src/auth/totp.js";
import { createControlPlaneApp, type ControlPlaneAppHandle } from "../src/index.js";

const path = "/v1/admin/impersonation";
const operator = "usr_infra";
const target = { userId: "usr_elena", organizationId: "org_acme", reason: "setup" };
const totp = () => totpCodeAt(DEMO_INFRA_TOTP_SECRET, Math.floor(Date.now() / 30_000));

describe("customer impersonation lifecycle", () => {
  let app: ControlPlaneAppHandle;
  let admin: string;
  let customer: string;
  let service: ImpersonationService;
  const token = async (subject: string, expiresInSeconds?: number) =>
    (await app.oidc.issueToken({ subject, email: `${subject}@example.test`, displayName: subject, expiresInSeconds })).accessToken;
  const call = (method: string, url: string, as: string, body?: unknown) =>
    fetch(`${app.baseUrl!}${url}`, {
      method,
      headers: { Authorization: `Bearer ${as}`, ...(body ? { "Content-Type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
  const start = (fields: object = {}, as = admin) => call("POST", path, as, { ...target, code: totp(), ...fields });
  const close = (id: string, as = admin) => call("DELETE", `${path}/${id}`, as);
  const me = (as: string) => call("GET", "/v1/me", as);
  const logout = (as: string) => call("POST", "/v1/auth/revoke", as);
  async function opened(response: Response) {
    const body = await response.text();
    expect(response.status, response.status !== 201 ? body : "").toBe(201);
    return (JSON.parse(body) as { data: { accessToken: string; visit: ImpersonationDto } }).data;
  }
  async function events(id: string) {
    const all = await app.dbClient.db.select().from(auditEvents);
    return all.filter((row) => (row.details as { impersonationId?: string }).impersonationId === id);
  }

  beforeAll(async () => {
    app = await createControlPlaneApp({ seedPhase1: true, listen: true, port: 0, host: "127.0.0.1" });
    service = app.nestApp.get(ImpersonationService);
    customer = await token(target.userId);
  });
  beforeEach(async () => {
    const db = app.dbClient.db;
    await db.delete(customerImpersonations);
    await db.update(users).set({
      totpLastStep: null, totpFailedCount: 0, lockedUntil: null, platformRole: "infrastructure_admin",
    }).where(eq(users.id, operator));
    await db.update(users).set({
      userStatus: "active", lockedUntil: null, mustChangePassword: false, platformRole: null,
    }).where(eq(users.id, target.userId));
    await db.update(memberships).set({ status: "active" }).where(eq(memberships.id, "mem_elena_acme"));
    await db.update(organizations).set({ status: "active", deletedAt: null }).where(eq(organizations.id, target.organizationId));
    admin = await token(operator);
  });
  afterAll(async () => { await app.close(); });

  it("binds a distinct non-renewable token to the exact user and visit and closes it from the customer tab", async () => {
    await app.dbClient.db.update(users).set({ mustChangePassword: true }).where(eq(users.id, target.userId));
    const code = totp();
    const { visit, accessToken } = await opened(await start({ code, note: `Install site ${code} Bearer abc.xyz` }));
    const claims = await app.oidc.verifyAuthorizationHeader(`Bearer ${accessToken}`);
    expect(claims).toMatchObject({ subject: target.userId, rawPayload: { impersonationId: visit.id } });
    expect(claims.jti).not.toBe(visit.id);
    expect(claims.audience).not.toBe(app.oidc.audience);
    expect(Date.parse(visit.expiresAt)).toBeLessThanOrEqual(Date.now() + 3_600_000);
    expect(Date.parse(visit.expiresAt)).toBeGreaterThan(Date.now() + 3_580_000);
    expect(await (await call("GET", path, admin)).json()).toEqual({ data: visit });
    expect((await me(accessToken)).status).toBe(200);
    expect((await start({}, accessToken)).status).toBe(403);
    expect((await logout(accessToken)).status).toBe(200);
    expect((await me(accessToken)).status).toBe(401);
    expect((await me(customer)).status).toBe(200);
    expect((await me(admin)).status).toBe(200);
    expect(await (await call("GET", path, admin)).json()).toEqual({ data: null });
    expect((await start({ code })).status).toBe(401);
    const rows = await events(visit.id);
    for (const event of ["open", "close"]) {
      expect(rows.find((r) => r.action === `admin.impersonation.${event}`)).toMatchObject({
        actorId: operator, organizationId: target.organizationId, targetId: target.userId,
        details: { impersonatedUserId: target.userId, reason: target.reason },
      });
    }
    const note = (rows.find((r) => r.action === "admin.impersonation.open")!.details as { note: string }).note;
    expect(note).toBe("Install site [REDACTED] Bearer [REDACTED]");
    for (const secret of [accessToken, claims.jti, DEMO_INFRA_TOTP_SECRET]) expect(JSON.stringify(rows)).not.toContain(secret);
  });

  it("omits credentials in notes and keeps personal data out of delegated tokens", async () => {
    const { visit, accessToken } = await opened(await start({ note: "password=EXAMPLE_ONLY api_key=FAKE_VALUE --password=EXAMPLE_ONLY" }));
    const rows = await events(visit.id);
    expect(rows.find((row) => row.action === "admin.impersonation.open")?.details).toMatchObject({ note: "[REDACTED]" });
    const claims = await app.oidc.verifyAuthorizationHeader(`Bearer ${accessToken}`);
    expect(claims.email).toBeUndefined();
    expect(claims.displayName).toBeUndefined();
  });

  it("rejects a second token bound to the same public ID and leaves the original visit live", async () => {
    const { visit, accessToken } = await opened(await start());
    const other = await app.oidc.issueToken({
      impersonationId: visit.id, subject: visit.userId, email: visit.email, displayName: visit.name,
    });
    expect((await me(other.accessToken)).status).toBe(401);
    expect((await me(accessToken)).status).toBe(200);
    expect((await close(visit.id)).status).toBe(204);
  });

  it("limits the customer to the selected membership and records reads and denials against the real operator", async () => {
    const { visit, accessToken } = await opened(await start());
    const profile = (await (await me(accessToken)).json()).data;
    expect(profile.user.id).toBe(target.userId);
    expect(profile.memberships.map((m: { organizationId: string }) => m.organizationId)).toEqual([target.organizationId]);
    expect(profile.globalRoles).toEqual([]);
    expect(profile.supportAccess).toBeUndefined();
    const members = "/v1/organizations/org_acme/members";
    expect((await call("GET", members + "?unused=private-query", accessToken)).status).toBe(200);
    expect((await call("GET", "/v1/organizations/org_beta/members", accessToken)).status).toBe(404);
    expect((await call("GET", "/v1/organizations/org_beta/members", customer)).status).toBe(200);
    for (const [method, endpoint] of [
      ["GET", "/v1/organizations/org_acme/notifications"], ["POST", "/v1/organizations/org_acme/notifications/channels/email/test"],
      ["GET", "/v1/admin/users"], ["POST", "/v1/me/totp/setup"], ["PATCH", "/v1/me/locale"],
      ["POST", "/v1/me/password"], ["POST", "/v1/me/totp/disable"], ["POST", "/v1/me/totp/enable"],
      ["PATCH", "/v1/me/profile"], ["PATCH", "/v1/organizations/org_acme/name"],
      ["POST", "/v1/me/email-change"], ["GET", "/v1/me/email-change"],
      ["GET", "/v1/me/change-requests"], ["POST", "/v1/me/change-requests"],
      ["POST", "/v1/me/change-requests/id/cancel"], ["GET", "/v1/admin/change-requests"],
      ["GET", "/v1/admin/change-requests/count"], ["POST", "/v1/admin/change-requests/id/decision"],
    ] as const) {
      expect((await call(method, endpoint, accessToken, method === "GET" ? undefined : { password: "private-body" })).status, endpoint).toBe(403);
    }
    const rows = await events(visit.id);
    expect(rows).toContainEqual(expect.objectContaining({
      action: "admin.impersonation.read", actorId: operator, organizationId: target.organizationId,
      details: expect.objectContaining({ impersonatedUserId: target.userId, outcome: "succeeded", statusCode: 200 }),
    }));
    expect(rows).toContainEqual(expect.objectContaining({
      action: "admin.impersonation.request", actorId: operator,
      details: expect.objectContaining({ impersonatedUserId: target.userId, outcome: "denied", statusCode: 403 }),
    }));
    expect(JSON.stringify(rows)).not.toMatch(/private-query|private-body/);
    const db = app.dbClient.db;
    await db.update(organizations).set({ status: "suspended" }).where(eq(organizations.id, target.organizationId));
    expect((await call("GET", members, accessToken)).status).toBe(200);
    const write = await call("POST", "/v1/organizations/org_acme/managed-sites", accessToken, {});
    expect(write.status).toBe(403);
    expect((await write.json()).error.code).toBe("ORGANIZATION_SUSPENDED");
  });

  it("does not grant an owner's rights when the same person is a collaborator elsewhere", async () => {
    const { accessToken } = await opened(await start({ organizationId: "org_beta" }));
    expect((await call("GET", "/v1/organizations/org_acme/managed-sites", accessToken)).status).toBe(404);
    expect((await call("GET", "/v1/organizations/org_beta/managed-sites", accessToken)).status).toBe(403);
    expect((await call("GET", "/v1/organizations/org_acme/managed-sites", customer)).status).toBe(200);
  });

  it("admits only one of two concurrent opens, even from different administrator sessions", async () => {
    const other = await token(operator);
    const both = await Promise.all([start(), start({}, other)]);
    expect(both.map((r) => r.status).sort()).toEqual([201, 409]);
    const { visit, accessToken } = await opened(both.find((r) => r.status === 201)!);
    const db = app.dbClient.db;
    await db.insert(users).values({ id: "usr_another", email: "other@example.test", name: "Other", platformRole: "infrastructure_admin" });
    await close(visit.id, await token("usr_another"));
    await close(`imp_${"0".repeat(32)}`);
    expect((await me(accessToken)).status).toBe(200);
    for (const response of await Promise.all([close(visit.id), close(visit.id, other)])) expect(response.status).toBe(204);
    expect((await me(accessToken)).status).toBe(401);
    expect((await events(visit.id)).filter((r) => r.action === "admin.impersonation.close")).toHaveLength(1);
  });

  it("does not grant a visit to a different customer or organization, a locked or disabled user, or an administrator", async () => {
    for (const fields of [{ reason: "" }, { code: undefined }, { userId: "usr_\0" }, { note: "x".repeat(301) }]) {
      expect((await start(fields)).status).toBe(400);
    }
    const denied = await app.dbClient.db.select().from(auditEvents).where(eq(auditEvents.action, "admin.impersonation.denied"));
    expect(denied.filter((r) => r.targetId === target.userId && (r.details as { denial: string }).denial === "VALIDATION_ERROR")).toHaveLength(2);
    for (const fields of [{ userId: "usr_giulia" }, { organizationId: "org_gamma" }, { organizationId: "org_missing" }]) {
      expect((await start(fields)).status).toBe(404);
    }
    const db = app.dbClient.db;
    for (const changes of [{ userStatus: "disabled" }, { userStatus: "active", lockedUntil: new Date(Date.now() + 60_000) },
      { lockedUntil: null, platformRole: "infrastructure_admin" as const }]) {
      await db.update(users).set(changes).where(eq(users.id, target.userId));
      expect((await start()).status).toBe(404);
    }
    expect(await db.select().from(customerImpersonations)).toHaveLength(0);
  });

  it("spends each wrong code attempt and persists a lock after five", async () => {
    const step = Math.floor(Date.now() / 30_000);
    const valid = [-1, 0, 1, 2].map((delta) => totpCodeAt(DEMO_INFRA_TOTP_SECRET, step + delta));
    const code = ["000000", "111111", "222222", "333333", "444444"].find((value) => !valid.includes(value))!;
    for (let n = 0; n < 5; n++) expect((await start({ code })).status).toBe(401);
    expect((await start()).status).toBe(423);
    const denied = await app.dbClient.db.select().from(auditEvents).where(eq(auditEvents.action, "admin.impersonation.denied"));
    expect(denied.find((r) => (r.details as { denial: string }).denial === "ACCOUNT_LOCKED")).toMatchObject({
      actorId: operator, organizationId: target.organizationId,
      details: { outcome: "denied", denial: "ACCOUNT_LOCKED", reason: target.reason, impersonatedUserId: target.userId },
    });
  });

  it("ends only the visit of the session that logged out and caps it to its parent's lifetime", async () => {
    const parent = await token(operator, 120);
    const { accessToken, visit } = await opened(await start({}, parent));
    expect(Date.parse(visit.expiresAt)).toBeLessThanOrEqual(Date.now() + 120_000);
    expect((await logout(admin)).status).toBe(200);
    expect((await me(accessToken)).status).toBe(200);
    expect((await logout(parent)).status).toBe(200);
    expect((await me(accessToken)).status).toBe(401);
    expect((await events(visit.id)).filter((r) => r.action === "admin.impersonation.revoke")).toHaveLength(1);
  });

  it.each(["role", "membership", "session", "disabled", "lock", "archived", "deleted"])("revokes on %s loss before another customer request", async (cause) => {
    const db = app.dbClient.db;
    const { accessToken, visit } = await opened(await start());
    if (cause === "role") await db.update(users).set({ platformRole: null }).where(eq(users.id, operator));
    if (cause === "membership") await db.update(memberships).set({ status: "revoked" }).where(eq(memberships.id, "mem_elena_acme"));
    if (cause === "session") {
      const session = await app.oidc.verifyAuthorizationHeader(`Bearer ${admin}`);
      await db.update(userSessions).set({ revokedAt: new Date() }).where(eq(userSessions.id, session.jti));
    }
    if (cause === "disabled") await db.update(users).set({ userStatus: "disabled" }).where(eq(users.id, target.userId));
    if (cause === "lock") await db.update(users).set({ lockedUntil: new Date(Date.now() + 60_000) }).where(eq(users.id, target.userId));
    if (cause === "archived") await db.update(organizations).set({ status: "archived" }).where(eq(organizations.id, target.organizationId));
    if (cause === "deleted") await db.update(organizations).set({ deletedAt: new Date() }).where(eq(organizations.id, target.organizationId));
    expect((await me(accessToken)).status).toBe(401);
    expect((await events(visit.id)).filter((r) => r.action === "admin.impersonation.revoke")).toHaveLength(1);
    expect(await db.select().from(customerImpersonations)).toHaveLength(0);
  });

  it("allows a commercially suspended customer and audits expiration exactly once without an incoming request", async () => {
    const { visit, accessToken } = await opened(await start({ userId: "usr_giulia", organizationId: "org_gamma" }));
    const now = new Date(visit.expiresAt);
    await Promise.all([service.sweepOnce(now), service.sweepOnce(now)]);
    expect((await me(accessToken)).status).toBe(401);
    expect((await events(visit.id)).filter((r) => r.action === "admin.impersonation.expire")).toHaveLength(1);
  });
});
