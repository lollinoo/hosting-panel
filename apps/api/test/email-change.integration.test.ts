import {
  auditEvents, changeRequests, createDatabaseClient, createPasswordResetToken, emailChanges, eq, passwordResetTokens, users,
  type DatabaseClient,
} from "@hosting-panel/database";
import { InMemoryDockerSimulatorAdapter } from "@hosting-panel/docker-executor";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createControlPlaneApp, type ControlPlaneAppHandle } from "../src/index.js";
import { PasswordResetService } from "../src/auth/password-reset.service.js";
import { totpCodeAt } from "../src/auth/totp.js";
import { createServerAdmin, resetUserPassword, setupInstallation } from "../src/cli/accounts.js";
import { skipPasswordChange } from "./fixtures/password-change.js";

const key = Buffer.alloc(32, 7);
const original = "owner@example.test";
const updated = "new@example.test";
const password = "test administrator password";
const path = "/v1/me/email-change";
const mine = "/v1/me/change-requests";
const queue = "/v1/admin/change-requests";
const proposal = { field: "email", value: updated, reason: "Replace retired mailbox" };
const code = (secret: string) => totpCodeAt(secret, Math.floor(Date.now() / 30_000));
const adminPath = (id: string) => `/v1/admin/users/${id}/email-change`;

describe("changing the sign-in address", () => {
  let db: DatabaseClient;
  let app: ControlPlaneAppHandle;
  let sim: InMemoryDockerSimulatorAdapter;
  let admin: string, adminId: string, secret: string, owner: string, ownerId: string, ownerPassword: string;

  async function call(url: string, auth?: string, body?: object, method = body ? "POST" : "GET") {
    const res = await fetch(app.baseUrl + url, {
      method,
      headers: { ...(body && { "Content-Type": "application/json" }), ...(auth && { Authorization: `Bearer ${auth}` }) },
      body: JSON.stringify(body),
    });
    const text = await res.text();
    return { status: res.status, data: text ? JSON.parse(text).data : null, error: text ? JSON.parse(text).error : null };
  }

  async function relay() {
    expect((await call("/v1/admin/mail-relay", admin, {
      host: "smtp.example.test", port: 587, username: "relay", password, senderDomain: "mail.example.test",
    }, "PATCH")).status).toBe(200);
    await app.mailRelay.ensureApplied();
  }

  const confirm = (token: string) => call("/v1/auth/email-change/confirm", undefined, { token });
  const tokenAt = (index: number) => sim.emailChangeMails[index]!.link.split("#")[1]!;
  const request = () => call(mine, owner, { ...proposal, password: ownerPassword });
  const approve = (id: string, totp?: string) => call(`${queue}/${id}/decision`, admin, { decision: "approve", code: totp });
  const session = async (id: string, email: string) => (await app.oidc.issueToken({ subject: id, email, displayName: "User" })).accessToken;
  const account = async (id: string) => (await db.db.select().from(users).where(eq(users.id, id)))[0]!;

  beforeEach(async () => {
    db = createDatabaseClient({ mode: "pglite" });
    await db.migrate();
    await setupInstallation(db.db, { installationName: "Test", hostHostname: "panel.example.test", hostIpv4: "10.0.0.1" });
    const operator = await createServerAdmin(db.db, key, { email: "admin@example.test", name: "Admin", password });
    adminId = operator.userId;
    secret = operator.totpSecretBase32;
    sim = new InMemoryDockerSimulatorAdapter();
    app = await createControlPlaneApp({
      listen: true, host: "127.0.0.1", port: 0, databaseClient: db, secretsMasterKey: key,
      runtimeBackend: "local-simulator", dockerExecutor: sim, autoProcessOutbox: false,
      outboxPollIntervalMs: null, driftReconcileIntervalMs: null, domainReconcileIntervalMs: null,
      mailRelayRetryIntervalMs: null, recoverUnknownOnStart: false,
    });
    admin = await session(operator.userId, "admin@example.test");
    const { data } = await call("/v1/admin/customer-account", admin, {
      organizationName: "Acme", ownerEmail: original, ownerName: "Owner",
    });
    ownerId = data.userId;
    ownerPassword = data.temporaryPassword;
    await skipPasswordChange(db.db, original);
    owner = await session(ownerId, original);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await app.close();
    await db.close();
  });

  it("requires both inboxes before review and only retires sessions and reset links on administrator approval", async () => {
    await relay();
    const before = await account(ownerId);
    const second = await session(ownerId, original);
    await app.nestApp.get(PasswordResetService).deliver(original);
    expect((await call(path, owner, { email: updated, password: ownerPassword })).status).toBe(403);
    expect((await call(mine, owner, { ...proposal, password: "wrong" })).status).toBe(401);
    expect((await request()).status).toBe(204);
    expect((await request()).status).toBe(409);
    const [review] = (await call(mine, owner)).data;
    expect(review).toMatchObject({ status: "verifying", previousValue: original, value: updated, verifiedAt: null });
    expect((await call(queue, admin)).data).toEqual([]);
    expect((await call(queue + "/count", admin)).data).toEqual({ count: 0 });
    const pending = (await call(path, owner)).data;
    expect(pending).toMatchObject({ email: updated, needsCurrent: true, needsNew: true, needsApproval: false });
    expect(Date.parse(pending.expiresAt) - Date.now()).toBeGreaterThan(29 * 60_000);
    expect(sim.emailChangeMails.map((m) => m.to)).toEqual([original, updated]);
    expect(sim.emailChangeMails[0]!.link).toMatch(/^https:\/\/panel\.example\.test\/confirm-email#/);
    const tokens = [tokenAt(0), tokenAt(1)];
    const stored = JSON.stringify(await db.db.select().from(emailChanges));
    for (const token of tokens) expect(stored).not.toContain(token);
    expect((await confirm(tokenAt(1))).data.completed).toBe(false);
    expect((await confirm(tokenAt(1))).status).toBe(400);
    expect((await account(ownerId)).email).toBe(original);
    expect((await call(path, owner)).data).toMatchObject({ needsCurrent: true, needsNew: false });
    expect(sim.accountNotices).toEqual([]);
    expect((await approve(review.id, code(secret))).status).toBe(409);
    const results = await Promise.all([confirm(tokenAt(0)), confirm(tokenAt(0))]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 400]);
    expect(results.find((r) => r.status === 200)?.data).toEqual({ completed: false, awaitingReview: true });
    expect((await call(path, owner)).data).toBeNull();
    expect((await call("/v1/me", second)).status).toBe(200);
    expect((await db.db.select().from(passwordResetTokens))[0]!.usedAt).toBeNull();
    expect((await account(ownerId)).email).toBe(original);
    const [ready] = (await call(queue, admin)).data;
    expect(ready).toMatchObject({ id: review.id, status: "pending", verifiedAt: expect.any(String) });
    expect(Date.parse(ready.expiresAt) - Date.parse(ready.verifiedAt)).toBe(7 * 86_400_000);
    await app.mailRelay.idle();
    expect(sim.accountNotices.map((mail) => mail.to)).toEqual(["admin@example.test"]);
    expect((await approve(review.id)).error.code).toBe("TOTP_INVALID");
    const fresh = totpCodeAt(secret, Math.floor(Date.now() / 30_000) + 1);
    expect((await approve(review.id, fresh)).status).toBe(204);
    expect(await account(ownerId)).toMatchObject({ email: updated, passwordHash: before.passwordHash, totpEnabledAt: null });
    await app.mailRelay.idle();
    expect(sim.accountNotices.map((mail) => mail.to)).toEqual(expect.arrayContaining([original, updated]));
    for (const auth of [owner, second]) expect((await call("/v1/me", auth)).status).toBe(401);
    expect((await db.db.select().from(passwordResetTokens))[0]!.usedAt).toBeTruthy();
    expect(await createPasswordResetToken(db.db, { userId: ownerId, email: original, tokenHash: "late" })).toBe(false);
    expect((await call("/v1/auth/login", undefined, { email: original, password: ownerPassword })).status).toBe(401);
    expect((await call("/v1/auth/login", undefined, { email: updated, password: ownerPassword })).data.status).toBe("ok");
    const events = (await db.db.select().from(auditEvents)).filter((row) => row.targetType === "change_request" || row.action.includes("email"));
    expect(events).toContainEqual(expect.objectContaining({
      actorId: adminId, targetId: ownerId,
      details: expect.objectContaining({ changedFields: ["email"] }),
    }));
    for (const text of [original, updated, ...tokens, ownerPassword, proposal.reason]) expect(JSON.stringify(events)).not.toContain(text);
  });

  it("allows only an administrator with a fresh code and matching entries to correct a disabled customer without SMTP", async () => {
    expect((await request()).status).toBe(503);
    expect((await call(path, owner)).data).toBeNull();
    const url = adminPath(ownerId);
    const step = Math.floor(Date.now() / 30_000);
    const input = { email: updated, confirmEmail: updated, code: totpCodeAt(secret, step + 1) };
    expect((await call(url, owner, input)).status).toBe(403);
    expect((await call(url, admin, { ...input, code: "bad" })).status).toBe(400);
    expect((await call(url, admin, { ...input, code: totpCodeAt(secret, step), confirmEmail: original })).status).toBe(400);
    await db.db.update(users).set({ userStatus: "disabled" }).where(eq(users.id, ownerId));
    vi.spyOn(app.mailRelay, "panelUrl").mockRejectedValueOnce(new Error("host unavailable"));
    expect((await call(url, admin, input)).status).toBe(204);
    expect(await account(ownerId)).toMatchObject({ email: updated, userStatus: "disabled" });
    expect((await call(url, admin, { ...input, email: original, confirmEmail: original })).error.code).toBe("TOTP_INVALID");
    expect(sim.emailChangeMails).toHaveLength(0);
  });

  it("rejects admin proposals offline, for oneself and for disabled administrators", async () => {
    const other = await createServerAdmin(db.db, key, { email: "other@example.test", name: "Other", password });
    const [actor] = await db.db.select().from(users).where(eq(users.email, "admin@example.test"));
    const step = Math.floor(Date.now() / 30_000);
    const input = { email: updated, code: totpCodeAt(secret, step) };
    expect((await call(adminPath(actor!.id), admin, input)).status).toBe(403);
    const url = adminPath(other.userId);
    expect((await call(url, admin, input)).status).toBe(503);
    await relay();
    await db.db.update(users).set({ userStatus: "disabled" }).where(eq(users.id, other.userId));
    const result = await call(url, admin, { email: updated, code: totpCodeAt(secret, step + 1) });
    expect(result.error.details[0].reason).toBe("email_disabled");
    expect(await db.db.select().from(emailChanges)).toHaveLength(0);
    expect(sim.emailChangeMails).toHaveLength(0);
  });

  it("requires a fresh code from each administrator, followed by proof of the new address", async () => {
    await relay();
    const other = await createServerAdmin(db.db, key, { email: "other@example.test", name: "Other", password });
    const auth = await session(other.userId, "other@example.test");
    expect((await call(adminPath(other.userId), admin, { email: updated, code: code(secret) })).status).toBe(204);
    expect(sim.emailChangeMails[0]).toMatchObject({ kind: "email_approval", to: "other@example.test" });
    const pending = (await call(path, auth)).data;
    expect(pending.needsApproval).toBe(true);
    expect((await call(path + "/resend", auth, { id: pending.id })).status).toBe(400);
    expect((await call(path + "/cancel", owner, { id: pending.id })).status).toBe(400);
    expect((await call(path + "/approve", auth, { id: pending.id, code: code(other.totpSecretBase32) })).status).toBe(204);
    expect((await account(other.userId)).email).toBe("other@example.test");
    expect(sim.emailChangeMails[1]).toMatchObject({ kind: "email_confirmation", to: updated });
    expect((await confirm(tokenAt(1))).data.completed).toBe(true);
    expect(await account(other.userId)).toMatchObject({ email: updated, totpEnabledAt: expect.any(Date) });
    expect((await call(path, auth)).status).toBe(401);
    expect((await call(path, admin)).status).toBe(200);
  });

  it("rejects password substitution for TOTP and requires only the new mailbox for a personal change with TOTP", async () => {
    await relay();
    expect((await call(path, admin, { email: updated, password })).error.code).toBe("TOTP_INVALID");
    expect((await call(path, admin, { email: updated, code: code(secret) })).status).toBe(204);
    expect(sim.emailChangeMails.map((m) => m.to)).toEqual([updated]);
    expect((await confirm(tokenAt(0))).data.completed).toBe(true);
    expect((await call(path, admin)).status).toBe(401);
  });

  it("rotates links on resend, scopes cancellation, bounds sends and refuses expired requests", async () => {
    await relay();
    await request();
    const { id } = (await call(path, owner)).data;
    expect((await call(path + "/resend", owner, { id })).status).toBe(204);
    expect((await confirm(tokenAt(0))).status).toBe(400);
    expect((await call(path + "/cancel", owner, { id })).status).toBe(400);
    const latest = (await call(path, owner)).data;
    expect((await call(path + "/cancel", owner, { id: latest.id })).status).toBe(204);
    expect((await confirm(tokenAt(2))).status).toBe(400);
    expect((await call(mine, owner)).data[0].status).toBe("cancelled");
    expect((await request()).status).toBe(204);
    const current = (await call(path, owner)).data;
    expect((await call(path + "/resend", owner, { id: current.id })).status).toBe(429);
    await db.db.update(emailChanges).set({ expiresAt: new Date(0) });
    await db.db.update(changeRequests).set({ expiresAt: new Date(0) }).where(eq(changeRequests.status, "verifying"));
    expect((await confirm(tokenAt(4))).status).toBe(400);
    expect((await call(path, owner)).data).toBeNull();
    expect((await call(mine, owner)).data[0].status).toBe("expired");
  });

  it("rejects password substitution and replay with TOTP and requires only the new mailbox before review", async () => {
    await relay();
    const { secretBase32 } = (await call("/v1/me/totp/setup", owner, {})).data;
    const step = Math.floor(Date.now() / 30_000);
    expect((await call("/v1/me/totp/enable", owner, { code: totpCodeAt(secretBase32, step) })).status).toBe(204);
    expect((await request()).error.code).toBe("TOTP_INVALID");
    const proof = { code: totpCodeAt(secretBase32, step + 1) };
    expect((await call(mine, owner, { ...proposal, ...proof })).status).toBe(204);
    expect((await call(mine, owner, { ...proposal, field: "name", value: "Sample", ...proof })).error.code).toBe("TOTP_INVALID");
    expect(sim.emailChangeMails.map((m) => m.to)).toEqual([updated]);
    expect((await confirm(tokenAt(0))).data).toEqual({ completed: false, awaitingReview: true });
    const [{ id }] = (await call(queue, admin)).data;
    await resetUserPassword(db.db, { email: original });
    expect((await call(queue, admin)).data[0]).toMatchObject({ id, status: "superseded" });
    expect((await approve(id, code(secret))).status).toBe(409);
    expect((await account(ownerId)).email).toBe(original);
  });

  it("rejects addresses taken after verification and a previously used administrator code", async () => {
    await relay();
    await request();
    await confirm(tokenAt(0));
    await confirm(tokenAt(1));
    const [{ id }] = (await call(queue, admin)).data;
    const step = Math.floor(Date.now() / 30_000);
    const used = totpCodeAt(secret, step);
    expect((await call(path, admin, { email: "admin-new@example.test", code: used })).status).toBe(204);
    expect((await approve(id, used)).error.code).toBe("TOTP_INVALID");
    await db.db.insert(users).values({ id: "taken", email: updated.toUpperCase(), name: "Taken" });
    expect((await approve(id, totpCodeAt(secret, step + 1))).error.details[0].reason).toBe("email_taken");
    expect((await account(ownerId)).email).toBe(original);
  });

  it("withdraws verification from history and invalidates outstanding links", async () => {
    await relay();
    await request();
    const [{ id }] = (await call(mine, owner)).data;
    expect((await call(`${mine}/${id}/cancel`, owner, {})).status).toBe(204);
    expect((await call(path, owner)).data).toBeNull();
    expect((await confirm(tokenAt(0))).status).toBe(400);
    expect((await confirm(tokenAt(1))).status).toBe(400);
    expect((await call(mine, owner)).data[0].status).toBe("cancelled");
  });

  it("guards against address reuse, incomplete delivery and later credential recovery", async () => {
    await relay();
    vi.spyOn(sim, "sendPanelMail").mockResolvedValueOnce({ outcome: "failed" });
    expect((await request()).status).toBe(503);
    expect((await call(path, owner)).data).toBeNull();
    expect((await request()).status).toBe(204);
    await db.db.insert(users).values({ id: "removed", email: updated.toUpperCase(), name: "Removed", userStatus: "disabled" });
    expect((await confirm(tokenAt(0))).data.completed).toBe(false);
    expect((await confirm(tokenAt(1))).error.details[0].reason).toBe("email_taken");
    expect((await request()).error.details[0].reason).toBe("email_taken");
    expect((await account(ownerId)).email).toBe(original);
    await resetUserPassword(db.db, { email: original });
    expect(await db.db.select().from(emailChanges)).toHaveLength(0);
  });
});
