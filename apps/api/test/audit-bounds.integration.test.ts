import { and, auditEvents, createDatabaseClient, DEMO_INFRA_TOTP_SECRET, eq, sql, type DatabaseClient } from "@hosting-panel/database";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createControlPlaneApp, type ControlPlaneAppHandle } from "../src/index.js";
import { AuthzContextService } from "../src/auth/authz-context.service.js";
import { totpCodeAt } from "../src/auth/totp.js";

describe("the rows of refused requests are bounded per actor", () => {
  let dbClient: DatabaseClient;
  let app: ControlPlaneAppHandle;
  const tokens: Record<string, string> = {};

  beforeAll(async () => {
    dbClient = createDatabaseClient({ mode: "pglite" });
    await dbClient.migrate();
    app = await createControlPlaneApp({
      listen: true,
      host: "127.0.0.1",
      port: 0,
      databaseClient: dbClient,
      seedPhase1: true,
      enableDevOidc: true,
    });
    for (const userId of ["usr_elena", "usr_marco"]) {
      const res = await fetch(`${app.baseUrl!}/v1/dev/auth/token`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ userId }),
      });
      tokens[userId] = ((await res.json()) as { data: { accessToken: string } }).data.accessToken;
    }
  });

  afterAll(async () => {
    vi.useRealTimers();
    await app.close();
    await dbClient.close();
  });

  const refuse = async (userId: string) => {
    const res = await fetch(`${app.baseUrl!}/v1/admin/users`, { headers: { Authorization: `Bearer ${tokens[userId]!}` } });
    expect(res.status).toBe(403);
  };
  const deniedRows = async (userId: string) =>
    (
      await dbClient.db
        .select()
        .from(auditEvents)
        .where(and(eq(auditEvents.actorId, userId), sql`${auditEvents.details}->>'outcome' = 'denied'`))
    ).length;

  it("counts early impersonation denials against the operator and omits the raw URL", async () => {
    const operator = "usr_infra";
    const admin = await app.oidc.issueToken({ subject: operator, email: "admin@example.test", displayName: "Admin" });
    const start = await fetch(`${app.baseUrl!}/v1/admin/impersonation`, {
      method: "POST",
      headers: { Authorization: `Bearer ${admin.accessToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        userId: "usr_elena", organizationId: "org_acme", reason: "setup",
        code: totpCodeAt(DEMO_INFRA_TOTP_SECRET, Math.floor(Date.now() / 30_000)),
      }),
    });
    expect(start.status).toBe(201);
    const { data } = await start.json() as { data: { accessToken: string } };
    const headers = { Authorization: `Bearer ${data.accessToken}`, "Content-Type": "application/json" };
    const denied = () => fetch(`${app.baseUrl!}/v1/organizations/org_other/secrets?test=sensitive`, { headers });
    const limit = vi.spyOn(app.authz, "isDeniedRowAllowed").mockResolvedValueOnce(false);
    try {
      expect((await denied()).status).toBe(404);
      expect(limit).toHaveBeenCalledWith(operator);
      expect(await deniedRows(operator)).toBe(0);
      expect((await denied()).status).toBe(404);
      const rows = await dbClient.db.select().from(auditEvents).where(eq(auditEvents.action, "admin.impersonation.read"));
      expect(rows).toMatchObject([{
        actorId: operator, organizationId: "org_acme",
        details: { outcome: "denied", impersonatedUserId: "usr_elena", route: "/v1/organizations/:orgId/secrets" },
      }]);
      expect(JSON.stringify(rows)).not.toMatch(/sensitive|org_other/);
    } finally {
      limit.mockRestore();
    }
    const url = `${app.baseUrl!}/v1/organizations/org_acme/secrets?test=sensitive`;
    expect((await fetch(url, { headers })).status).toBe(200);
    expect((await fetch(url, { headers, method: "POST", body: JSON.stringify({ value: "private-value" }) })).status).toBe(400);
    const all = await dbClient.db.select().from(auditEvents).where(eq(auditEvents.actorId, operator));
    expect(all).toContainEqual(expect.objectContaining({
      action: "admin.impersonation.read", details: expect.objectContaining({ statusCode: 200, outcome: "succeeded" }),
    }));
    expect(all).toContainEqual(expect.objectContaining({
      action: "admin.impersonation.request", details: expect.objectContaining({ statusCode: 400, outcome: "failed" }),
    }));
    expect(JSON.stringify(all)).not.toMatch(/sensitive|private-value/);
  });

  it("200 refused requests of one user inside one minute add 120 rows; the next minute and another user still get theirs", async () => {
    vi.useFakeTimers({ toFake: ["Date", "performance"], now: Date.now() });
    for (let i = 0; i < 200; i += 1) await refuse("usr_elena");
    expect(await deniedRows("usr_elena")).toBe(120);
    await refuse("usr_marco");
    expect(await deniedRows("usr_marco")).toBe(1);
    vi.advanceTimersByTime(61_000);
    await refuse("usr_elena");
    expect(await deniedRows("usr_elena")).toBe(121);
  }, 60_000);

  it("a minute opened while the clock ran ahead is over after a real minute, however long the clock was ahead (issue #317)", async () => {
    (app.nestApp.get(AuthzContextService) as unknown as { deniedWindows: Map<string, unknown> }).deniedWindows.clear();
    const start = Date.now();
    vi.useFakeTimers({ toFake: ["Date", "performance"], now: start });
    const before = await deniedRows("usr_marco");
    // The wall clock runs three hours ahead (the monotonic clock does not move) while the cap is reached.
    vi.setSystemTime(start + 3 * 3_600_000);
    for (let i = 0; i < 130; i += 1) await refuse("usr_marco");
    expect(await deniedRows("usr_marco")).toBe(before + 120);

    // The clock is set right and two hours pass with no refusal of this user: the minute is long over.
    vi.setSystemTime(start);
    vi.advanceTimersByTime(2 * 3_600_000);
    await refuse("usr_marco");
    expect(await deniedRows("usr_marco")).toBe(before + 121);
    vi.useRealTimers();
  }, 60_000);

  it("with the clock set back an hour the cap still holds for the rest of its minute, and the next minute opens (issue #317)", async () => {
    (app.nestApp.get(AuthzContextService) as unknown as { deniedWindows: Map<string, unknown> }).deniedWindows.clear();
    vi.useFakeTimers({ toFake: ["Date", "performance"], now: Date.now() });
    const before = await deniedRows("usr_marco");
    for (let i = 0; i < 130; i += 1) await refuse("usr_marco");
    expect(await deniedRows("usr_marco")).toBe(before + 120);

    // The wall clock is set back an hour: no time has passed, so the minute is still the same one.
    vi.setSystemTime(Date.now() - 3_600_000);
    await refuse("usr_marco");
    expect(await deniedRows("usr_marco")).toBe(before + 120);
    // A minute of real time later the cap is open again, not an hour later.
    vi.advanceTimersByTime(61_000);
    await refuse("usr_marco");
    expect(await deniedRows("usr_marco")).toBe(before + 121);
    vi.useRealTimers();
  }, 60_000);

  it("the first refusal the cap drops in a window writes one log line with the actor's id and nothing of the request", async () => {
    (app.nestApp.get(AuthzContextService) as unknown as { deniedWindows: Map<string, unknown> }).deniedWindows.clear();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      for (let i = 0; i < 120; i += 1) await refuse("usr_marco");
      expect(warn).not.toHaveBeenCalled();
      for (let i = 0; i < 10; i += 1) await refuse("usr_marco");
      expect(warn.mock.calls).toEqual([[JSON.stringify({ event: "audit_denied_rows_capped", actorId: "usr_marco" })]]);
    } finally {
      warn.mockRestore();
    }
  }, 60_000);
});
