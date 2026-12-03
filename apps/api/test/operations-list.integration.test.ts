import { randomUUID } from "node:crypto";
import { createDatabaseClient, operationSteps, operations, type DatabaseClient } from "@hosting-panel/database";
import { InMemoryDockerSimulatorAdapter } from "@hosting-panel/docker-executor";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { totpCodeAt } from "../src/auth/totp.js";
import { createServerAdmin, setupInstallation } from "../src/cli/accounts.js";
import { createControlPlaneApp, type ControlPlaneAppHandle } from "../src/index.js";
import { skipPasswordChange } from "./fixtures/password-change.js";

const KEY = Buffer.alloc(32, 7);
const PW = "sentinel-admin-pass";
const SETUP = { installationName: "Test", hostHostname: "panel.example.test", hostIpv4: "192.0.2.10" };

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

describe("the operations list of an organisation reads one page from the database", () => {
  let dbClient: DatabaseClient;
  let app: ControlPlaneAppHandle;
  let token: string;
  let queries = 0;

  async function call(method: string, path: string, body?: unknown): Promise<{ status: number; body: Json }> {
    const res = await fetch(`${app.baseUrl!}${path}`, {
      method,
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", "Idempotency-Key": randomUUID() },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const raw = await res.text();
    return { status: res.status, body: raw ? (JSON.parse(raw) as Json) : {} };
  }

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

  // Creates the customer organisation as the administrator, then signs in as its owner.
  async function createOrg(email: string): Promise<string> {
    const res = await call("POST", "/v1/admin/customer-account", {
      organizationName: `Org ${email}`,
      ownerEmail: email,
      ownerName: "Owner",
    });
    expect(res.status).toBe(201);
    await skipPasswordChange(dbClient.db, email);
    token = await login(email, res.body.data.temporaryPassword as string);
    return res.body.data.organizationId as string;
  }

  let orgId: string;
  const seeded: { id: string; submittedAt: Date }[] = [];

  // Two operations share each instant so the order by id is exercised too; each has two steps.
  async function seed(prefix: string, count: number, base: number): Promise<string[]> {
    const ops = Array.from({ length: count }, (_, i) => ({
      id: `op_${prefix}_${String((i * 7) % count).padStart(3, "0")}`,
      organizationId: orgId,
      kind: "site.backups.create" as const,
      status: "succeeded" as const,
      resourceType: "site" as const,
      resourceId: "site_x",
      submittedAt: new Date(base + Math.floor(i / 2) * 1_000),
    }));
    await dbClient.db.insert(operations).values(ops);
    await dbClient.db.insert(operationSteps).values(
      ops.flatMap((op) => [
        { id: `${op.id}_s2`, operationId: op.id, key: "second", label: "Second", status: "succeeded" as const },
        { id: `${op.id}_s1`, operationId: op.id, key: "first", label: "First", status: "succeeded" as const },
      ]),
    );
    seeded.push(...ops);
    return [...seeded]
      .sort((a, b) => b.submittedAt.getTime() - a.submittedAt.getTime() || (a.id < b.id ? 1 : -1))
      .map((op) => op.id);
  }

  // Page 2 of the list, with the number of database queries the request made.
  async function pageTwo(limit: number): Promise<{ body: Json; queries: number }> {
    const first = await call("GET", `/v1/organizations/${orgId}/operations?limit=${limit}`);
    expect(first.status).toBe(200);
    queries = 0;
    const res = await call("GET", `/v1/organizations/${orgId}/operations?limit=${limit}&cursor=${first.body.page.nextCursor}`);
    expect(res.status).toBe(200);
    return { body: res.body, queries };
  }

  beforeAll(async () => {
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
      dockerExecutor: new InMemoryDockerSimulatorAdapter(),
      autoProcessOutbox: false,
      outboxPollIntervalMs: null,
      driftReconcileIntervalMs: null,
      recoverUnknownOnStart: false,
    });
    token = await login("admin@example.test", PW, admin.totpSecretBase32);
    orgId = await createOrg("owner@example.test");
    const client = (dbClient.db as unknown as { $client: { query: (...a: unknown[]) => Promise<unknown> } }).$client;
    const original = client.query.bind(client);
    vi.spyOn(client, "query").mockImplementation(async (...args: unknown[]) => {
      queries += 1;
      return original(...args);
    });
  });

  afterAll(async () => {
    vi.restoreAllMocks();
    await app.close();
    await dbClient.close();
  });

  it("answers page 2 of 300 operations with the right rows, in order, with their steps, in as many queries as for 30", async () => {
    const base = Date.parse("2026-11-15T10:00:00.000Z");
    await seed("a", 30, base);
    const few = await pageTwo(10);
    const expected = await seed("b", 270, base + 3_600_000);
    const many = await pageTwo(50);
    expect(many.queries).toBe(few.queries);

    expect(many.body.data.map((op: Json) => op.id)).toEqual(expected.slice(50, 100));
    for (const op of many.body.data as Json[]) {
      expect(op.steps.map((s: Json) => s.id).sort()).toEqual([`${op.id}_s1`, `${op.id}_s2`]);
    }
    expect(many.body.meta.total).toBe(300);
    expect(many.body.page).toEqual({ nextCursor: expected[99], hasMore: true });
    expect(few.body.meta.total).toBe(30);
  });

  it("answers an unknown cursor with an empty last page, and the last page has no next cursor", async () => {
    const expected = seeded
      .sort((a, b) => b.submittedAt.getTime() - a.submittedAt.getTime() || (a.id < b.id ? 1 : -1))
      .map((op) => op.id);
    const unknown = await call("GET", `/v1/organizations/${orgId}/operations?cursor=op_nope`);
    expect(unknown.body.data).toEqual([]);
    expect(unknown.body.page).toEqual({ nextCursor: null, hasMore: false });
    const last = await call("GET", `/v1/organizations/${orgId}/operations?limit=3&cursor=${expected[296]}`);
    expect(last.body.data.map((op: Json) => op.id)).toEqual(expected.slice(297, 300));
    expect(last.body.page).toEqual({ nextCursor: null, hasMore: false });
  });

  // Issue #337: a site's overview asks for its own operations, which sixty newer backups of the same site must not push out.
  describe("the filters by resource and by kind", () => {
    const SITE = "site_filtered";
    const base = Date.parse("2027-01-10T10:00:00.000Z");
    const at = (n: number) => new Date(base + n * 1_000);
    const row = (id: string, kind: "site.deploy" | "site.backups.create" | "service.restart", resourceId: string, n: number) => ({
      id,
      organizationId: orgId,
      kind,
      status: "succeeded" as const,
      resourceType: "site" as const,
      resourceId,
      submittedAt: at(n),
    });
    const ids = (res: { body: Json }) => (res.body.data as Json[]).map((op) => op.id as string);
    const list = (query: string) => call("GET", `/v1/organizations/${orgId}/operations?${query}`);

    beforeAll(async () => {
      await dbClient.db.insert(operations).values([
        row("op_f_deploy", "site.deploy", SITE, 0),
        row("op_f_other_site", "site.deploy", "site_other", 1),
        row("op_f_restart", "service.restart", SITE, 2),
        ...Array.from({ length: 60 }, (_, i) => row(`op_f_backup_${String(i).padStart(2, "0")}`, "site.backups.create", SITE, 10 + i)),
      ]);
    });

    it("returns the deploy that sixty newer backups of the same site would push out of a page, and counts only the filtered rows", async () => {
      const plain = await list(`resourceId=${SITE}&limit=5`);
      expect(plain.body.meta.total).toBe(62);
      expect(ids(plain)).not.toContain("op_f_deploy");
      const res = await list(`kind=site.deploy&resourceId=${SITE}&limit=5`);
      expect(res.status).toBe(200);
      expect(ids(res)).toEqual(["op_f_deploy"]);
      expect(res.body.meta.total).toBe(1);
      expect(res.body.page).toEqual({ nextCursor: null, hasMore: false });
      expect(res.body.data[0].steps).toEqual([]);
    });

    it("repeats: any of the kinds, any of the resources; one value alone is a list of one", async () => {
      const kinds = await list(`kind=site.deploy&kind=service.restart&resourceId=${SITE}`);
      expect(ids(kinds)).toEqual(["op_f_restart", "op_f_deploy"]);
      expect(kinds.body.meta.total).toBe(2);
      const resources = await list(`kind=site.deploy&resourceId=${SITE}&resourceId=site_other`);
      expect(ids(resources)).toEqual(["op_f_other_site", "op_f_deploy"]);
      const kindOnly = await list("kind=site.deploy");
      expect(ids(kindOnly)).toEqual(["op_f_other_site", "op_f_deploy"]);
      expect(kindOnly.body.meta.total).toBe(2);
      // The same value twice is the same condition.
      expect(ids(await list(`kind=site.deploy&kind=site.deploy&resourceId=${SITE}&resourceId=${SITE}`))).toEqual(["op_f_deploy"]);
    });

    it("pages by the filtered rows: the total, the next cursor and the cursor's own row all use the filter", async () => {
      const first = await list(`kind=site.backups.create&resourceId=${SITE}&limit=25`);
      expect(first.body.meta.total).toBe(60);
      expect(first.body.data).toHaveLength(25);
      expect(first.body.page).toEqual({ nextCursor: first.body.data[24].id, hasMore: true });
      const last = await list(`kind=site.backups.create&resourceId=${SITE}&limit=25&cursor=${ids(await list(`kind=site.backups.create&resourceId=${SITE}&limit=50`))[49]}`);
      expect(ids(last)).toEqual(Array.from({ length: 10 }, (_, i) => `op_f_backup_${String(9 - i).padStart(2, "0")}`));
      expect(last.body.page).toEqual({ nextCursor: null, hasMore: false });
      // A cursor on a row the filter leaves out is an unknown cursor, an empty page.
      const unknown = await list(`kind=site.backups.create&resourceId=${SITE}&cursor=op_f_deploy`);
      expect(unknown.body.data).toEqual([]);
      expect(unknown.body.page).toEqual({ nextCursor: null, hasMore: false });
    });

    it("answers a value that is not an id or a kind, or more than 100 values, with 400 VALIDATION_ERROR", async () => {
      const hundred = (name: string, value: string) => Array.from({ length: 100 }, () => `${name}=${value}`).join("&");
      expect((await list(`${hundred("resourceId", SITE)}&kind=site.deploy`)).status).toBe(200);
      expect((await list(hundred("kind", "site.deploy"))).status).toBe(200);
      for (const query of [
        `${hundred("resourceId", SITE)}&resourceId=${SITE}`,
        `${hundred("kind", "site.deploy")}&kind=site.deploy`,
        "kind=site.nope",
        "kind=",
        "kind=SITE.DEPLOY",
        "resourceId=",
        "resourceId=a%20b",
        "resourceId=a%27%3B--",
        `resourceId=${"x".repeat(129)}`,
        "resourceId=_x",
      ]) {
        const res = await list(query);
        expect(res.status, query.slice(0, 40)).toBe(400);
        expect(res.body.error.code, query.slice(0, 40)).toBe("VALIDATION_ERROR");
      }
      const bad = await list("kind=site.nope");
      expect(bad.body.error.details?.[0]?.field).toBe("kind");
    });
  });
});
