import { createHash, randomUUID } from "node:crypto";
import {
  auditEvents,
  createDatabaseClient,
  encryptedSecrets,
  eq,
  hostingAdminScopes,
  listAppStackBackupRetentionScopes,
  membershipRoles,
  memberships,
  notificationChannels,
  operations,
  organizations,
  passwordResetTokens,
  platformInstallations,
  quotaReservations,
  resourceGrants,
  resourceQuotas,
  sql,
  supportAccessGrants,
  tlsCertificates,
  userSessions,
  users,
  type DatabaseClient,
  type HostingPanelDatabase,
} from "@hosting-panel/database";
import { InMemoryDockerSimulatorAdapter } from "@hosting-panel/docker-executor";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { hashPassword } from "../src/auth/password.js";
import { totpCodeAt } from "../src/auth/totp.js";
import { createServerAdmin, setupInstallation } from "../src/cli/accounts.js";
import { removeCustomerTransactional } from "../src/controllers/customer-removal.js";
import { createControlPlaneApp, type ControlPlaneAppHandle } from "../src/index.js";
import { skipPasswordChange } from "./fixtures/password-change.js";

// Issue #14: an administrator removes a customer, and the server takes a new one. The organization row stays as a
// tombstone (deleted_at), so the audit rows that name it stay; everything that gives a person or a program a way in is
// removed in one transaction with the audit row; a customer that still owns a site, an application, a certificate or has
// an open operation is refused with what to remove first.

const KEY = Buffer.alloc(32, 9);
const PW = "correct horse battery";
const SETUP = { installationName: "Test", hostHostname: "panel.test", hostIpv4: "10.0.0.1" };
const NAME = "Hotel Mario";
const SITE = {
  name: "Hotel Bella",
  domain: "hotel.it",
  title: "Hotel Bella Vista",
  adminUser: "admin",
  adminEmail: "admin@hotel.it",
  adminPassword: "canary-Pass-123456",
};

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

describe("an administrator removes a customer (issue #14)", () => {
  let dbClient: DatabaseClient;
  let app: ControlPlaneAppHandle;
  let adminId: string;
  let adminToken: string;
  let orgId: string;
  let ownerId: string;
  let ownerToken: string;
  // A collaborator of the customer only, and one who also belongs to another customer that stays.
  let soloId: string;
  let soloToken: string;
  let bothId: string;
  let bothToken: string;
  const OTHER = "org_other_customer";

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

  async function call(
    method: string,
    path: string,
    as: string | null,
    body?: unknown,
    headers: Record<string, string> = { "Idempotency-Key": randomUUID() },
  ): Promise<{ status: number; body: Json }> {
    const res = await fetch(`${app.baseUrl!}${path}`, {
      method,
      headers: { ...(as ? { Authorization: `Bearer ${as}` } : {}), "Content-Type": "application/json", ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const raw = await res.text();
    return { status: res.status, body: raw ? (JSON.parse(raw) as Json) : {} };
  }

  const remove = (id: string, as: string | null, body: unknown = { confirmName: NAME }) =>
    call("DELETE", `/v1/admin/customer-account/${id}`, as, body);

  /** A member with a password, added the way the invitation flow leaves one: a user, a membership, a role. */
  async function addMember(email: string, role: string, org: string): Promise<{ id: string; token: string }> {
    const id = `usr_${randomUUID()}`;
    await dbClient.db.insert(users).values({ id, email, name: email, passwordHash: await hashPassword(PW) });
    await join(id, org, role);
    return { id, token: await login(email, PW) };
  }
  async function join(userId: string, org: string, role: string): Promise<void> {
    const membershipId = `mem_${randomUUID()}`;
    await dbClient.db.insert(memberships).values({ id: membershipId, organizationId: org, userId });
    await dbClient.db.insert(membershipRoles).values({ id: `mrl_${randomUUID()}`, membershipId, roleId: role });
  }

  const count = async (table: string, org = orgId): Promise<number> =>
    ((await dbClient.db.execute(sql.raw(`SELECT count(*)::int AS n FROM ${table} WHERE organization_id = '${org}'`))).rows[0] as { n: number }).n;
  /** Every table the removal empties, with its rows of the customer. */
  const REMOVED = [
    "memberships",
    "host_allocations",
    "resource_quotas",
    "quota_reservations",
    "resource_grants",
    "support_access_grants",
    "encrypted_secrets",
    "notification_channels",
    "hosting_admin_scopes",
  ] as const;
  const removedCounts = async (org = orgId) => Object.fromEntries(await Promise.all(REMOVED.map(async (t) => [t, await count(t, org)])));
  const live = async (): Promise<boolean> =>
    (await dbClient.db.select({ at: organizations.deletedAt }).from(organizations).where(eq(organizations.id, orgId)))[0]!.at === null;
  const audit = async () => (await dbClient.db.select().from(auditEvents)).sort((a, b) => a.id.localeCompare(b.id));
  const userRow = async (id: string) => (await dbClient.db.select().from(users).where(eq(users.id, id)))[0]!;
  const sessionsOpen = async (id: string): Promise<number> =>
    (await dbClient.db.select().from(userSessions).where(eq(userSessions.userId, id))).filter((s) => s.revokedAt === null).length;

  async function seedStaleRows(): Promise<void> {
    const key = ((await dbClient.db.execute(sql`SELECT key FROM permissions LIMIT 1`)).rows as { key: string }[])[0]!.key;
    const [installation] = await dbClient.db.select().from(platformInstallations);
    const [quota] = await dbClient.db.select().from(resourceQuotas).where(eq(resourceQuotas.organizationId, orgId));
    await dbClient.db.insert(resourceGrants).values({
      id: `rgr_${randomUUID()}`,
      organizationId: orgId,
      principalUserId: soloId,
      resourceId: "site_x",
      permission: key as never,
    });
    await dbClient.db.insert(supportAccessGrants).values({
      id: `sag_${randomUUID()}`,
      organizationId: orgId,
      operatorUserId: adminId,
      approvedByUserId: ownerId,
      permissions: [key as never],
      reason: "look at the site",
      expiresAt: new Date(Date.now() + 3_600_000),
    });
    await dbClient.db.insert(encryptedSecrets).values({
      id: `sec_${randomUUID()}`,
      organizationId: orgId,
      secretKey: "SMTP_PASSWORD",
      ciphertextBase64: "c",
      ivBase64: "i",
      authTagBase64: "t",
    });
    await dbClient.db.insert(notificationChannels).values({
      id: `nch_${randomUUID()}`,
      organizationId: orgId,
      kind: "webhook",
      groups: ["availability"],
      displayHost: "hooks.example",
      configCiphertextBase64: "c",
      configIvBase64: "i",
      configAuthTagBase64: "t",
    });
    await dbClient.db.insert(quotaReservations).values({
      id: `qrs_${randomUUID()}`,
      organizationId: orgId,
      resourceQuotaId: quota!.id,
      idempotencyKey: `res_${randomUUID()}`,
      expiresAt: new Date(Date.now() + 3_600_000),
    });
    await dbClient.db.insert(hostingAdminScopes).values({
      id: `has_${randomUUID()}`,
      userId: adminId,
      organizationId: orgId,
      installationId: installation!.id,
    });
  }

  async function operation(status: string, resourceType = "site"): Promise<void> {
    await dbClient.db.insert(operations).values({
      id: `op_${randomUUID()}`,
      organizationId: orgId,
      kind: "site.deploy",
      status: status as never,
      resourceType: resourceType as never,
      resourceId: `site_${randomUUID()}`,
    });
  }

  async function application(deleted: boolean): Promise<string> {
    const id = randomUUID().slice(0, 8);
    const hash = `'${"a".repeat(64)}'`;
    const run = (text: string) => dbClient.db.execute(sql.raw(text));
    await run(`INSERT INTO app_templates (id, slug, name, category) VALUES ('atpl_${id}','t-${id}','T ${id}','web')`);
    await run(
      `INSERT INTO app_template_versions (id, template_id, version_number, source, spec_version, compiled_schema, spec_hash)
        VALUES ('atv_${id}','atpl_${id}',1,'x',1,'{}',${hash})`,
    );
    await run(
      `INSERT INTO app_stacks (id, organization_id, host_allocation_id, template_id, template_version_id, name, status, deleted_at)
        SELECT 'stk_${id}', '${orgId}', id, 'atpl_${id}', 'atv_${id}', 'App ${id}', '${deleted ? "deleted" : "running"}', ${deleted ? "NOW()" : "NULL"}
        FROM host_allocations WHERE organization_id = '${orgId}'`,
    );
    return `stk_${id}`;
  }

  /**
   * What an application deleted without its data leaves: the volume still on the server (status retained), the secret
   * versions that volume needs, and the revision and deployment history they belong to.
   */
  async function dataLeftBehind(stackId: string, volumeKey = "data"): Promise<void> {
    const run = (text: string) => dbClient.db.execute(sql.raw(text));
    const hash = `'${"b".repeat(64)}'`;
    await run(
      `INSERT INTO app_stack_volumes (stack_id, organization_id, volume_key, retention_policy, status)
        VALUES ('${stackId}', '${orgId}', '${volumeKey}', 'retain', 'retained')`,
    );
    for (const version of [1, 2]) {
      await run(
        `INSERT INTO app_stack_secrets (id, stack_id, organization_id, parameter_key, version, ciphertext_base64, iv_base64, auth_tag_base64)
          VALUES ('ass_${stackId}_${version}', '${stackId}', '${orgId}', 'db_password', ${version}, 'c', 'i', 't')`,
      );
    }
    await run(
      `INSERT INTO app_stack_revisions (id, stack_id, organization_id, revision_number, template_version_id, plan, plan_hash, component_count, cpu_milli, memory_bytes)
        SELECT 'asr_${stackId}', id, organization_id, 1, template_version_id, '{}'::jsonb, ${hash}, 1, 0, 0 FROM app_stacks WHERE id = '${stackId}'`,
    );
    await run(
      `INSERT INTO app_stack_deployments (id, stack_id, organization_id, operation_id, revision_id, status)
        VALUES ('asd_${stackId}', '${stackId}', '${orgId}', 'op_${stackId}', 'asr_${stackId}', 'succeeded')`,
    );
  }
  /** The rows of one application's data and history, by table. */
  async function stackRows(stackId: string): Promise<Record<string, number>> {
    const out: Record<string, number> = {};
    for (const table of ["app_stacks", "app_stack_volumes", "app_stack_secrets", "app_stack_revisions", "app_stack_deployments"]) {
      const column = table === "app_stacks" ? "id" : "stack_id";
      out[table] = ((await dbClient.db.execute(sql.raw(`SELECT count(*)::int AS n FROM ${table} WHERE ${column} = '${stackId}'`))).rows[0] as { n: number }).n;
    }
    return out;
  }

  /** The reasons of a refusal, in the order the answer lists them. */
  const reasons = (res: { body: Json }): string[] => (res.body.error.details as Json[]).map((d) => d.reason as string);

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
      recoverUnknownOnStart: false,
      appFeatures: { applicationTemplatesAvailable: true, applicationStacksAvailable: true },
    });
    adminToken = await login("admin@x.it", PW, admin.totpSecretBase32);
    const created = await call("POST", "/v1/admin/customer-account", adminToken, {
      organizationName: NAME,
      ownerEmail: "mario@hotel.it",
      ownerName: "Mario",
    });
    orgId = created.body.data.organizationId as string;
    ownerId = created.body.data.userId as string;
    await skipPasswordChange(dbClient.db, "mario@hotel.it");
    ownerToken = await login("mario@hotel.it", created.body.data.temporaryPassword as string);
    // Another customer that stays: it holds no host allocation, only members.
    const [installation] = await dbClient.db.select().from(platformInstallations);
    await dbClient.db
      .insert(organizations)
      .values({ id: OTHER, platformInstallationId: installation!.id, name: "Other", slug: "other-0001" });
    ({ id: soloId, token: soloToken } = await addMember("solo@hotel.it", "role_customer_collaborator", orgId));
    ({ id: bothId, token: bothToken } = await addMember("both@hotel.it", "role_customer_collaborator", orgId));
    await join(bothId, OTHER, "role_customer_collaborator");
  });

  afterEach(async () => {
    await app.close();
    await dbClient.close();
  });

  it("refuses a person who is not a server administrator, and removes nothing", async () => {
    const before = await removedCounts();
    expect((await remove(orgId, ownerToken)).status).toBe(403);
    expect((await remove(orgId, soloToken)).status).toBe(403);
    expect((await remove(orgId, null)).status).toBe(401);
    expect(await live()).toBe(true);
    expect(await removedCounts()).toEqual(before);
    expect((await userRow(ownerId)).userStatus).toBe("active");
  });

  it("refuses a request without an Idempotency-Key, as the delete of a site does", async () => {
    const res = await call("DELETE", `/v1/admin/customer-account/${orgId}`, adminToken, { confirmName: NAME }, {});
    expect(res.status).toBe(400);
    expect(res.body.error.details[0].reason).toBe("MISSING_IDEMPOTENCY_KEY");
    expect(await live()).toBe(true);
  });

  it("refuses a name that is not the customer's name, whatever else is sent, and removes nothing", async () => {
    const before = await removedCounts();
    for (const body of [{ confirmName: "hotel mario" }, { confirmName: "" }, {}, null]) {
      const res = await remove(orgId, adminToken, body);
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(res.body.error.code).toBe("VALIDATION_ERROR");
    }
    const bodyless = await call("DELETE", `/v1/admin/customer-account/${orgId}`, adminToken);
    expect(bodyless.status).toBe(400);
    const wrong = await remove(orgId, adminToken, { confirmName: "Hotel Luigi" });
    expect(wrong.status).toBe(400);
    expect(wrong.body.error.details[0]).toMatchObject({ field: "confirmName" });
    expect(wrong.body.error.message).toBe("Type the exact name of the customer to remove it.");
    expect(await live()).toBe(true);
    expect(await removedCounts()).toEqual(before);
  });

  it("accepts the name with spaces around it, as a site's name is accepted", async () => {
    expect((await remove(orgId, adminToken, { confirmName: `  ${NAME}  ` })).status).toBe(200);
  });

  it("answers 404 to an id that is no customer: unknown, the platform's own, or an id of another kind", async () => {
    for (const id of ["org_nobody", "org_platform_ops", adminId]) {
      const res = await remove(id, adminToken);
      expect(res.status, id).toBe(404);
      expect(res.body.error.code).toBe("NOT_FOUND");
    }
    expect(await live()).toBe(true);
  });

  it("refuses a customer that still has a site, and says to delete the sites first", async () => {
    const site = await call("POST", "/v1/admin/sites", adminToken, { ...SITE, ownerOrganizationId: orgId });
    expect(site.status).toBe(202);
    await app.outboxWorker.processPendingOnce();
    const before = await removedCounts();
    const res = await remove(orgId, adminToken);
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe("RESOURCE_LOCKED");
    expect(reasons(res)).toEqual(["has_sites"]);
    expect(res.body.error.message).toMatch(/delete.*sites.*first/i);
    expect(await live()).toBe(true);
    expect(await removedCounts()).toEqual(before);
    expect((await userRow(ownerId)).userStatus).toBe("active");
    expect(await sessionsOpen(ownerId)).toBeGreaterThan(0);
  });

  it("refuses a customer that still has an application, a certificate or an open operation, each with its reason", async () => {
    await application(false);
    let res = await remove(orgId, adminToken);
    expect([res.status, reasons(res)]).toEqual([409, ["has_applications"]]);
    expect(res.body.error.message).toMatch(/applications.*first/i);

    await dbClient.db.insert(tlsCertificates).values({ id: `cert_${randomUUID()}`, organizationId: orgId, name: "hotel.it" });
    res = await remove(orgId, adminToken);
    expect(reasons(res)).toEqual(["has_applications", "has_certificates"]);

    for (const status of ["queued", "processing", "accepted", "reconciling", "unknown"]) {
      await operation(status);
    }
    res = await remove(orgId, adminToken);
    expect(res.status).toBe(409);
    expect(reasons(res)).toEqual(["has_applications", "has_certificates", "operation_open"]);
    expect(await live()).toBe(true);
    expect(await count("memberships")).toBe(3);
  });

  it("refuses for an open operation alone, of any kind of resource, and not for a closed one", async () => {
    for (const status of ["queued", "processing", "accepted", "reconciling", "unknown"]) {
      await operation(status, "host");
      const res = await remove(orgId, adminToken);
      expect([status, res.status, reasons(res)]).toEqual([status, 409, ["operation_open"]]);
      await dbClient.db.delete(operations).where(eq(operations.organizationId, orgId));
    }
    for (const status of ["succeeded", "failed", "cancelled"]) await operation(status);
    expect((await remove(orgId, adminToken)).status).toBe(200);
  });

  it("removes the customer: what lets a person in or a program act is gone, the row, the history and the audit rows stay", async () => {
    await seedStaleRows();
    await application(true);
    await operation("succeeded");
    expect(await count("app_stacks")).toBe(1);
    const before = await removedCounts();
    for (const table of REMOVED) expect(before[table], table).toBeGreaterThan(0);
    const auditBefore = await audit();
    const operationsBefore = await dbClient.db.select().from(operations).where(eq(operations.organizationId, orgId));

    const res = await remove(orgId, adminToken);
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({ organizationId: orgId });

    expect(await removedCounts()).toEqual(Object.fromEntries(REMOVED.map((t) => [t, 0])));
    expect(await count("app_stacks")).toBe(0);
    // Other customers' rows and the member of two customers' other membership are untouched.
    expect(await count("memberships", OTHER)).toBe(1);
    // The organization stays, marked, with its name; closed operations stay.
    const [row] = await dbClient.db.select().from(organizations).where(eq(organizations.id, orgId));
    expect(row!.deletedAt).toBeInstanceOf(Date);
    expect(row!.name).toBe(NAME);
    expect(await dbClient.db.select().from(operations).where(eq(operations.organizationId, orgId))).toEqual(operationsBefore);
    // The audit log: every row as before, and one new row written by the removal.
    const auditAfter = await audit();
    const added = auditAfter.filter((r) => !auditBefore.some((b) => b.id === r.id));
    expect(auditAfter.filter((r) => auditBefore.some((b) => b.id === r.id))).toEqual(auditBefore);
    expect(added).toHaveLength(1);
    expect(added[0]).toMatchObject({
      action: "admin.customer.delete",
      actorId: adminId,
      organizationId: orgId,
      targetType: "organization",
      targetId: orgId,
    });
    expect(added[0]!.details).toMatchObject({ outcome: "succeeded", organizationName: NAME });
    // The activity log still reads every row of the customer, by its id.
    const log = await call("GET", `/v1/admin/audit?organizationId=${orgId}&limit=100`, adminToken);
    expect(log.status).toBe(200);
    expect((log.body.data as Json[]).map((r) => r.action)).toEqual(
      expect.arrayContaining(["admin.customer_account.create", "admin.customer.delete"]),
    );
    expect((log.body.data as Json[]).filter((r) => r.organizationId === orgId)).toHaveLength(
      auditAfter.filter((r) => r.organizationId === orgId).length,
    );
  });

  it("leaves the backups of the sites and applications it had deleted where they are, for their own retention", async () => {
    await application(true);
    const run = (text: string) => dbClient.db.execute(sql.raw(text));
    await run(`INSERT INTO site_backups (id, site_id, kind, status) VALUES ('sbk_gone', 'site_gone', 'nightly', 'succeeded')`);
    await run(
      `INSERT INTO app_stack_backups (id, stack_id, organization_id, kind, status, operation_id, volume_keys)
        SELECT 'asb_gone', id, organization_id, 'manual', 'succeeded', 'op_asb_gone', '[]'::jsonb FROM app_stacks WHERE organization_id = '${orgId}'`,
    );
    const [stack] = (await run(`SELECT id FROM app_stacks WHERE organization_id = '${orgId}'`)).rows as { id: string }[];
    expect((await remove(orgId, adminToken)).status).toBe(200);

    // The rows that name the snapshots in the backup repository stay, with no link to the customer or to the application.
    const total = async (table: string) =>
      ((await run(`SELECT count(*)::int AS n FROM ${table}`)).rows[0] as { n: number }).n;
    expect(await total("site_backups")).toBe(1);
    expect(await total("app_stack_backups")).toBe(1);
    // The nightly clean-up still finds the application's backups and treats them as those of a deleted application.
    const scopes = await listAppStackBackupRetentionScopes(dbClient.db);
    expect(scopes).toEqual([{ stackId: stack!.id, organizationId: orgId, live: false }]);
  });

  it("keeps the record of the data a deleted application still has on the server: its row, volume, secrets and history", async () => {
    await seedStaleRows();
    const run = (text: string) => dbClient.db.execute(sql.raw(text));
    const kept = await application(true);
    await dataLeftBehind(kept);
    // Deleted with its data: its volume is gone, and so are its secrets and history with the customer.
    const gone = await application(true);
    await run(
      `INSERT INTO app_stack_volumes (stack_id, organization_id, volume_key, retention_policy, status) VALUES ('${gone}', '${orgId}', 'data', 'destroy', 'removed')`,
    );
    const before = await stackRows(kept);
    expect(before).toEqual({ app_stacks: 1, app_stack_volumes: 1, app_stack_secrets: 2, app_stack_revisions: 1, app_stack_deployments: 1 });

    expect((await remove(orgId, adminToken)).status).toBe(200);

    expect(await stackRows(kept)).toEqual(before);
    expect(await stackRows(gone)).toEqual({ app_stacks: 0, app_stack_volumes: 0, app_stack_secrets: 0, app_stack_revisions: 0, app_stack_deployments: 0 });
    // The application stays deleted: nobody gets it back, and the runbook's query still finds its volume.
    const [row] = (await run(`SELECT status, deleted_at IS NOT NULL AS deleted FROM app_stacks WHERE id = '${kept}'`)).rows as { status: string; deleted: boolean }[];
    expect(row).toEqual({ status: "deleted", deleted: true });
    const found = (
      await run(
        "select v.stack_id, v.volume_key, s.status from app_stack_volumes v join app_stacks s on s.id = v.stack_id where v.status = 'retained'",
      )
    ).rows;
    expect(found).toEqual([{ stack_id: kept, volume_key: "data", status: "deleted" }]);
    // The secrets of an application live in their own table: the customer's other secrets go, these stay.
    expect(await count("encrypted_secrets")).toBe(0);
    // Everything else that lets a person in or holds the customer's private values is gone, as for any customer.
    const after = await removedCounts();
    expect(after).toEqual({ ...Object.fromEntries(REMOVED.map((t) => [t, 0])), host_allocations: 1 });
    // The slot the stack's record points at stays, released: the server is free for a new customer.
    const [slot] = (await run(`SELECT status FROM host_allocations WHERE organization_id = '${orgId}'`)).rows as { status: string }[];
    expect(slot!.status).toBe("released");
    const created = await call("POST", "/v1/admin/customer-account", adminToken, {
      organizationName: "Hotel Luigi",
      ownerEmail: "luigi@hotel.it",
      ownerName: "Luigi",
    });
    expect(created.status).toBe(201);
  });

  it("shows nobody the kept application: not the customer's routes, not the administrator's lists or pages", async () => {
    const kept = await application(true);
    await dataLeftBehind(kept);
    const [template] = (await dbClient.db.execute(sql.raw(`SELECT template_id FROM app_stacks WHERE id = '${kept}'`))).rows as { template_id: string }[];
    expect((await remove(orgId, adminToken)).status).toBe(200);

    for (const path of ["/v1/admin/app-stacks", `/v1/admin/app-templates/${template!.template_id}/usage`]) {
      const res = await call("GET", path, adminToken);
      expect([path, res.status]).toEqual([path, 200]);
      expect(JSON.stringify(res.body), path).not.toContain(kept);
    }
    // The released slot the stack points at is not listed either: the customer is not on the server any more.
    const allocations = await call("GET", "/v1/allocations", adminToken);
    expect((allocations.body.data as Json[]).map((a) => a.organizationId)).not.toContain(orgId);
    expect((await call("GET", `/v1/admin/app-stacks/${kept}`, adminToken)).status).toBe(404);
    const both = await login("both@hotel.it", PW);
    for (const token of [adminToken, both]) {
      expect((await call("GET", `/v1/organizations/${orgId}/app-stacks`, token)).status).toBe(404);
      expect((await call("GET", `/v1/organizations/${orgId}/app-stacks/${kept}`, token)).status).toBe(404);
    }
  });

  it("adds no member to a customer that is removed: an invitation finds it gone, whenever the removal commits", async () => {
    // A server administrator who also holds a membership passes the checks of the route with that membership.
    await join(adminId, orgId, "role_customer_owner");
    const invite = (email: string) => call("POST", `/v1/organizations/${orgId}/invitations`, adminToken, { email, role: "customer_collaborator" });
    const people = async () => ({
      memberships: await count("memberships"),
      users: ((await dbClient.db.execute(sql`SELECT count(*)::int AS n FROM users`)).rows[0] as { n: number }).n,
    });

    // The removal commits after the route checked the caller and before it wrote anything.
    const original = app.authz.requirePlatformPermission.bind(app.authz);
    vi.spyOn(app.authz, "requirePlatformPermission").mockImplementationOnce(async (...args) => {
      const result = await original(...args);
      await dbClient.db.transaction((tx) =>
        removeCustomerTransactional(tx as unknown as HostingPanelDatabase, { organizationId: orgId, confirmName: NAME }),
      );
      return result;
    });
    const before = await people();
    const raced = await invite("late@hotel.it");
    expect(raced.status).toBe(404);
    expect(raced.body.error.code).toBe("NOT_FOUND");
    expect(await count("memberships")).toBe(0);
    expect((await people()).users).toBe(before.users);

    // The same for a customer already removed whose stale membership still lets the administrator through the checks.
    await dbClient.db.execute(sql.raw("UPDATE organizations SET deleted_at = NULL WHERE id = '" + orgId + "'"));
    await join(adminId, orgId, "role_customer_owner");
    await dbClient.db.execute(sql.raw("UPDATE organizations SET deleted_at = NOW() WHERE id = '" + orgId + "'"));
    const afterJoin = await people();
    const stale = await invite("later@hotel.it");
    expect(stale.status).toBe(404);
    expect(await people()).toEqual(afterJoin);
  });

  it("ends every session of every member, disables a member who belongs to no other customer, and keeps the others", async () => {
    expect(await sessionsOpen(ownerId)).toBeGreaterThan(0);
    expect((await remove(orgId, adminToken)).status).toBe(200);
    for (const id of [ownerId, soloId, bothId]) expect(await sessionsOpen(id), id).toBe(0);
    expect((await userRow(ownerId)).userStatus).toBe("disabled");
    expect((await userRow(soloId)).userStatus).toBe("disabled");
    // The one who also belongs to a customer that stays is still active, with that membership.
    expect((await userRow(bothId)).userStatus).toBe("active");
    expect(await count("memberships", OTHER)).toBe(1);
    // The server administrator is no member and is not touched.
    expect((await userRow(adminId)).userStatus).toBe("active");
    expect(await sessionsOpen(adminId)).toBeGreaterThan(0);
  });

  it("holds the user row of every person whose sessions it ends before it writes the first session, as a reset confirm does (#436)", async () => {
    // A reset confirm locks the user row and then ends the sessions; a removal that ends a session first and then asks for
    // that user row waits on the reset while the reset waits on the session: PostgreSQL aborts one with 40P01. The test
    // database has one connection, so two transactions cannot meet here; the trigger refuses a session write unless this
    // transaction already holds the user row (it wrote the row, or it holds the lock, the lock-only xmax of the row).
    await dbClient.db.insert(userSessions).values({ id: `ses_${randomUUID()}`, userId: soloId, expiresAt: new Date(Date.now() + 3_600_000) });
    await dbClient.db.execute(
      sql.raw(`CREATE OR REPLACE FUNCTION hp_test_session_after_user() RETURNS trigger AS $$
        DECLARE me text := pg_current_xact_id()::xid::text; held boolean;
        BEGIN
          SELECT xmin::text = me OR xmax::text = me INTO held FROM users WHERE id = NEW.user_id;
          IF NOT COALESCE(held, false) THEN RAISE EXCEPTION 'session of % written before its user row is held', NEW.user_id; END IF;
          RETURN NEW;
        END; $$ LANGUAGE plpgsql`),
    );
    await dbClient.db.execute(sql.raw("CREATE TRIGGER hp_test_session_after_user BEFORE UPDATE ON user_sessions FOR EACH ROW EXECUTE FUNCTION hp_test_session_after_user()"));
    // Only this person's session proves the lock: the disable writes the others' user rows before their sessions.
    expect(await sessionsOpen(bothId)).toBeGreaterThan(0);

    const removed = await dbClient.db.transaction((tx) =>
      removeCustomerTransactional(tx as unknown as HostingPanelDatabase, { organizationId: orgId, confirmName: NAME }),
    );

    // The person who belongs to another customer has no user row write, only the lock: the session is still ended.
    expect([...removed.disabledUserIds].sort()).toEqual([ownerId, soloId].sort());
    for (const id of [ownerId, soloId, bothId]) expect(await sessionsOpen(id), id).toBe(0);
    expect((await userRow(bothId)).userStatus).toBe("active");
    expect(await live()).toBe(false);
  });

  it("stops the old sessions and the sign-in of the members, and the removed customer's routes answer 404", async () => {
    const own = `/v1/organizations/${orgId}/sites`;
    expect((await call("GET", own, ownerToken)).status).toBe(200);
    expect((await remove(orgId, adminToken)).status).toBe(200);
    for (const token of [ownerToken, soloToken, bothToken]) {
      expect((await call("GET", own, token)).status).toBe(401);
    }
    for (const email of ["mario@hotel.it", "solo@hotel.it"]) {
      const res = await call("POST", "/v1/auth/login", null, { email, password: PW });
      expect([401, 403], email).toContain(res.status);
      expect(res.body.data?.accessToken).toBeUndefined();
    }
    // The member of another customer signs in again, and the removed customer is not theirs any more.
    const again = await login("both@hotel.it", PW);
    expect((await call("GET", own, again)).status).toBe(404);
    expect((await call("GET", `/v1/organizations/${orgId}`, adminToken)).status).toBe(404);
    expect((await call("GET", own, adminToken)).status).toBe(404);
    const limits: Record<string, Json> = {
      "site-limit": { maxSites: 1 },
      "app-stack-limit": { maxAppStacks: 1 },
      "resource-limits": { maxCpuMilli: 1000, maxMemoryBytes: 1073741824 },
    };
    for (const [limit, body] of Object.entries(limits)) {
      expect((await call("PATCH", `/v1/admin/organizations/${orgId}/${limit}`, adminToken, body)).status, limit).toBe(404);
    }
  });

  it("hides the customer from every administrator list, and lists its former members as belonging to no customer", async () => {
    const users0 = (await call("GET", "/v1/admin/users", adminToken)).body.data as Json[];
    expect(users0.find((u) => u.id === ownerId)!.organizationId).toBe(orgId);
    expect((await call("GET", "/v1/admin/sites", adminToken)).body.data.customers.map((c: Json) => c.organizationId)).toContain(orgId);

    expect((await remove(orgId, adminToken)).status).toBe(200);

    const sites = await call("GET", "/v1/admin/sites", adminToken);
    expect(sites.body.data.customers.map((c: Json) => c.organizationId)).not.toContain(orgId);
    expect(JSON.stringify(sites.body)).not.toContain(NAME);
    const allocations = await call("GET", "/v1/allocations", adminToken);
    expect((allocations.body.data as Json[]).map((a) => a.organizationId)).not.toContain(orgId);
    const listed = (await call("GET", "/v1/admin/users", adminToken)).body.data as Json[];
    expect(listed.find((u) => u.id === ownerId)).toMatchObject({ status: "disabled", organizationId: null });
    expect(listed.find((u) => u.id === bothId)).toMatchObject({ status: "active", organizationId: OTHER });
    expect(listed.find((u) => u.id === adminId)!.organizationId).toBeNull();
  });

  it("answers 404 to a second removal, and the server takes a new customer afterwards", async () => {
    expect((await remove(orgId, adminToken)).status).toBe(200);
    const second = await remove(orgId, adminToken);
    expect(second.status).toBe(404);
    expect(second.body.error.code).toBe("NOT_FOUND");

    const created = await call("POST", "/v1/admin/customer-account", adminToken, {
      organizationName: NAME,
      ownerEmail: "new@hotel.it",
      ownerName: "New",
    });
    expect(created.status).toBe(201);
    expect(created.body.data.organizationId).not.toBe(orgId);
    expect(await count("host_allocations", created.body.data.organizationId as string)).toBe(1);
    // The new customer can be removed in turn, and its slot is free again.
    expect((await remove(created.body.data.organizationId, adminToken)).status).toBe(200);
  });

  it("refuses to allocate a server to a removed customer, writes nothing, and the server still takes a new customer", async () => {
    const hostId = (
      (await dbClient.db.execute(sql.raw(`SELECT host_id FROM host_allocations WHERE organization_id = '${orgId}'`))).rows[0] as { host_id: string }
    ).host_id;
    expect((await remove(orgId, adminToken)).status).toBe(200);
    const total = async (table: string): Promise<number> =>
      ((await dbClient.db.execute(sql.raw(`SELECT count(*)::int AS n FROM ${table}`))).rows[0] as { n: number }).n;
    const before = { allocations: await total("host_allocations"), quotas: await total("resource_quotas"), audit: (await audit()).length };

    for (const hostingMode of ["dedicated", "shared"]) {
      const res = await call("POST", `/v1/hosts/${hostId}/allocations`, adminToken, { organizationId: orgId, hostingMode });
      expect(res.status, hostingMode).toBe(404);
      expect(res.body.error.code).toBe("NOT_FOUND");
    }
    expect({ allocations: await total("host_allocations"), quotas: await total("resource_quotas"), audit: (await audit()).length }).toEqual(before);
    expect(await removedCounts()).toEqual(Object.fromEntries(REMOVED.map((t) => [t, 0])));

    // The server is not held by the removed customer: a new customer is allocated on it.
    const created = await call("POST", "/v1/admin/customer-account", adminToken, {
      organizationName: NAME,
      ownerEmail: "new@hotel.it",
      ownerName: "New",
    });
    expect(created.status).toBe(201);
    expect(await count("host_allocations", created.body.data.organizationId as string)).toBe(1);
  });

  // Issue #403: the address of a person of a removed customer is no longer lost.
  const createCustomer = (ownerEmail: string, ownerName = "Luigi Verdi") =>
    call("POST", "/v1/admin/customer-account", adminToken, { organizationName: "Hotel Luigi", ownerEmail, ownerName });
  const sha256 = (value: string): string => createHash("sha256").update(value).digest("hex");

  it("gives a removed customer's address to a new customer: the account is taken over, and nothing of the old customer comes back (#403)", async () => {
    // What the removed owner left on the account: a second factor, a lock, and a reset link nobody used.
    const RESET_LINK = "reset-link-of-the-removed-owner";
    await dbClient.db
      .update(users)
      .set({
        passwordHash: await hashPassword(PW),
        mustChangePassword: false,
        totpCiphertextBase64: "c",
        totpIvBase64: "i",
        totpAuthTagBase64: "t",
        totpEnabledAt: new Date(),
        totpLastStep: 5_000_000,
        totpFailedCount: 2,
        failedLoginCount: 3,
        lockedUntil: new Date(Date.now() + 3_600_000),
      })
      .where(eq(users.id, ownerId));
    await dbClient.db.insert(passwordResetTokens).values({
      id: `prt_${randomUUID()}`,
      userId: ownerId,
      tokenHash: sha256(RESET_LINK),
      expiresAt: new Date(Date.now() + 1_800_000),
    });
    expect((await remove(orgId, adminToken)).status).toBe(200);
    expect((await userRow(ownerId)).userStatus).toBe("disabled");
    // A session still open on the disabled account (a row the removal did not see) must not survive the take-over.
    await dbClient.db.insert(userSessions).values({ id: `ses_${randomUUID()}`, userId: ownerId, expiresAt: new Date(Date.now() + 3_600_000) });
    expect(await sessionsOpen(ownerId)).toBe(1);

    const res = await createCustomer("Mario@Hotel.it", "Mario Bianchi");

    expect(res.status).toBe(201);
    const newOrgId = res.body.data.organizationId as string;
    const temporaryPassword = res.body.data.temporaryPassword as string;
    expect(newOrgId).not.toBe(orgId);
    // The row is the old one, owned by the new customer.
    expect(res.body.data.userId).toBe(ownerId);
    expect(await dbClient.db.select({ id: users.id }).from(users).where(eq(users.email, "mario@hotel.it"))).toEqual([{ id: ownerId }]);
    expect(await userRow(ownerId)).toMatchObject({
      userStatus: "active",
      name: "Mario Bianchi",
      platformRole: null,
      mustChangePassword: true,
      totpCiphertextBase64: null,
      totpIvBase64: null,
      totpAuthTagBase64: null,
      totpEnabledAt: null,
      totpLastStep: null,
      totpFailedCount: 0,
      failedLoginCount: 0,
      lockedUntil: null,
    });
    const held = await dbClient.db.select().from(memberships).where(eq(memberships.userId, ownerId));
    expect(held.filter((m) => m.organizationId === newOrgId)).toHaveLength(1);
    const [owner] = await dbClient.db.select().from(membershipRoles).where(eq(membershipRoles.membershipId, held.find((m) => m.organizationId === newOrgId)!.id));
    expect(owner!.roleId).toBe("role_customer_owner");
    expect(await count("host_allocations", newOrgId)).toBe(1);

    // Every way in the old account had is closed: the sessions, the reset link, the old password.
    expect(await sessionsOpen(ownerId)).toBe(0);
    const [link] = await dbClient.db.select().from(passwordResetTokens).where(eq(passwordResetTokens.tokenHash, sha256(RESET_LINK)));
    expect(link!.usedAt).toBeInstanceOf(Date);
    const spent = await call("POST", "/v1/auth/password-reset/confirm", null, { token: RESET_LINK, newPassword: "a-password-nobody-chose" });
    expect(spent.status).toBe(400);
    expect(spent.body.error.code).toBe("PASSWORD_RESET_INVALID");
    expect((await call("GET", "/v1/me", ownerToken)).status).toBe(401);
    // The new temporary password signs in, with no second factor asked, and must be changed.
    const signIn = await call("POST", "/v1/auth/login", null, { email: "mario@hotel.it", password: temporaryPassword });
    expect(signIn.status).toBe(200);
    expect(signIn.body.data.mustChangePassword).toBe(true);
    const me = await call("GET", "/v1/me", signIn.body.data.accessToken as string);
    expect(me.body.data.memberships.map((m: Json) => m.organizationId)).toEqual([newOrgId]);
    expect((await call("POST", "/v1/auth/login", null, { email: "mario@hotel.it", password: PW })).status).toBe(401);

    // The audit row says an account was reused, and carries no secret; the first customer's row says nothing of the kind.
    const creations = (await audit()).filter((r) => r.action === "admin.customer_account.create");
    const reused = creations.find((r) => r.organizationId === newOrgId)!;
    expect(reused).toMatchObject({ actorId: adminId, targetType: "user", targetId: ownerId });
    expect(reused.details).toMatchObject({ ownerEmail: "mario@hotel.it", reusedAccount: true });
    expect(JSON.stringify(await audit())).not.toContain(temporaryPassword);
    expect(creations.find((r) => r.organizationId === orgId)!.details).not.toHaveProperty("reusedAccount");
  });

  it("takes over the account of a former collaborator as well, and leaves the other people of the removed customer disabled (#403)", async () => {
    const mine = "/v1/me/change-requests";
    const proposal = { field: "name", value: "Former name", reason: "Private details", password: PW };
    expect((await call("POST", mine, soloToken, proposal)).status).toBe(204);
    const [{ id }] = (await call("GET", mine, soloToken)).body.data;
    expect((await remove(orgId, adminToken)).status).toBe(200);

    const res = await createCustomer("solo@hotel.it", "Solo Rossi");

    expect(res.status).toBe(201);
    expect(res.body.data.userId).toBe(soloId);
    expect(await userRow(soloId)).toMatchObject({ userStatus: "active", name: "Solo Rossi" });
    expect((await userRow(ownerId)).userStatus).toBe("disabled");
    expect((await userRow(bothId)).userStatus).toBe("active");
    expect(await dbClient.db.select().from(memberships).where(eq(memberships.userId, ownerId))).toHaveLength(0);
    await skipPasswordChange(dbClient.db, "solo@hotel.it");
    const replacement = await login("solo@hotel.it", res.body.data.temporaryPassword);
    expect((await call("GET", mine, replacement)).body.data).toEqual([]);
    expect((await call("POST", `${mine}/${id}/cancel`, replacement, {})).status).toBe(404);
    const history = (await call("GET", "/v1/admin/change-requests", adminToken)).body.data;
    expect(history).toContainEqual(expect.objectContaining({ id, status: "superseded" }));
    expect((await call("POST", `/v1/admin/change-requests/${id}/decision`, adminToken, { decision: "approve" })).status).toBe(409);
    expect((await userRow(soloId)).name).toBe("Solo Rossi");
  });

  it("still refuses an address that is not a removed customer's person, with the same answer and no change (#403)", async () => {
    const idleId = `usr_${randomUUID()}`;
    await dbClient.db.insert(users).values({ id: idleId, email: "idle@hotel.it", name: "Idle", passwordHash: await hashPassword(PW) });
    const second = await createServerAdmin(dbClient.db, KEY, { email: "second@x.it", name: "Second", password: PW });
    await dbClient.db.update(users).set({ userStatus: "disabled" }).where(eq(users.id, second.userId));
    expect((await remove(orgId, adminToken)).status).toBe(200);
    // Disabled, but a member of a customer that stays: not the person of a removed customer.
    await dbClient.db.update(users).set({ userStatus: "disabled" }).where(eq(users.id, bothId));

    const state = async () => ({
      users: await dbClient.db.select().from(users).orderBy(users.id),
      organizations: await dbClient.db.select().from(organizations).orderBy(organizations.id),
      memberships: await dbClient.db.select().from(memberships).orderBy(memberships.id),
      sessions: await dbClient.db.select().from(userSessions).orderBy(userSessions.id),
      audit: await audit(),
    });
    for (const email of ["idle@hotel.it", "both@hotel.it", "second@x.it", "admin@x.it"]) {
      const before = await state();
      const res = await createCustomer(email);
      expect([email, res.status, res.body.error.code, res.body.error.message]).toEqual([
        email,
        400,
        "VALIDATION_ERROR",
        "A user with this email already exists.",
      ]);
      expect(await state(), email).toEqual(before);
    }
    // The slot is still free: an address nobody has works.
    expect((await createCustomer("fresh@hotel.it")).status).toBe(201);
    expect((await userRow(idleId)).userStatus).toBe("active");
  });

  it("writes the creation of a customer and its audit row together: a row that cannot be written leaves the old account and the server as they were (#403)", async () => {
    expect((await remove(orgId, adminToken)).status).toBe(200);
    // A session still open on the disabled account, which the take-over would close.
    await dbClient.db.insert(userSessions).values({ id: `ses_${randomUUID()}`, userId: ownerId, expiresAt: new Date(Date.now() + 3_600_000) });
    const state = async () => ({
      users: await dbClient.db.select().from(users).orderBy(users.id),
      organizations: await dbClient.db.select().from(organizations).orderBy(organizations.id),
      memberships: await dbClient.db.select().from(memberships).orderBy(memberships.id),
      sessions: await dbClient.db.select().from(userSessions).orderBy(userSessions.id),
      allocations: await dbClient.db.execute(sql.raw("SELECT id, organization_id, status FROM host_allocations ORDER BY id")),
      audit: await audit(),
    });
    const before = await state();
    expect(await sessionsOpen(ownerId)).toBe(1);
    await dbClient.db.execute(
      sql.raw(`CREATE OR REPLACE FUNCTION hp_test_fail_audit() RETURNS trigger AS $$
        BEGIN IF NEW.action = 'admin.customer_account.create' THEN RAISE EXCEPTION 'audit refused'; END IF; RETURN NEW; END; $$ LANGUAGE plpgsql`),
    );
    await dbClient.db.execute(sql.raw("CREATE TRIGGER hp_test_fail_audit BEFORE INSERT ON audit_events FOR EACH ROW EXECUTE FUNCTION hp_test_fail_audit()"));

    for (const email of ["mario@hotel.it", "fresh@hotel.it"]) {
      const res = await createCustomer(email);
      expect(res.status, email).toBeGreaterThanOrEqual(500);
      expect(res.body.data, email).toBeUndefined();
      expect(await state(), email).toEqual(before);
    }
    expect((await userRow(ownerId)).userStatus).toBe("disabled");
    expect(await sessionsOpen(ownerId)).toBe(1);

    // Once the audit row can be written, the same request goes through.
    await dbClient.db.execute(sql.raw("DROP TRIGGER hp_test_fail_audit ON audit_events"));
    const done = await createCustomer("mario@hotel.it");
    expect(done.status).toBe(201);
    expect(done.body.data.userId).toBe(ownerId);
    expect((await audit()).filter((r) => r.action === "admin.customer_account.create" && r.targetId === ownerId)).toHaveLength(2);
  });

  it("writes the removal and its audit row together: a row that cannot be written leaves the customer as it was", async () => {
    await seedStaleRows();
    const before = await removedCounts();
    const auditBefore = await audit();
    await dbClient.db.execute(
      sql.raw(`CREATE OR REPLACE FUNCTION hp_test_fail_audit() RETURNS trigger AS $$
        BEGIN IF NEW.action = 'admin.customer.delete' THEN RAISE EXCEPTION 'audit refused'; END IF; RETURN NEW; END; $$ LANGUAGE plpgsql`),
    );
    await dbClient.db.execute(sql.raw("CREATE TRIGGER hp_test_fail_audit BEFORE INSERT ON audit_events FOR EACH ROW EXECUTE FUNCTION hp_test_fail_audit()"));
    const res = await remove(orgId, adminToken);
    expect(res.status).toBeGreaterThanOrEqual(500);
    expect(await live()).toBe(true);
    expect(await removedCounts()).toEqual(before);
    expect(await audit()).toEqual(auditBefore);
    for (const id of [ownerId, soloId, bothId]) expect((await userRow(id)).userStatus).toBe("active");
    expect(await sessionsOpen(ownerId)).toBeGreaterThan(0);
    expect((await call("GET", `/v1/organizations/${orgId}/sites`, ownerToken)).status).toBe(200);
    // Once the audit row can be written, the same request goes through.
    await dbClient.db.execute(sql.raw("DROP TRIGGER hp_test_fail_audit ON audit_events"));
    expect((await remove(orgId, adminToken)).status).toBe(200);
  });
});
