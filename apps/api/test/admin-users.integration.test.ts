import { auditEvents, createDatabaseClient, eq, sql, users, type DatabaseClient } from "@hosting-panel/database";
import { CreateAdministratorResultDtoSchema, findForbiddenPublicDtoKeys } from "@hosting-panel/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { issueBreakGlassEmergencyToken } from "../src/cli/break-glass.js";
import { totpCodeAt } from "../src/auth/totp.js";
import { createServerAdmin, setupInstallation } from "../src/cli/accounts.js";
import { createControlPlaneApp, type ControlPlaneAppHandle } from "../src/index.js";
import { skipPasswordChange } from "./fixtures/password-change.js";

const KEY = Buffer.alloc(32, 7);
const PW = "correct horse battery";
const SETUP = { installationName: "Test", hostHostname: "host.test", hostIpv4: "10.0.0.1" };
const CUSTOMER = { organizationName: "Hotel Mario", ownerEmail: " Mario@Hotel.IT ", ownerName: "Mario" };

describe("admin user management API", () => {
  let dbClient: DatabaseClient;
  let app: ControlPlaneAppHandle;
  let adminToken: string;
  let adminId: string;
  let adminSecret: string;
  let hostId: string;

  async function login(email: string, password: string, totpSecret?: string) {
    const res = await fetch(`${app.baseUrl!}/v1/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        email,
        password,
        ...(totpSecret ? { totpCode: totpCodeAt(totpSecret, Math.floor(Date.now() / 30_000)) } : {}),
      }),
    });
    return (await res.json()) as { data: { status: string; accessToken: string; mustChangePassword: boolean } };
  }
  const call = (token: string, method: string, path: string, body?: unknown, headers: Record<string, string> = {}) =>
    fetch(`${app.baseUrl!}${path}`, {
      method,
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  const createCustomer = (input: unknown = CUSTOMER) => call(adminToken, "POST", "/v1/admin/customer-account", input);
  type Created = { data: { organizationId: string; userId: string; temporaryPassword: string } };

  beforeEach(async () => {
    dbClient = createDatabaseClient({ mode: "pglite" });
    await dbClient.migrate();
    hostId = (await setupInstallation(dbClient.db, SETUP)).hostId;
    const admin = await createServerAdmin(dbClient.db, KEY, { email: "admin@x.it", name: "Admin", password: PW });
    adminId = admin.userId;
    adminSecret = admin.totpSecretBase32;
    app = await createControlPlaneApp({
      listen: true,
      host: "127.0.0.1",
      port: 0,
      databaseClient: dbClient,
      secretsMasterKey: KEY,
      runtimeBackend: "local-simulator",
      breakglassSigningKey: "ab".repeat(32),
    });
    adminToken = (await login("admin@x.it", PW, admin.totpSecretBase32)).data.accessToken;
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await app.close();
    await dbClient.close();
  });

  it("server admin creates the customer account", async () => {
    const res = await createCustomer();
    expect(res.status).toBe(201);
    const { data } = (await res.json()) as Created;
    expect(data.temporaryPassword).toHaveLength(16);
    const l = await login("mario@hotel.it", data.temporaryPassword);
    expect(l.data.mustChangePassword).toBe(true);
    const me = await (await call(l.data.accessToken, "GET", "/v1/me")).json();
    expect((me as { data: { memberships: Array<{ role: string }> } }).data.memberships[0]!.role).toBe("customer_owner");
    const audits = await dbClient.db.select().from(auditEvents);
    expect(JSON.stringify(audits)).not.toContain(data.temporaryPassword);
    expect(audits.some((a) => a.action === "admin.customer_account.create")).toBe(true);
  });

  it("second customer account is refused", async () => {
    expect((await createCustomer()).status).toBe(201);
    const res = await createCustomer({ organizationName: "Other", ownerEmail: "o@x.it", ownerName: "O" });
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe("DEDICATED_HOST_OCCUPIED");
    expect(await dbClient.db.select().from(users).where(eq(users.email, "o@x.it"))).toHaveLength(0);
  });

  it("customer can be created after host maintenance", async () => {
    const m = await call(adminToken, "POST", `/v1/hosts/${hostId}/maintenance`, { action: "collect_diagnostics" }, { "Idempotency-Key": "maint-1" });
    expect(m.status).toBe(202);
    expect((await createCustomer()).status).toBe(201);
  });

  it("returns 404 when setup was never run", async () => {
    await dbClient.db.delete((await import("@hosting-panel/database")).hosts);
    const res = await createCustomer();
    expect(res.status).toBe(404);
  });

  it("customer cannot call admin endpoints", async () => {
    const { data } = (await (await createCustomer()).json()) as Created;
    await skipPasswordChange(dbClient.db, "mario@hotel.it");
    const token = (await login("mario@hotel.it", data.temporaryPassword)).data.accessToken;
    const res = await call(token, "GET", "/v1/admin/users");
    expect(res.status).toBe(403);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe("PERMISSION_DENIED");
    const denied = await dbClient.db.select().from(auditEvents).where(eq(auditEvents.action, "platform.users.manage"));
    expect(denied).toHaveLength(1);
    expect((denied[0]!.details as { outcome: string }).outcome).toBe("denied");
  });

  it("disabling a user revokes their sessions; admin cannot disable themself", async () => {
    const { data } = (await (await createCustomer()).json()) as Created;
    const token = (await login("mario@hotel.it", data.temporaryPassword)).data.accessToken;
    expect((await call(token, "GET", "/v1/me")).status).toBe(200);
    expect((await call(adminToken, "PATCH", `/v1/admin/users/${data.userId}`, { status: "disabled" })).status).toBe(200);
    expect((await call(token, "GET", "/v1/me")).status).toBe(401);
    const self = await call(adminToken, "PATCH", `/v1/admin/users/${adminId}`, { status: "disabled" });
    expect(self.status).toBe(403);
  });

  it("reset-totp ends the customer's open sessions; the caller's own session is not touched by a refused self-reset", async () => {
    const { data } = (await (await createCustomer()).json()) as Created;
    const token = (await login("mario@hotel.it", data.temporaryPassword)).data.accessToken;
    const other = (await login("mario@hotel.it", data.temporaryPassword)).data.accessToken;
    expect((await call(token, "GET", "/v1/me")).status).toBe(200);
    expect((await call(other, "GET", "/v1/me")).status).toBe(200);
    expect((await call(adminToken, "POST", `/v1/admin/users/${data.userId}/reset-totp`)).status).toBe(204);
    expect((await call(token, "GET", "/v1/me")).status).toBe(401);
    expect((await call(other, "GET", "/v1/me")).status).toBe(401);
    // A server administrator is reset from the CLI only, so the route cannot end the caller's own session.
    expect((await call(adminToken, "POST", `/v1/admin/users/${adminId}/reset-totp`)).status).toBe(403);
    expect((await call(adminToken, "GET", "/v1/me")).status).toBe(200);
    const audits = await dbClient.db.select().from(auditEvents).where(eq(auditEvents.action, "accounts.totp.cleared"));
    expect(audits).toHaveLength(1);
  });

  it("reset-password returns a new temporary password; both resets are customers only", async () => {
    const { data } = (await (await createCustomer()).json()) as Created;
    const r = await call(adminToken, "POST", `/v1/admin/users/${data.userId}/reset-password`);
    expect(r.status).toBe(200);
    const { temporaryPassword } = ((await r.json()) as { data: { temporaryPassword: string } }).data;
    expect((await login("mario@hotel.it", temporaryPassword)).data.mustChangePassword).toBe(true);
    expect((await call(adminToken, "POST", `/v1/admin/users/${data.userId}/reset-totp`)).status).toBe(204);
    expect((await call(adminToken, "POST", `/v1/admin/users/${adminId}/reset-totp`)).status).toBe(403);
    // Server admins (the caller included) are recovered from the CLI only.
    expect((await call(adminToken, "POST", `/v1/admin/users/${adminId}/reset-password`)).status).toBe(403);
    expect((await call(adminToken, "POST", `/v1/admin/users/usr_nope/reset-password`)).status).toBe(404);
    expect(JSON.stringify(await dbClient.db.select().from(auditEvents))).not.toContain(temporaryPassword);
  });

  it("user list exposes no password hash or TOTP data", async () => {
    await createCustomer();
    const res = await call(adminToken, "GET", "/v1/admin/users");
    const text = await res.text();
    const json = JSON.parse(text) as { data: Array<{ email: string; role: string; totpEnabled: boolean }> };
    expect(json.data).toHaveLength(2);
    expect(json.data.find((u) => u.email === "admin@x.it")).toMatchObject({ role: "server_admin", totpEnabled: true });
    expect(findForbiddenPublicDtoKeys(json)).toEqual([]);
    expect(text).not.toContain("scrypt$");
    expect(text).not.toMatch(/totpCiphertext|passwordHash/);
  });

  const createAdmin = (body: unknown, token = adminToken) => call(token, "POST", "/v1/admin/administrators", body);
  const setStatus = (token: string, userId: string, status: string) =>
    call(token, "PATCH", `/v1/admin/users/${userId}`, { status });
  const statusOf = async (userId: string) =>
    (await dbClient.db.select().from(users).where(eq(users.id, userId)))[0]!.userStatus;
  const errorCode = async (res: Response) => ((await res.json()) as { error: { code: string } }).error.code;
  // A second administrator with a known password, logged in.
  async function secondAdmin() {
    const b = await createServerAdmin(dbClient.db, KEY, { email: "second@example.test", name: "Second", password: PW });
    return { id: b.userId, token: (await login("second@example.test", PW, b.totpSecretBase32)).data.accessToken };
  }

  it("server admin creates an administrator; the secrets are in the answer only", async () => {
    const res = await createAdmin({ email: " New@Example.TEST ", name: "New" });
    expect(res.status).toBe(201);
    const data = CreateAdministratorResultDtoSchema.strict().parse(((await res.json()) as { data: unknown }).data);
    expect(data.email).toBe("new@example.test");
    const [row] = await dbClient.db.select().from(users).where(eq(users.id, data.userId));
    expect(row).toMatchObject({ platformRole: "infrastructure_admin", mustChangePassword: true, userStatus: "active" });

    expect((await login("new@example.test", data.temporaryPassword)).data.status).toBe("totp_required");
    const l = await login("new@example.test", data.temporaryPassword, data.totpSecretBase32);
    expect(l.data.mustChangePassword).toBe(true);
    const blocked = await call(l.data.accessToken, "GET", "/v1/admin/users");
    expect(blocked.status).toBe(403);
    expect(await errorCode(blocked)).toBe("PASSWORD_CHANGE_REQUIRED");
    const changed = await call(l.data.accessToken, "POST", "/v1/me/password", {
      currentPassword: data.temporaryPassword,
      newPassword: "a new long password",
    });
    expect(changed.status).toBe(204);
    expect((await call(l.data.accessToken, "GET", "/v1/admin/users")).status).toBe(200);

    const [audit] = await dbClient.db.select().from(auditEvents).where(eq(auditEvents.action, "admin.administrator.create"));
    expect(audit).toMatchObject({ actorId: adminId, targetType: "user", targetId: data.userId });
    const { outcome, requestId, ...rest } = audit!.details as Record<string, unknown>;
    expect({ outcome, rest }).toEqual({ outcome: "succeeded", rest: { email: "new@example.test" } });
    expect(requestId).toEqual(expect.any(String));

    const tables = await dbClient.db.execute(
      sql`SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE'`,
    );
    expect(tables.rows.length).toBeGreaterThan(10);
    for (const t of tables.rows) {
      const rows = JSON.stringify((await dbClient.db.execute(sql.raw(`SELECT * FROM "${String(t["table_name"])}"`))).rows);
      expect(rows, String(t["table_name"])).not.toContain(data.temporaryPassword);
      expect(rows, String(t["table_name"])).not.toContain(data.totpSecretBase32);
    }

    // Password and TOTP of an administrator stay on the command line.
    expect((await call(adminToken, "POST", `/v1/admin/users/${data.userId}/reset-password`)).status).toBe(403);
    expect((await call(adminToken, "POST", `/v1/admin/users/${data.userId}/reset-totp`)).status).toBe(403);
  });

  it("create administrator refuses a used address, a bad body and a customer", async () => {
    const dup = await createAdmin({ email: "ADMIN@x.it", name: "Dup" });
    expect(dup.status).toBe(400);
    expect(await errorCode(dup)).toBe("VALIDATION_ERROR");
    expect((await createAdmin({ email: "not-an-address", name: "Bad" })).status).toBe(400);
    expect((await createAdmin({ email: "bad@example.test", name: " " })).status).toBe(400);

    const { data } = (await (await createCustomer()).json()) as Created;
    await skipPasswordChange(dbClient.db, "mario@hotel.it");
    const token = (await login("mario@hotel.it", data.temporaryPassword)).data.accessToken;
    const denied = await createAdmin({ email: "sneaky@example.test", name: "Sneaky" }, token);
    expect(denied.status).toBe(403);
    expect(await errorCode(denied)).toBe("PERMISSION_DENIED");
    expect(await dbClient.db.select().from(users).where(eq(users.platformRole, "infrastructure_admin"))).toHaveLength(1);
    expect(await dbClient.db.select().from(auditEvents).where(eq(auditEvents.action, "admin.administrator.create"))).toHaveLength(0);
  });

  const adminRows = (email: string) => dbClient.db.select().from(users).where(eq(users.email, email));
  const createRows = () => dbClient.db.select().from(auditEvents).where(eq(auditEvents.action, "admin.administrator.create"));
  // An audit insert made to fail, as the other audit tests do (the database is new for each test, so the trigger needs no clean-up).
  const refuseAudit = async (action: string | null) => {
    await dbClient.db.execute(sql.raw("DROP TRIGGER IF EXISTS hp_test_fail_audit ON audit_events"));
    if (action === null) return;
    await dbClient.db.execute(
      sql.raw(`CREATE OR REPLACE FUNCTION hp_test_fail_audit() RETURNS trigger AS $$
        BEGIN IF NEW.action = '${action}' THEN RAISE EXCEPTION 'audit refused'; END IF; RETURN NEW; END $$ LANGUAGE plpgsql`),
    );
    await dbClient.db.execute(sql.raw("CREATE TRIGGER hp_test_fail_audit BEFORE INSERT ON audit_events FOR EACH ROW EXECUTE FUNCTION hp_test_fail_audit()"));
  };

  it("the refusal of a used address says that a lost temporary password or second-factor key is reset from the command line (#339)", async () => {
    const dup = await createAdmin({ email: "ADMIN@x.it", name: "Dup" });
    const { error } = (await dup.json()) as { error: { code: string; message: string } };
    expect(error.code).toBe("VALIDATION_ERROR");
    expect(error.message).toContain("already exists");
    expect(error.message).toContain("command line");
    expect(error.message).toContain("hp-accounts reset-password");
    // A create answer that was lost also lost the second-factor key, and reset-password does not enrol a new one.
    expect(error.message).toContain("hp-accounts reset-totp");
  });

  it("the account and its audit row are written together: a row that cannot be written leaves no account (#339)", async () => {
    await refuseAudit("admin.administrator.create");

    const refused = await createAdmin({ email: "late@example.test", name: "Late" });

    expect(refused.status).toBe(500);
    expect(await adminRows("late@example.test")).toHaveLength(0);
    expect(await createRows()).toHaveLength(0);

    await refuseAudit(null);
    expect((await createAdmin({ email: "late@example.test", name: "Late" })).status).toBe(201);
    expect(await adminRows("late@example.test")).toHaveLength(1);
    expect(await createRows()).toHaveLength(1);
  });

  it("an administrator's reset writes the change, the end of the sessions and both rows together: a row that cannot be written leaves the account as it was (#411)", async () => {
    const { data } = (await (await createCustomer()).json()) as Created;
    await skipPasswordChange(dbClient.db, "mario@hotel.it");
    const token = (await login("mario@hotel.it", data.temporaryPassword)).data.accessToken;
    await dbClient.db
      .update(users)
      .set({ totpEnabledAt: new Date(), totpCiphertextBase64: "c", totpIvBase64: "i", totpAuthTagBase64: "t", failedLoginCount: 2, totpFailedCount: 1 })
      .where(eq(users.id, data.userId));
    const account = async () => (await dbClient.db.select().from(users).where(eq(users.id, data.userId)))[0]!;
    const rows = async (action: string) => (await dbClient.db.select().from(auditEvents).where(eq(auditEvents.action, action))).length;
    const before = await account();
    const cases = [
      { path: "reset-password", row: "admin.user.reset_password", helperRow: "accounts.password.reset", ok: 200 },
      { path: "reset-totp", row: "admin.user.reset_totp", helperRow: "accounts.totp.cleared", ok: 204 },
    ] as const;

    for (const c of cases) {
      for (const refused of [c.row, c.helperRow]) {
        await refuseAudit(refused);
        const res = await call(adminToken, "POST", `/v1/admin/users/${data.userId}/${c.path}`);
        expect([c.path, refused, res.status]).toEqual([c.path, refused, 500]);
        expect(await account(), `${c.path} / ${refused}`).toEqual(before);
        expect((await call(token, "GET", "/v1/me")).status, `${c.path} / ${refused}`).toBe(200);
        expect(await rows(c.row)).toBe(0);
        expect(await rows(c.helperRow)).toBe(0);
      }
    }

    await refuseAudit(null);
    for (const c of cases) {
      expect((await call(adminToken, "POST", `/v1/admin/users/${data.userId}/${c.path}`)).status).toBe(c.ok);
      expect(await rows(c.row)).toBe(1);
      expect(await rows(c.helperRow)).toBe(1);
    }
    expect((await call(token, "GET", "/v1/me")).status).toBe(401);
    const after = await account();
    expect(after.passwordHash).not.toBe(before.passwordHash);
    expect(after.totpEnabledAt).toBeNull();
  });

  it("two requests for the same address give one account, one row and one refusal, never a 500 (#339)", async () => {
    const answers = await Promise.all([
      createAdmin({ email: "twin@example.test", name: "First" }),
      createAdmin({ email: "Twin@Example.test", name: "Second" }),
    ]);

    expect(answers.map((r) => r.status).sort()).toEqual([201, 400]);
    const refused = answers.find((r) => r.status === 400)!;
    expect(await errorCode(refused)).toBe("VALIDATION_ERROR");
    expect(await adminRows("twin@example.test")).toHaveLength(1);
    expect(await createRows()).toHaveLength(1);
  });

  it("disabling an administrator refuses its session and break-glass token; enabling lets it back", async () => {
    const b = await secondAdmin();
    const bg = await issueBreakGlassEmergencyToken({ dbClient, oidcService: app.oidc, userId: b.id, reason: "test" });
    expect((await call(bg.token.accessToken, "GET", "/v1/me")).status).toBe(200);

    expect((await setStatus(adminToken, b.id, "disabled")).status).toBe(200);
    expect((await call(b.token, "GET", "/v1/me")).status).toBe(401);
    expect((await call(bg.token.accessToken, "GET", "/v1/me")).status).toBe(401);
    await expect(
      issueBreakGlassEmergencyToken({ dbClient, oidcService: app.oidc, userId: b.id, reason: "test" }),
    ).rejects.toMatchObject({ code: "PERMISSION_DENIED" });

    const on = await setStatus(adminToken, b.id, "active");
    expect(on.status).toBe(200);
    expect(((await on.json()) as { data: { status: string } }).data.status).toBe("active");
    expect((await login("second@example.test", PW)).data.status).toBe("totp_required");
    const statuses = await dbClient.db.select().from(auditEvents).where(eq(auditEvents.action, "admin.user.status"));
    expect(statuses.map((a) => (a.details as { status: string }).status)).toEqual(["disabled", "active"]);
  });

  it("a break-glass token works while the administrator must change the password", async () => {
    const b = await createServerAdmin(dbClient.db, KEY, { email: "second@example.test", name: "Second", password: PW });
    await dbClient.db.update(users).set({ mustChangePassword: true }).where(eq(users.id, b.userId));
    const bg = await issueBreakGlassEmergencyToken({ dbClient, oidcService: app.oidc, userId: b.userId, reason: "test" });
    expect((await call(bg.token.accessToken, "GET", "/v1/admin/users")).status).toBe(200);
    const token = (await login("second@example.test", PW, b.totpSecretBase32)).data.accessToken;
    const res = await call(token, "GET", "/v1/admin/users");
    expect(res.status).toBe(403);
    expect(await errorCode(res)).toBe("PASSWORD_CHANGE_REQUIRED");
  });

  it("the last active administrator cannot be disabled", async () => {
    const b = await secondAdmin();
    const real = app.authz.authenticateRequest.bind(app.authz);
    // The caller passes its own check, then is disabled before the change: only the target is still active.
    vi.spyOn(app.authz, "authenticateRequest").mockImplementation(async (req) => {
      const auth = await real(req);
      await dbClient.db.update(users).set({ userStatus: "disabled" }).where(eq(users.id, adminId));
      return auth;
    });
    const res = await setStatus(adminToken, b.id, "disabled");
    expect(res.status).toBe(409);
    expect(await errorCode(res)).toBe("LAST_ADMINISTRATOR_PROTECTED");
    expect(await statusOf(b.id)).toBe("active");
    expect((await call(b.token, "GET", "/v1/me")).status).toBe(200);
    expect(await dbClient.db.select().from(auditEvents).where(eq(auditEvents.action, "admin.user.status"))).toHaveLength(0);
  });

  it("two administrators disabling each other at once: one wins, one gets 409", async () => {
    const b = await secondAdmin();
    const real = app.authz.authenticateRequest.bind(app.authz);
    let release!: () => void;
    const bothIn = new Promise<void>((r) => (release = r));
    let waiting = 0;
    // Both callers are authenticated as active before either change runs.
    vi.spyOn(app.authz, "authenticateRequest").mockImplementation(async (req) => {
      const auth = await real(req);
      if (++waiting === 2) release();
      await bothIn;
      return auth;
    });
    const res = await Promise.all([setStatus(adminToken, b.id, "disabled"), setStatus(b.token, adminId, "disabled")]);
    expect(res.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(await errorCode(res.find((r) => r.status === 409)!)).toBe("LAST_ADMINISTRATOR_PROTECTED");
    const admins = await dbClient.db.select().from(users).where(eq(users.platformRole, "infrastructure_admin"));
    expect(admins.filter((a) => a.userStatus === "active")).toHaveLength(1);
  });

  // PGlite serializes transactions, so verify the lock mode in the actual queries.
  function recordQueries() {
    type Raw = { query: (...a: unknown[]) => Promise<unknown>; transaction: (work: (tx: Raw) => Promise<unknown>, ...rest: unknown[]) => Promise<unknown> };
    const client = (dbClient.db as unknown as { $client: Raw }).$client;
    const sent: string[] = [];
    const record = (query: Raw["query"]): Raw["query"] => async (...a) => {
      sent.push(String(a[0]));
      return query(...a);
    };
    const query = client.query.bind(client);
    const transaction = client.transaction.bind(client);
    vi.spyOn(client, "query").mockImplementation(record(query));
    // The queries of a transaction go through the transaction's own handle, not the client's.
    vi.spyOn(client, "transaction").mockImplementation((work, ...rest) =>
      transaction(async (tx) => {
        tx.query = record(tx.query.bind(tx));
        return work(tx);
      }, ...rest),
    );
    return sent;
  }

  it("corrects legacy email casing while keeping the administrator lock compatible with audit references", async () => {
    const { data } = (await (await createCustomer()).json()) as Created;
    await dbClient.db.update(users).set({ email: CUSTOMER.ownerEmail.trim() }).where(eq(users.id, data.userId));
    const email = CUSTOMER.ownerEmail.trim().toLowerCase();
    const sent = recordQueries();
    const res = await call(adminToken, "POST", `/v1/admin/users/${data.userId}/email-change`, {
      email, confirmEmail: email, code: totpCodeAt(adminSecret, Math.floor(Date.now() / 30_000) + 1),
    });
    expect(res.status).toBe(204);
    const lock = sent.find((q) => q.includes('from "users" where "users"."id" in ('));
    expect(lock).toMatch(/ order by "users"\."id" for no key update$/);
    expect((await login(email, data.temporaryPassword)).data.status).toBe("ok");
  });

  // The test database has one connection, so two transactions cannot meet here: the lock mode is pinned instead.
  // A removal, a takeover or a reset holds the person's row and then writes an audit row, whose actor_id takes KEY SHARE
  // on the acting administrator's row. FOR UPDATE on that row waits for it, and the two wait for each other (40P01).
  it("a status change locks the administrators FOR NO KEY UPDATE in id order, before it writes the person, and locks no user row FOR UPDATE (#442)", async () => {
    const b = await secondAdmin();
    const sent = recordQueries();
    for (const status of ["disabled", "active"]) {
      sent.length = 0;
      expect((await setStatus(adminToken, b.id, status)).status, status).toBe(200);

      const lock = sent.filter((q) => q.includes('from "users" where "users"."platform_role" = $1'));
      expect(lock, status).toHaveLength(1);
      expect(lock[0], status).toMatch(/ order by "users"\."id" asc for no key update$/);
      const write = sent.findIndex((q) => q.startsWith('update "users"'));
      expect(write, `${status}: the person is written inside the recorded transaction`).toBeGreaterThan(-1);
      expect(sent.indexOf(lock[0]!), status).toBeLessThan(write);
      expect(sent.filter((q) => q.includes('"users"') && /\bfor update\b/i.test(q)), status).toEqual([]);
    }
    expect(await statusOf(b.id)).toBe("active");
  });
});
