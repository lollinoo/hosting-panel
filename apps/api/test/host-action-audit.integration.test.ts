import { randomUUID } from "node:crypto";
import { auditEvents, createDatabaseClient, eq, operations, sql, type DatabaseClient } from "@hosting-panel/database";
import { InMemoryHostSimulatorAdapter } from "@hosting-panel/host-agent";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { totpCodeAt } from "../src/auth/totp.js";
import { createServerAdmin, setupInstallation } from "../src/cli/accounts.js";
import { createControlPlaneApp, type ControlPlaneAppHandle } from "../src/index.js";

// #306: a host maintenance or security action is queued and audited in one transaction, and its key is bound to the request.

const KEY = Buffer.alloc(32, 9);
const PW = "sentinel-password-0306";
const SETUP = { installationName: "Host Action Test", hostHostname: "panel.example.test", hostIpv4: "192.0.2.1" };

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

const ROUTES = [
  {
    name: "maintenance",
    path: "maintenance",
    kind: "host.maintenance",
    action: "host.maintenance.execute",
    body: { action: "collect_diagnostics", reason: "weekly check" },
    other: { action: "verify_storage_posture", reason: "weekly check" },
    detail: { hostAction: "collect_diagnostics", reason: "weekly check" },
  },
  {
    name: "security",
    path: "security",
    kind: "host.security",
    action: "host.security.manage",
    body: { policyRef: "apply_dedicated_nftables_22_80_443" },
    other: { policyRef: "verify_baseline_firewall" },
    detail: { policyRef: "apply_dedicated_nftables_22_80_443" },
  },
] as const;

describe("host maintenance and security actions (#306)", () => {
  let dbClient: DatabaseClient;
  let app: ControlPlaneAppHandle;
  let token: string;
  let hostId: string;

  async function call(method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<{ status: number; body: Json }> {
    const res = await fetch(`${app.baseUrl!}${path}`, {
      method,
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", "Idempotency-Key": randomUUID(), ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const raw = await res.text();
    return { status: res.status, body: raw ? (JSON.parse(raw) as Json) : {} };
  }

  beforeEach(async () => {
    dbClient = createDatabaseClient({ mode: "pglite" });
    await dbClient.migrate();
    await setupInstallation(dbClient.db, SETUP);
    const admin = await createServerAdmin(dbClient.db, KEY, { email: "admin@example.test", name: "Admin", password: PW });
    app = await createControlPlaneApp({
      listen: true,
      host: "127.0.0.1",
      port: 0,
      databaseClient: dbClient,
      secretsMasterKey: KEY,
      runtimeBackend: "local-simulator",
      hostAgent: new InMemoryHostSimulatorAdapter(),
      autoProcessOutbox: false,
      outboxPollIntervalMs: null,
      driftReconcileIntervalMs: null,
      domainReconcileIntervalMs: null,
      recoverUnknownOnStart: false,
    });
    const login = await fetch(`${app.baseUrl!}/v1/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "admin@example.test", password: PW, totpCode: totpCodeAt(admin.totpSecretBase32, Math.floor(Date.now() / 30_000)) }),
    });
    token = ((await login.json()) as Json).data.accessToken as string;
    hostId = (await call("GET", "/v1/admin/firewall")).body.data.hostId as string;
  });

  afterEach(async () => {
    await app.close();
    await dbClient.close();
  });

  const opsOf = (kind: string) => dbClient.db.select().from(operations).where(eq(operations.kind, kind as "host.maintenance"));
  const rowsOf = (action: string) => dbClient.db.select().from(auditEvents).where(eq(auditEvents.action, action));
  const refuseAudit = async (action: string | null) => {
    await dbClient.db.execute(sql.raw("DROP TRIGGER IF EXISTS hp_test_fail_audit ON audit_events"));
    if (action === null) return;
    await dbClient.db.execute(
      sql.raw(`CREATE OR REPLACE FUNCTION hp_test_fail_audit() RETURNS trigger AS $$
        BEGIN IF NEW.action = '${action}' THEN RAISE EXCEPTION 'audit refused'; END IF; RETURN NEW; END $$ LANGUAGE plpgsql`),
    );
    await dbClient.db.execute(sql.raw("CREATE TRIGGER hp_test_fail_audit BEFORE INSERT ON audit_events FOR EACH ROW EXECUTE FUNCTION hp_test_fail_audit()"));
  };

  for (const route of ROUTES) {
    describe(`${route.name}`, () => {
      const post = (body: unknown, key: string) => call("POST", `/v1/hosts/${hostId}/${route.path}`, body, { "Idempotency-Key": key });

      it("a new request queues one operation and writes one row that names it", async () => {
        const res = await post(route.body, "key-new");

        expect(res.status).toBe(202);
        const [op] = await opsOf(route.kind);
        expect(op!.id).toBe(res.body.data.operationId);
        const rows = await rowsOf(route.action);
        expect(rows).toHaveLength(1);
        expect(rows[0]!.details).toMatchObject({ outcome: "succeeded", operationId: op!.id, ...route.detail });
      });

      it("a row that cannot be written queues nothing and the answer is an error; the same key then works", async () => {
        await refuseAudit(route.action);

        const refused = await post(route.body, "key-refused");

        expect(refused.status).toBe(500);
        expect(await opsOf(route.kind)).toEqual([]);
        expect(await rowsOf(route.action)).toEqual([]);

        await refuseAudit(null);
        const again = await post(route.body, "key-refused");
        expect(again.status).toBe(202);
        expect(await opsOf(route.kind)).toHaveLength(1);
        expect(await rowsOf(route.action)).toHaveLength(1);
      });

      it("the same key and the same request replays the first operation and writes no second row", async () => {
        const first = await post(route.body, "key-replay");
        const second = await post(route.body, "key-replay");

        expect(second.status).toBe(202);
        expect(second.body.data.operationId).toBe(first.body.data.operationId);
        expect(await opsOf(route.kind)).toHaveLength(1);
        expect(await rowsOf(route.action)).toHaveLength(1);
      });

      it("the same key for another request is refused, and nothing is queued or written for it", async () => {
        const first = await post(route.body, "key-other");
        const other = await post(route.other, "key-other");

        expect(other.status).toBe(409);
        expect(other.body.error.code).toBe("IDEMPOTENCY_CONFLICT");
        expect(await opsOf(route.kind)).toHaveLength(1);
        expect((await opsOf(route.kind))[0]!.id).toBe(first.body.data.operationId);
        expect(await rowsOf(route.action)).toHaveLength(1);
      });
    });
  }
});
