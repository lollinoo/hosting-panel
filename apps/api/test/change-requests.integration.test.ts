import { ChangeRequestDtoSchema } from "@hosting-panel/contracts";
import {
  DEMO_PASSWORD, auditEvents, changeRequests, customerBrandingDomains, eq, membershipRoles, organizations, users,
} from "@hosting-panel/database";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createControlPlaneApp, type ControlPlaneAppHandle } from "../src/index.js";

const mine = "/v1/me/change-requests";
const queue = "/v1/admin/change-requests";
const name = { field: "name", value: "New full name", reason: "Correct spelling", password: DEMO_PASSWORD };
const company = { ...name, field: "organization", value: "New company", organizationId: "org_acme" };
const approve = { decision: "approve" };
const reject = { decision: "reject", reason: "Missing documentation" };

describe("customer identity review", () => {
  let app: ControlPlaneAppHandle;
  let admin: string, owner: string, member: string, suspended: string;
  const token = async (subject: string) =>
    (await app.oidc.issueToken({ subject, email: `${subject}@example.test`, displayName: subject })).accessToken;
  const call = (as: string, path: string, body?: object, method = body ? "POST" : "GET") =>
    fetch(app.baseUrl + path, {
      method,
      headers: { Authorization: `Bearer ${as}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  const list = async (as: string) => {
    const res = await call(as, as === admin ? queue : mine);
    expect(res.status).toBe(200);
    return ChangeRequestDtoSchema.strict().array().parse((await res.json()).data);
  };
  const count = async () => (await (await call(admin, queue + "/count")).json()).data.count;
  const decide = (id: string, decision: object) => call(admin, `${queue}/${id}/decision`, decision);
  const cancel = (as: string, id: string) => call(as, `${mine}/${id}/cancel`, {});
  const customer = async () => (await app.dbClient.db.select().from(users).where(eq(users.id, "usr_elena")))[0]!;
  const organization = async () => (await app.dbClient.db.select().from(organizations).where(eq(organizations.id, "org_acme")))[0]!;

  beforeEach(async () => {
    app = await createControlPlaneApp({ seedPhase1: true, listen: true, port: 0, host: "127.0.0.1" });
    admin = await token("usr_infra");
    owner = await token("usr_elena");
    member = await token("usr_marco");
    suspended = await token("usr_giulia");
  });
  afterEach(async () => { await app.close(); });

  it("requires a reason, exactly one proof and an active owner for organization requests", async () => {
    for (const invalid of [
      { reason: " " }, { reason: "a".repeat(501) }, { value: "a".repeat(121) }, { password: undefined },
      { code: "123456" }, { userId: "usr_marco" }, { organizationId: company.organizationId }, { field: "organization" },
    ]) {
      expect((await call(owner, mine, { ...name, ...invalid })).status).toBe(400);
    }
    expect((await call(owner, mine, { ...name, password: "wrong" })).status).toBe(401);
    expect((await call(owner, mine, { ...name, value: (await customer()).name })).status).toBe(400);
    expect((await call(member, mine, company)).status).toBe(403);
    expect((await call(owner, mine, { ...company, organizationId: "org_beta" })).status).toBe(403);
    expect((await call(suspended, mine, { ...company, organizationId: "org_gamma" })).status).toBe(403);
    expect((await call(suspended, mine, name)).status).toBe(403);
    expect(await list(admin)).toEqual([]);
  });

  it("returns committed results while notice delivery is still waiting for the relay", async () => {
    let release!: (ready: boolean) => void;
    const relay = new Promise<boolean>((resolve) => (release = resolve));
    const ready = vi.spyOn(app.mailRelay, "panelMailReady").mockReturnValue(relay);
    try {
      expect((await call(owner, mine, name)).status).toBe(204);
      expect(ready).toHaveBeenCalled();
      const [pending] = await list(admin);
      expect((await decide(pending!.id, approve)).status).toBe(204);
      expect((await customer()).name).toBe(name.value);
    } finally {
      release(false);
      await app.mailRelay.idle();
      ready.mockRestore();
    }
  });

  it("keeps personal and organization requests independent and private, and applies an approval exactly once", async () => {
    const before = await customer();
    expect((await call(owner, mine, name)).status).toBe(204);
    expect((await call(owner, mine, company)).status).toBe(204);
    expect((await call(owner, mine, name)).status).toBe(409);
    expect(await count()).toBe(2);
    expect(await list(member)).toEqual([]);
    const requests = await list(owner);
    const personal = requests.find((row) => row.field === "name")!;
    expect(personal).toMatchObject({
      userId: before.id, status: "pending", previousValue: before.name, value: name.value, reason: name.reason,
      organizationId: null, reviewerId: null, closedAt: null,
    });
    const lifetime = Date.parse(personal.expiresAt!) - Date.parse(personal.createdAt);
    expect(Math.abs(lifetime - 7 * 86_400_000)).toBeLessThan(1_000);
    expect((await customer()).name).toBe(before.name);
    expect((await cancel(member, personal.id)).status).toBe(404);
    const org = requests.find((row) => row.field === "organization")!;
    expect((await cancel(owner, org.id)).status).toBe(204);
    expect((await decide(org.id, approve)).status).toBe(409);
    const decisions = await Promise.all([decide(personal.id, approve), decide(personal.id, approve)]);
    expect(decisions.map((r) => r.status).sort()).toEqual([204, 409]);
    expect(await count()).toBe(0);
    expect(await customer()).toEqual({ ...before, name: name.value, updatedAt: expect.any(Date) });
    expect(await list(owner)).toContainEqual(expect.objectContaining({
      id: personal.id, status: "approved", reviewerId: "usr_infra", closedAt: expect.any(String),
    }));
    expect((await cancel(owner, personal.id)).status).toBe(409);
  });

  it("limits a dedicated panel address to its own organization while keeping the account-wide name request visible", async () => {
    const panelDomain = { organizationId: "org_beta", hostname: "beta.example.test" };
    await app.dbClient.db.insert(customerBrandingDomains).values({
      ...panelDomain, txtValue: "example", status: "active", checkedAt: new Date(), expiresAt: new Date(Date.now() + 3_600_000),
    });
    const { accessToken } = await app.oidc.issueToken({
      subject: "usr_elena", email: "elena@acme.it", displayName: "Elena", panelDomain,
    });
    expect((await call(accessToken, mine, company)).status).toBe(403);
    expect((await call(owner, mine, company)).status).toBe(204);
    expect((await call(owner, mine, name)).status).toBe(204);
    const org = (await list(owner)).find((r) => r.field === "organization")!;
    expect((await list(accessToken)).map((r) => r.field)).toEqual(["name"]);
    expect((await cancel(accessToken, org.id)).status).toBe(404);
  });

  it("keeps rejection private and discards both values and reasons after 90 days while retaining metadata", async () => {
    expect((await call(member, mine, name)).status).toBe(204);
    const { id } = (await list(admin))[0]!;
    expect((await decide(id, { decision: "reject", reason: " " })).status).toBe(400);
    expect((await decide(id, reject)).status).toBe(204);
    expect(await list(owner)).toEqual([]);
    expect((await list(member))[0]).toMatchObject({ status: "rejected", rejectionReason: reject.reason, reason: name.reason });
    const db = app.dbClient.db;
    const events = JSON.stringify(await db.select().from(auditEvents));
    for (const privateText of [name.value, name.reason, reject.reason, name.password]) expect(events).not.toContain(privateText);
    await db.update(changeRequests).set({ closedAt: new Date(Date.now() - 91 * 86_400_000) }).where(eq(changeRequests.id, id));
    const retained = {
      id, status: "rejected", userId: "usr_marco", reviewerId: "usr_infra",
      value: null, previousValue: null, reason: null, rejectionReason: null,
    };
    expect((await list(admin))[0]).toMatchObject(retained);
    expect((await db.select().from(changeRequests))[0]).toMatchObject(retained);
  });

  it("allows one proposal per organization across owners and refuses review after ownership ends", async () => {
    const db = app.dbClient.db;
    const role = { id: "mr_marco_owner", membershipId: "mem_marco_acme", roleId: "role_customer_owner", scopeType: "organization" };
    await db.insert(membershipRoles).values(role);
    expect((await call(member, mine, company)).status).toBe(204);
    expect((await call(owner, mine, company)).status).toBe(409);
    expect(await list(owner)).toEqual([]);
    const { id } = (await list(admin))[0]!;
    await db.delete(membershipRoles).where(eq(membershipRoles.id, role.id));
    await db.insert(membershipRoles).values(role);
    expect((await decide(id, approve)).status).toBe(409);
    expect((await list(admin))[0]?.status).toBe("superseded");
    const before = await organization();
    expect((await call(owner, mine, company)).status).toBe(204);
    const current = (await list(admin)).find((r) => r.status === "pending")!;
    expect((await decide(current.id, approve)).status).toBe(204);
    expect(await organization()).toEqual({ ...before, name: company.value, updatedAt: expect.any(Date) });
  });

  it("expires requests before an approval or count can use them and permits a replacement", async () => {
    expect((await call(owner, mine, name)).status).toBe(204);
    expect((await call(owner, mine, company)).status).toBe(204);
    const { id } = (await list(owner))[0]!;
    await app.dbClient.db.update(changeRequests).set({ expiresAt: new Date(0) });
    expect((await decide(id, approve)).status).toBe(409);
    expect(await count()).toBe(0);
    expect((await list(owner)).map((row) => row.status)).toEqual(["expired", "expired"]);
    expect((await call(owner, mine, company)).status).toBe(204);
    expect(await count()).toBe(1);
  });

  it("supersedes stale proposals on direct corrections and keeps the administrator history", async () => {
    expect((await call(owner, mine, name)).status).toBe(204);
    expect((await call(owner, mine, company)).status).toBe(204);
    const open = await list(admin);
    expect((await call(admin, "/v1/admin/users/usr_elena/profile", { name: "Corrected", locale: "en" }, "PATCH")).status).toBe(204);
    expect((await call(admin, "/v1/admin/organizations/org_acme/name", { name: "Corrected company" }, "PATCH")).status).toBe(204);
    for (const { id } of open) expect((await decide(id, approve)).status).toBe(409);
    const rows = await list(admin);
    expect(rows.filter((r) => r.status === "superseded")).toHaveLength(2);
    expect(rows.filter((r) => r.status === "direct").map((r) => r.value).sort()).toEqual(["Corrected", "Corrected company"]);
    expect((await customer()).name).toBe("Corrected");
    expect((await organization()).name).toBe("Corrected company");
  });
});
