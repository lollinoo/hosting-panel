import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  adminTerminalSessions,
  auditEvents,
  closeTerminalSession,
  createDatabaseClient,
  eq,
  findTerminalSession,
  listOpenTerminalSessions,
  openAppTerminalSession,
  openTerminalSession,
  organizations,
  platformInstallations,
  schemaMigrations,
  sql,
  terminalSessionRef,
  users,
  type DatabaseClient,
} from "../src/index.js";

const sid = (n: number) => `term_${n.toString(16).padStart(32, "0")}`;
/** What the audit rows carry instead of the id: the first 16 hex digits of its SHA-256 (computed here, not by the code under test). */
const ref = (n: number) => createHash("sha256").update(sid(n)).digest("hex").slice(0, 16);
/** Every string value anywhere inside a value. */
const strings = (v: unknown): string[] =>
  typeof v === "string" ? [v] : v !== null && typeof v === "object" ? Object.values(v).flatMap(strings) : [];

describe("admin terminal sessions repository", () => {
  let client: DatabaseClient;
  const open = (n: number, siteId = `site_${n}`, userId = "u_admin") =>
    openTerminalSession(client.db, {
      id: sid(n), userId, siteId, organizationId: "org_a", containerName: `hp_svc_svc_${n}`,
      ipAddress: "192.0.2.10", userAgent: "vitest", requestId: `req_${n}`,
    });
  const openApp = (n: number, stackId = `stk_${n}`, componentKey = "web", userId = "u_admin") =>
    openAppTerminalSession(client.db, {
      id: sid(n), userId, stackId, componentKey, organizationId: "org_a", containerName: `hp_app_${stackId}_${componentKey}`,
      ipAddress: "192.0.2.10", userAgent: "vitest", requestId: `req_${n}`,
    });
  const audits = (action: string) => client.db.select().from(auditEvents).where(eq(auditEvents.action, action));
  const snapshot = async () => ({
    sessions: await client.db.select().from(adminTerminalSessions),
    audits: await client.db.select().from(auditEvents),
  });

  beforeEach(async () => {
    client = createDatabaseClient({ mode: "pglite" });
    await client.migrate();
    await client.db.insert(platformInstallations).values({ id: "pi_1", name: "Test" });
    await client.db.insert(organizations).values({ id: "org_a", platformInstallationId: "pi_1", name: "Org A", slug: "org-a" });
    await client.db.insert(users).values([
      { id: "u_admin", email: "admin@example.test", name: "Admin" },
      { id: "u_other", email: "other@example.test", name: "Other" },
    ]);
  });

  afterEach(async () => {
    await client.close();
  });

  it("applies migration 0016", async () => {
    const rows = await client.db.select().from(schemaMigrations);
    expect(rows.map((r) => r.filename)).toContain("0016_admin_terminal_sessions.sql");
  });

  it("open writes the row and one open audit row", async () => {
    expect(await open(1)).toBe("opened");
    const row = await findTerminalSession(client.db, sid(1), "u_admin");
    expect(row).toMatchObject({ id: sid(1), userId: "u_admin", siteId: "site_1", organizationId: "org_a", containerName: "hp_svc_svc_1", closedAt: null, closeReason: null });
    const rows = await audits("admin.terminal.open");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      actorId: "u_admin", actorType: "user", organizationId: "org_a", targetType: "site", targetId: "site_1",
      ipAddress: "192.0.2.10", userAgent: "vitest",
      details: { outcome: "succeeded", requestId: "req_1", sessionRef: ref(1), containerName: "hp_svc_svc_1" },
    });
    expect(await findTerminalSession(client.db, sid(1), "u_other")).toBeNull();
    expect((await listOpenTerminalSessions(client.db)).map((r) => r.id)).toEqual([sid(1)]);
  });

  // The id of a session is the one thing that lets a page type into it: the audit rows carry a short digest of it instead (#228).
  it("writes no id in the open and close rows of a site or of a component, only a reference", async () => {
    expect(await open(1)).toBe("opened");
    expect(await openApp(2, "stk_a", "web")).toBe("opened");
    expect(await closeTerminalSession(client.db, { id: sid(1), reason: "closed", endedAt: null, actorType: "user", requestId: "req_c" })).toBe(true);
    // A close written by the pass has no request.
    expect(await closeTerminalSession(client.db, { id: sid(2), reason: "idle", endedAt: null, actorType: "system" })).toBe(true);
    const written = [...(await audits("admin.terminal.open")), ...(await audits("admin.terminal.close"))];
    expect(written).toHaveLength(4);
    for (const row of written) {
      for (const n of [1, 2]) {
        expect(strings(row.details).filter((v) => v.includes(sid(n)) || v.includes(sid(n).slice("term_".length)))).toEqual([]);
        expect(JSON.stringify(row)).not.toContain(sid(n).slice("term_".length));
      }
      expect(Object.keys(row.details as object)).not.toContain("sessionId");
    }
  });

  it("gives the open and the close of one session the same reference, and two sessions two references", async () => {
    await open(1);
    await openApp(2, "stk_a", "web");
    await closeTerminalSession(client.db, { id: sid(1), reason: "closed", endedAt: null, actorType: "user", requestId: "req_c" });
    await closeTerminalSession(client.db, { id: sid(2), reason: "idle", endedAt: null, actorType: "system" });
    const refOf = async (action: string, targetId: string) =>
      ((await audits(action)).find((r) => r.targetId === targetId)?.details as { sessionRef?: unknown } | undefined)?.sessionRef;
    expect(await refOf("admin.terminal.open", "site_1")).toMatch(/^[0-9a-f]{16}$/);
    expect(await refOf("admin.terminal.close", "site_1")).toBe(await refOf("admin.terminal.open", "site_1"));
    expect(await refOf("admin.terminal.close", "stk_a")).toBe(await refOf("admin.terminal.open", "stk_a"));
    expect(await refOf("admin.terminal.open", "site_1")).toBe(ref(1));
    expect(await refOf("admin.terminal.open", "stk_a")).toBe(ref(2));
    expect(ref(1)).not.toBe(ref(2));
  });

  it("terminalSessionRef is the first 16 hex digits of the SHA-256 of the id", () => {
    expect(terminalSessionRef("abc")).toBe("ba7816bf8f01cfea");
    expect(terminalSessionRef(sid(1))).toBe(ref(1));
    expect(terminalSessionRef(sid(1))).not.toBe(terminalSessionRef(sid(2)));
  });

  it("refuses a second session on a site and a fifth on the server, writing nothing", async () => {
    expect(await open(1, "site_x")).toBe("opened");
    const before = await snapshot();
    expect(await open(2, "site_x")).toBe("site_busy");
    expect(await snapshot()).toEqual(before);
    for (const n of [3, 4, 5]) expect(await open(n)).toBe("opened");
    const full = await snapshot();
    expect(await open(6)).toBe("server_full");
    expect(await snapshot()).toEqual(full);
  });

  it("closes once: true then false, one close row with the duration", async () => {
    await open(1);
    await client.db.execute(sql`UPDATE admin_terminal_sessions SET opened_at = '2026-11-17T10:00:00Z' WHERE id = ${sid(1)}`);
    const endedAt = new Date("2026-11-17T10:01:30.400Z");
    expect(await closeTerminalSession(client.db, { id: sid(1), reason: "idle", endedAt, actorType: "system" })).toBe(true);
    expect(await closeTerminalSession(client.db, { id: sid(1), reason: "closed", endedAt: null, actorType: "user", requestId: "req_c" })).toBe(false);
    const rows = await audits("admin.terminal.close");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      actorId: "u_admin", actorType: "system", organizationId: "org_a", targetType: "site", targetId: "site_1",
      details: { outcome: "succeeded", sessionRef: ref(1), containerName: "hp_svc_svc_1", reason: "idle", durationSeconds: 90 },
    });
    const row = await findTerminalSession(client.db, sid(1), "u_admin");
    expect(row?.closeReason).toBe("idle");
    expect(row?.closedAt?.toISOString()).toBe(endedAt.toISOString());
    expect(await listOpenTerminalSessions(client.db)).toEqual([]);
  });

  it("closes the session of a user and organization that are gone with null ids", async () => {
    // Audit rows are immutable, so a user with audit rows cannot be deleted: a row with no user stands in.
    await client.db.insert(adminTerminalSessions).values({ id: sid(1), userId: "u_gone", siteId: "site_1", organizationId: "org_gone", containerName: "hp_svc_svc_1" });
    expect(await closeTerminalSession(client.db, { id: sid(1), reason: "executor_gone", endedAt: null, actorType: "system", requestId: "req_s" })).toBe(true);
    const rows = await audits("admin.terminal.close");
    expect(rows).toHaveLength(1);
    expect(rows[0]?.actorId).toBeNull();
    expect(rows[0]?.organizationId).toBeNull();
    expect(rows[0]?.details).toMatchObject({ reason: "executor_gone", requestId: "req_s" });
  });

  it("the CHECK refuses closed_at without a reason and an unknown reason", async () => {
    await open(1);
    await expect(client.db.execute(sql`UPDATE admin_terminal_sessions SET closed_at = now() WHERE id = ${sid(1)}`)).rejects.toThrow();
    await expect(
      client.db.execute(sql`UPDATE admin_terminal_sessions SET closed_at = now(), close_reason = 'typed_exit' WHERE id = ${sid(1)}`),
    ).rejects.toThrow();
  });

  // ADR-0041: a session in one component of an application.
  it("applies migration 0030 and leaves a site session as it was", async () => {
    const rows = await client.db.select().from(schemaMigrations);
    expect(rows.map((r) => r.filename)).toContain("0030_app_terminal_sessions.sql");
    await open(1);
    expect(await findTerminalSession(client.db, sid(1), "u_admin")).toMatchObject({ siteId: "site_1", stackId: null, componentKey: null });
    expect((await audits("admin.terminal.open"))[0]?.details).toEqual({
      outcome: "succeeded", requestId: "req_1", sessionRef: ref(1), containerName: "hp_svc_svc_1",
    });
  });

  it("opens a session on a component: the row names it and the audit row is on the application", async () => {
    expect(await openApp(1, "stk_a", "web")).toBe("opened");
    expect(await findTerminalSession(client.db, sid(1), "u_admin")).toMatchObject({
      id: sid(1), userId: "u_admin", siteId: null, stackId: "stk_a", componentKey: "web", organizationId: "org_a",
      containerName: "hp_app_stk_a_web", closedAt: null, closeReason: null,
    });
    const rows = await audits("admin.terminal.open");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      actorId: "u_admin", actorType: "user", organizationId: "org_a", targetType: "app_stack", targetId: "stk_a",
      ipAddress: "192.0.2.10", userAgent: "vitest",
    });
    expect(rows[0]?.details).toEqual({
      outcome: "succeeded", requestId: "req_1", sessionRef: ref(1), containerName: "hp_app_stk_a_web", componentKey: "web",
    });
    expect(await findTerminalSession(client.db, sid(1), "u_other")).toBeNull();
  });

  it("allows one session per component, and counts sites and applications together on the server", async () => {
    expect(await openApp(1, "stk_a", "web")).toBe("opened");
    const before = await snapshot();
    expect(await openApp(2, "stk_a", "web")).toBe("site_busy");
    expect(await snapshot()).toEqual(before);
    // Another component of the same application and the same key in another application are other containers.
    expect(await openApp(3, "stk_a", "cache")).toBe("opened");
    expect(await openApp(4, "stk_b", "web")).toBe("opened");
    // A site whose id is the application's id is not that component.
    expect(await open(5, "stk_a")).toBe("opened");
    const full = await snapshot();
    expect(await openApp(6, "stk_c", "web")).toBe("server_full");
    expect(await open(7)).toBe("server_full");
    expect(await snapshot()).toEqual(full);
    // A closed session frees its component and its place.
    expect(await closeTerminalSession(client.db, { id: sid(1), reason: "closed", endedAt: null, actorType: "user" })).toBe(true);
    expect(await openApp(8, "stk_a", "web")).toBe("opened");
  });

  it("closes a component's session once, with one close row that names the application and the component", async () => {
    await openApp(1, "stk_a", "web");
    await client.db.execute(sql`UPDATE admin_terminal_sessions SET opened_at = '2026-11-23T10:00:00Z' WHERE id = ${sid(1)}`);
    const endedAt = new Date("2026-11-23T10:02:00.000Z");
    expect(await closeTerminalSession(client.db, { id: sid(1), reason: "container_gone", endedAt, actorType: "system" })).toBe(true);
    expect(await closeTerminalSession(client.db, { id: sid(1), reason: "closed", endedAt: null, actorType: "user" })).toBe(false);
    const rows = await audits("admin.terminal.close");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ actorId: "u_admin", actorType: "system", organizationId: "org_a", targetType: "app_stack", targetId: "stk_a" });
    expect(rows[0]?.details).toEqual({
      outcome: "succeeded", sessionRef: ref(1), containerName: "hp_app_stk_a_web", componentKey: "web", reason: "container_gone", durationSeconds: 120,
    });
    expect(await listOpenTerminalSessions(client.db)).toEqual([]);
  });

  it("the CHECK of 0030 refuses a session on both, on neither and on an application without a component", async () => {
    const insert = (cols: string, values: string) =>
      client.db.execute(sql.raw(`INSERT INTO admin_terminal_sessions (id, user_id, organization_id, container_name${cols}) VALUES ('${sid(9)}','u','o','c'${values})`));
    await expect(insert("", "")).rejects.toThrow();
    await expect(insert(", site_id, stack_id, component_key", ", 's', 'stk', 'web'")).rejects.toThrow();
    await expect(insert(", stack_id", ", 'stk'")).rejects.toThrow();
    await expect(insert(", component_key", ", 'web'")).rejects.toThrow();
    await expect(insert(", site_id, component_key", ", 's', 'web'")).rejects.toThrow();
    await insert(", stack_id, component_key", ", 'stk', 'web'");
    expect(await client.db.select().from(adminTerminalSessions)).toHaveLength(1);
  });

  it("applies migration 0051 and persists hostId on site and app sessions without a foreign key", async () => {
    const rows = await client.db.select().from(schemaMigrations);
    expect(rows.map((r) => r.filename)).toContain("0051_admin_terminal_session_host.sql");

    // Omitting hostId defaults to null (backwards compatible)
    expect(await open(1, "site_no_host")).toBe("opened");
    expect((await findTerminalSession(client.db, sid(1), "u_admin"))?.hostId).toBeNull();

    // Site session with hostId (non-existent host id verifies intentionally no FK)
    expect(
      await openTerminalSession(client.db, {
        id: sid(2),
        userId: "u_admin",
        siteId: "site_remote",
        organizationId: "org_a",
        containerName: "hp_svc_remote",
        hostId: "hst_worker_deleted_later",
        ipAddress: "192.0.2.10",
        userAgent: "vitest",
        requestId: "req_2",
      }),
    ).toBe("opened");
    const siteSession = await findTerminalSession(client.db, sid(2), "u_admin");
    expect(siteSession?.hostId).toBe("hst_worker_deleted_later");

    // App session with hostId
    expect(
      await openAppTerminalSession(client.db, {
        id: sid(3),
        userId: "u_admin",
        stackId: "stk_remote",
        componentKey: "web",
        organizationId: "org_a",
        containerName: "hp_app_stk_remote_web",
        hostId: "hst_worker_02",
        ipAddress: "192.0.2.10",
        userAgent: "vitest",
        requestId: "req_3",
      }),
    ).toBe("opened");
    const appSession = await findTerminalSession(client.db, sid(3), "u_admin");
    expect(appSession?.hostId).toBe("hst_worker_02");

    const openSessions = await listOpenTerminalSessions(client.db);
    expect(openSessions.map((r) => ({ id: r.id, hostId: r.hostId }))).toEqual([
      { id: sid(1), hostId: null },
      { id: sid(2), hostId: "hst_worker_deleted_later" },
      { id: sid(3), hostId: "hst_worker_02" },
    ]);
  });
});
