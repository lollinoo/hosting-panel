import { PLATFORM_OPS_ORG_ID, type AdminUserDto, type MeDto } from "@hosting-panel/contracts";
import {
  DEMO_INFRA_TOTP_SECRET, auditEvents, eq, membershipRoles, memberships, organizations, supportAccessGrants, users,
} from "@hosting-panel/database";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { AuthzContextService } from "../src/auth/authz-context.service.js";
import { totpCodeAt } from "../src/auth/totp.js";
import { createControlPlaneApp, type ControlPlaneAppHandle } from "../src/index.js";

const own = "/v1/me/profile";
const profile = (id: string) => `/v1/admin/users/${id}/profile`;
const customer = "/v1/organizations/org_acme/name";
const organization = (id: string) => `/v1/admin/organizations/${id}/name`;
const edit = { name: "Rosa", locale: "en" };

describe("profile and organization updates", () => {
  let app: ControlPlaneAppHandle;
  let admin: string, owner: string, collaborator: string;
  const token = async (subject: string) =>
    (await app.oidc.issueToken({ subject, email: `${subject}@example.test`, displayName: subject })).accessToken;
  const call = (as: string, path: string, body?: unknown, method = body ? "PATCH" : "GET") =>
    fetch(`${app.baseUrl!}${path}`, {
      method,
      headers: { Authorization: `Bearer ${as}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  const account = async (id: string) => (await app.dbClient.db.select().from(users).where(eq(users.id, id)))[0]!;
  const acme = async () => (await app.dbClient.db.select().from(organizations).where(eq(organizations.id, "org_acme")))[0]!;
  const audits = (action: string) => app.dbClient.db.select().from(auditEvents).where(eq(auditEvents.action, action));

  beforeAll(async () => {
    app = await createControlPlaneApp({ seedPhase1: true, listen: true, port: 0, host: "127.0.0.1" });
    admin = await token("usr_infra");
    owner = await token("usr_elena");
    collaborator = await token("usr_marco");
  });
  afterAll(async () => { await app.close(); });

  it("lets administrators edit their own name and language without changing credentials or the session", async () => {
    const before = await account("usr_infra");
    expect((await call(admin, own, { name: "  José  ", locale: "en" })).status).toBe(204);
    expect((await call(admin, own, { name: "José" })).status).toBe(204);
    expect(await account(before.id)).toEqual({ ...before, name: "José", locale: "en", updatedAt: expect.any(Date) });
    const me = (await (await call(admin, "/v1/me")).json() as { data: MeDto }).data;
    expect(me.user).toMatchObject({ id: before.id, email: before.email, name: "José", locale: "en" });
    const rows = await audits("account.profile.update");
    expect(rows.filter((r) => r.targetId === before.id)).toEqual([expect.objectContaining({
      actorId: before.id, details: { outcome: "succeeded", requestId: expect.any(String), changedFields: ["name", "locale"] },
    })]);
    expect((await call(admin, own, { name: "A".repeat(200) })).status).toBe(204);
  });

  it("preserves self-editing for a standalone hosting operator without granting review access", async () => {
    const operator = await token("usr_hosting");
    expect((await call(operator, own, { name: "Hosting operator" })).status).toBe(204);
    expect((await call(operator, "/v1/admin/change-requests")).status).toBe(403);
    expect((await call(operator, profile("usr_elena"), edit)).status).toBe(403);
  });

  it("keeps customer language independent of the name approval process", async () => {
    const before = await account("usr_marco");
    expect((await call(collaborator, own, edit)).status).toBe(403);
    expect((await call(owner, own, edit)).status).toBe(403);
    expect(await account(before.id)).toEqual(before);
    expect((await call(collaborator, "/v1/me/locale", { locale: "en" })).status).toBe(204);
    expect(await account(before.id)).toMatchObject({ name: before.name, locale: "en" });
  });

  it("lets administrators edit other disabled customers and administrators, keeping access unchanged", async () => {
    const db = app.dbClient.db;
    await db.insert(users).values([
      { id: "usr_second", name: "Other", email: "second@example.test", platformRole: "infrastructure_admin", userStatus: "disabled" },
      { id: "usr_disabled", name: "Disabled", email: "disabled@example.test", userStatus: "disabled", mustChangePassword: true },
    ]);
    await db.insert(memberships).values({ id: "mem_disabled", organizationId: "org_acme", userId: "usr_disabled" });
    for (const id of ["usr_second", "usr_disabled"]) {
      const before = await account(id);
      expect((await call(admin, profile(id), edit)).status).toBe(204);
      expect(await account(id)).toEqual({ ...before, ...edit, updatedAt: expect.any(Date) });
      expect(await audits("admin.user.profile")).toContainEqual(expect.objectContaining({
        actorId: "usr_infra", targetId: id,
        details: { outcome: "succeeded", requestId: expect.any(String), changedFields: ["name", "locale"] },
      }));
    }
    const list = (await (await call(admin, "/v1/admin/users")).json() as { data: AdminUserDto[] }).data;
    expect(list.find((u) => u.id === "usr_disabled")).toMatchObject({ ...edit, status: "disabled", organizationId: "org_acme" });
    expect(list.find((u) => u.id === "usr_elena")?.organizations).toEqual(expect.arrayContaining([
      { organizationId: "org_acme", organizationName: "Acme S.r.l.", active: true },
      { organizationId: "org_beta", organizationName: "Beta Digital S.r.l.", active: true },
    ]));
    expect(list.find((u) => u.id === "usr_giulia")?.organizations).toEqual([
      { organizationId: "org_gamma", organizationName: "Gamma Archivio S.r.l.", active: false },
    ]);
  });

  it("keeps roles, email and status out of profiles and refuses former customers even if re-enabled", async () => {
    expect((await call(admin, profile("usr_infra"), edit)).status).toBe(403);
    expect((await call(owner, profile("usr_infra"), edit)).status).toBe(403);
    expect((await call(admin, profile("usr_missing"), edit)).status).toBe(404);
    expect((await call(admin, own, { name: "X".repeat(201) })).status).toBe(400);
    expect((await call(admin, profile("usr_elena"), { ...edit, name: "X".repeat(121) })).status).toBe(400);
    for (const fields of [{ role: "server_admin" }, { email: "other@example.test" }, { status: "active" }]) {
      expect((await call(admin, own, { ...edit, ...fields })).status).toBe(400);
      expect((await call(admin, profile("usr_elena"), { ...edit, ...fields })).status).toBe(400);
    }
    await app.dbClient.db.insert(users).values({ id: "usr_former", email: "former@example.test", name: "Former" });
    expect((await call(admin, profile("usr_former"), edit)).status).toBe(404);
    expect((await call(await token("usr_former"), own, edit)).status).toBe(403);
  });

  it("blocks direct owner edits, keeps the slug and reflects administrator changes in memberships", async () => {
    const before = await acme();
    expect((await call(owner, customer, { name: "Nuovo nome" })).status).toBe(403);
    expect(await acme()).toEqual(before);
    expect((await call(admin, organization(before.id), { name: "  Azienda  " })).status).toBe(204);
    expect(await acme()).toEqual({ ...before, name: "Azienda", updatedAt: expect.any(Date) });
    const me = (await (await call(owner, "/v1/me")).json() as { data: MeDto }).data;
    expect(me.memberships.find((m) => m.organizationId === before.id)?.organizationName).toBe("Azienda");
    const rows = await audits("organization.rename");
    expect(rows).toEqual([expect.objectContaining({
      actorId: "usr_infra", organizationId: before.id, targetId: before.id,
      details: { outcome: "succeeded", requestId: expect.any(String), changedFields: ["name"] },
    })]);
  });

  it("reports ownership only at organization scope, independently of other roles", async () => {
    const db = app.dbClient.db;
    const id = "mr_elena_beta_owner";
    const betaRole = async () => {
      const { data } = await (await call(owner, "/v1/me")).json() as { data: MeDto };
      return data.memberships.find((m) => m.organizationId === "org_beta")?.role;
    };
    await db.insert(membershipRoles).values({
      id, membershipId: "mem_elena_beta", roleId: "role_customer_owner", scopeType: "resource", scopeResourceId: "site_beta_portal",
    });
    try {
      expect(await betaRole()).toBe("customer_collaborator");
      expect((await call(owner, "/v1/organizations/org_beta/name", { name: "Refused" })).status).toBe(403);
      await db.update(membershipRoles).set({ scopeType: "organization", scopeResourceId: null }).where(eq(membershipRoles.id, id));
      expect(await betaRole()).toBe("customer_owner");
    } finally {
      await db.delete(membershipRoles).where(eq(membershipRoles.id, id));
    }
  });

  it("requires ownership in the target organization and an active customer", async () => {
    const body = { name: "Other" };
    expect((await call(collaborator, customer, body)).status).toBe(403);
    expect((await call(owner, "/v1/organizations/org_beta/name", body)).status).toBe(403);
    expect((await call(collaborator, "/v1/organizations/org_beta/name", body)).status).toBe(404);
    expect((await call(owner, organization("org_acme"), body)).status).toBe(403);
    expect((await call(admin, organization("org_gamma"), body)).status).toBe(403);
    expect((await call(await token("usr_giulia"), "/v1/organizations/org_gamma/name", body)).status).toBe(403);
    expect((await call(admin, organization("org_acme"), { ...body, slug: "other" })).status).toBe(400);
    await app.dbClient.db.insert(organizations).values([
      { id: "org_removed", slug: "removed", name: "Former", platformInstallationId: "inst_local_01", deletedAt: new Date() },
      { id: PLATFORM_OPS_ORG_ID, slug: "ops", name: "Ops", platformInstallationId: "inst_local_01" },
    ]).onConflictDoNothing();
    for (const id of ["org_removed", PLATFORM_OPS_ORG_ID]) {
      expect((await call(admin, organization(id), body)).status).toBe(404);
    }
  });

  it("rolls back both kinds of edit when the audit insert fails", async () => {
    const before = await acme();
    const person = await account("usr_elena");
    const audit = vi.spyOn(app.nestApp.get(AuthzContextService), "recordAudit").mockRejectedValue(new Error("audit refused"));
    try {
      expect((await call(admin, own, edit)).status).toBe(500);
      expect((await call(admin, profile(person.id), edit)).status).toBe(500);
      expect((await call(admin, organization(before.id), { name: "Unsaved" })).status).toBe(500);
      expect(await account(person.id)).toEqual(person);
      expect(await acme()).toEqual(before);
    } finally {
      audit.mockRestore();
    }
  });

  it("keeps owner and account changes unavailable during support and impersonation", async () => {
    const response = await call(admin, "/v1/admin/impersonation", {
      userId: "usr_elena", organizationId: "org_acme", reason: "support",
      code: totpCodeAt(DEMO_INFRA_TOTP_SECRET, Math.floor(Date.now() / 30_000)),
    }, "POST");
    expect(response.status).toBe(201);
    const { data } = await response.json() as { data: { accessToken: string } };
    expect((await call(data.accessToken, own, edit)).status).toBe(403);
    expect((await call(data.accessToken, customer, { name: "Forbidden" })).status).toBe(403);
    await app.dbClient.db.insert(supportAccessGrants).values({
      id: "sag_test", organizationId: "org_acme", operatorUserId: "usr_infra", approvedByUserId: "usr_infra",
      permissions: ["organization.members.manage"], reason: "support", expiresAt: new Date(Date.now() + 60_000),
    });
    expect((await call(admin, customer, { name: "Forbidden" })).status).toBe(403);
  });
});
