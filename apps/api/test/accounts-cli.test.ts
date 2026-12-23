import {
  auditEvents,
  createDatabaseClient,
  eq,
  hosts,
  organizations,
  platformInstallations,
  resourceQuotas,
  sql,
  userSessions,
  users,
  type DatabaseClient,
} from "@hosting-panel/database";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  runCli,
  createServerAdmin,
  insertServerAdmin,
  resetUserPassword,
  resetUserTotp,
  setupInstallation,
  unlockUser,
} from "../src/cli/accounts.js";
import { totpCodeAt } from "../src/auth/totp.js";
import { verifyPassword } from "../src/auth/password.js";
import { createControlPlaneApp } from "../src/index.js";

const KEY = Buffer.alloc(32, 9);
const PW = "correct horse battery";
const SETUP = { installationName: "Test", hostHostname: "host.test", hostIpv4: "10.0.0.1" };

describe("accounts CLI", () => {
  let dbClient: DatabaseClient;
  beforeEach(async () => {
    dbClient = createDatabaseClient({ mode: "pglite" });
    await dbClient.migrate();
  });
  afterEach(async () => {
    await dbClient.close();
  });
  const db = () => dbClient.db;
  const getUser = async (email: string) => (await db().select().from(users).where(eq(users.email, email)))[0]!;

  it("setupInstallation is idempotent", async () => {
    const a = await setupInstallation(db(), SETUP);
    const b = await setupInstallation(db(), SETUP);
    expect(b).toEqual(a);
    expect(await db().select().from(hosts)).toHaveLength(1);
    expect((await db().select().from(hosts))[0]!.hostingMode).toBe("dedicated");
  });

  it.each([true, false])("updates only the panel and audits its ID (worker first: %s)", async (workerFirst) => {
    const installationId = "pin_test";
    await db().insert(platformInstallations).values({ id: installationId, name: "Test" });
    const createWorker = async () => (await db().insert(hosts).values({
      id: "hst_worker", platformInstallationId: installationId, hostname: "worker.test", name: "Worker",
      ipv4Address: "10.0.0.2", transportMode: "remote-outbound", nodeRoles: ["worker"],
      totalCpuMilli: 123, totalMemoryBytes: "456", totalStorageBytes: "789",
    }).returning())[0]!;
    const first = workerFirst ? await createWorker() : undefined;
    const panel = await setupInstallation(db(), SETUP);
    const worker = first ?? await createWorker();
    expect(panel.hostId).not.toBe(worker.id);
    await db().update(hosts).set({ totalCpuMilli: 1 }).where(eq(hosts.id, panel.hostId));
    const input = { ...SETUP, hostIpv4: "10.0.0.3", hostHostname: "new.test" };
    const again = await setupInstallation(db(), input);
    expect(again).toEqual({ ...panel, recordedIpv4: input.hostIpv4 });
    expect(await setupInstallation(db(), input)).toEqual(again);
    expect(await db().select().from(hosts).where(eq(hosts.id, worker.id))).toEqual([worker]);
    for (const action of ["host.address.change", "host.capacity.change"]) {
      const changes = await db().select({ id: auditEvents.targetId }).from(auditEvents).where(eq(auditEvents.action, action));
      expect(changes).toEqual([{ id: panel.hostId }]);
    }
  });

  it("refuses to guess which installation owns the panel", async () => {
    await setupInstallation(db(), SETUP);
    await db().insert(platformInstallations).values({ id: "pin_other", name: "Other" });
    await expect(setupInstallation(db(), SETUP)).rejects.toThrow(/multiple installations/i);
  });

  it("refuses ambiguous local hosts without changing either one", async () => {
    await setupInstallation(db(), SETUP);
    const [panel] = await db().select().from(hosts);
    await db().insert(hosts).values({ ...panel!, id: "hst_second", hostname: "second.test" });
    const before = await db().select().from(hosts).orderBy(hosts.id);
    await expect(setupInstallation(db(), { ...SETUP, hostIpv4: "10.0.0.3" })).rejects.toThrow(/multiple local hosts/i);
    expect(await db().select().from(hosts).orderBy(hosts.id)).toEqual(before);
  });

  it("a second setup with a new --ipv4 updates the host row", async () => {
    const count = async () =>
      (await db().select().from(auditEvents).where(eq(auditEvents.action, "host.address.change"))).length;
    await setupInstallation(db(), { ...SETUP, hostIpv4: "203.0.113.10" });
    await setupInstallation(db(), { ...SETUP, hostIpv4: "203.0.113.20" });
    const rows = await db().select().from(hosts);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.ipv4Address).toBe("203.0.113.20");
    expect(await count()).toBe(1);
    await setupInstallation(db(), { ...SETUP, hostIpv4: "203.0.113.20" });
    expect(await count()).toBe(1);
  });

  describe("the server's size", () => {
    const host = async () => (await db().select().from(hosts))[0]!;
    const totalsOf = (h: Awaited<ReturnType<typeof host>>) => ({
      totalCpuMilli: h.totalCpuMilli,
      totalMemoryBytes: h.totalMemoryBytes,
      totalStorageBytes: h.totalStorageBytes,
    });
    const changes = async () => await db().select().from(auditEvents).where(eq(auditEvents.action, "host.capacity.change"));
    // Values no machine reports, so the test cannot pass by chance.
    const STALE = { totalCpuMilli: 123, totalMemoryBytes: "123456789", totalStorageBytes: "987654321" };

    it("a second setup records the machine's totals again, once, and leaves a customer's maxima alone", async () => {
      await setupInstallation(db(), SETUP);
      const machine = totalsOf(await host());
      expect(await changes()).toEqual([]);
      // A customer whose limits were set when the server had another size (ADR-0035 section 2.9).
      await db().insert(organizations).values({
        id: "org_cap",
        platformInstallationId: (await host()).platformInstallationId,
        name: "Cap",
        slug: "cap",
      });
      await db().insert(resourceQuotas).values({
        id: "rq_cap",
        organizationId: "org_cap",
        maxSites: 5,
        maxServices: 20,
        maxCpuMilli: 1500,
        maxMemoryBytes: "1073741824",
        maxStorageBytes: "5368709120",
      });
      const quotas = await db().select().from(resourceQuotas);

      await db().update(hosts).set(STALE);
      await setupInstallation(db(), SETUP);
      expect(totalsOf(await host())).toEqual(machine);
      const rows = await changes();
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        actorId: null,
        actorType: "system",
        organizationId: null,
        targetType: "host",
        targetId: (await host()).id,
        details: { from: STALE, to: machine },
      });

      await setupInstallation(db(), SETUP);
      expect(await changes()).toHaveLength(1);
      expect(totalsOf(await host())).toEqual(machine);
      expect(await db().select().from(resourceQuotas)).toEqual(quotas);
    });

    it("one total that differs is enough, and it is the only one that changes in the row", async () => {
      await setupInstallation(db(), SETUP);
      const machine = totalsOf(await host());
      await db().update(hosts).set({ totalMemoryBytes: STALE.totalMemoryBytes });
      await setupInstallation(db(), SETUP);
      expect(totalsOf(await host())).toEqual(machine);
      expect((await changes()).map((r) => r.details)).toEqual([
        { from: { ...machine, totalMemoryBytes: STALE.totalMemoryBytes }, to: machine },
      ]);
    });
  });

  describe("an IPv4 the installer remembered or detected", () => {
    const host = async () => (await db().select().from(hosts))[0];
    const audits = async () => (await db().select().from(auditEvents)).length;
    const changes = async () =>
      (await db().select().from(auditEvents).where(eq(auditEvents.action, "host.address.change"))).map((e) => e.details);
    const GIVEN = { ...SETUP, hostIpv4: "203.0.113.10", hostIpv4Kind: "given" as const };

    it("is recorded when there is no host row yet", async () => {
      await setupInstallation(db(), { ...SETUP, hostIpv4: "198.51.100.7", hostIpv4Kind: "default" });
      expect((await host())!.ipv4Address).toBe("198.51.100.7");
      expect(await changes()).toEqual([]);
    });

    it("never replaces the recorded one, and writes no audit row for it", async () => {
      await setupInstallation(db(), GIVEN);
      const before = await host();
      const count = await audits();
      await setupInstallation(db(), { ...SETUP, hostIpv4: "198.51.100.7", hostIpv4Kind: "default" });
      expect(await host()).toEqual(before);
      expect(await audits()).toBe(count);
      // An IPv6 given on the same run still counts; the IPv4 in its audit row is the kept one.
      await setupInstallation(db(), { ...SETUP, hostIpv4: "198.51.100.7", hostIpv4Kind: "default", hostIpv6: "2001:db8::1" });
      expect((await host())!.ipv4Address).toBe("203.0.113.10");
      expect(await changes()).toEqual([{ from: "203.0.113.10", to: "203.0.113.10", ipv6From: null, ipv6To: "2001:db8::1" }]);
    });

    it("a given one replaces the recorded one with one audit row", async () => {
      await setupInstallation(db(), GIVEN);
      await setupInstallation(db(), { ...GIVEN, hostIpv4: "203.0.113.20" });
      expect((await host())!.ipv4Address).toBe("203.0.113.20");
      expect(await changes()).toEqual([{ from: "203.0.113.10", to: "203.0.113.20" }]);
    });

    it("of either kind, a refused value writes nothing", async () => {
      for (const hostIpv4Kind of ["given", "default"] as const) {
        await expect(setupInstallation(db(), { ...SETUP, hostIpv4: "203.0.113.05", hostIpv4Kind }), hostIpv4Kind).rejects.toThrow(
          /^Invalid --ipv4: /,
        );
      }
      expect(await db().select().from(platformInstallations)).toEqual([]);
      expect(await host()).toBeUndefined();
      await setupInstallation(db(), GIVEN);
      const before = await host();
      const count = await audits();
      for (const hostIpv4Kind of ["given", "default"] as const) {
        await expect(setupInstallation(db(), { ...SETUP, hostIpv4: "203.0.113.05", hostIpv4Kind }), hostIpv4Kind).rejects.toThrow(
          /^Invalid --ipv4: /,
        );
      }
      expect(await host()).toEqual(before);
      expect(await audits()).toBe(count);
    });

    it("runCli setup takes it as --ipv4-default, never together with --ipv4", async () => {
      // runCli closes its client; this one stays open so the row can be read afterwards.
      const open: DatabaseClient = { mode: dbClient.mode, db: dbClient.db, migrate: () => dbClient.migrate(), close: () => Promise.resolve() };
      const setup = (...address: string[]) => runCli(["setup", "--name", "Test", "--hostname", "host.test", ...address], open);
      const write = process.stdout.write.bind(process.stdout);
      process.stdout.write = (() => true) as typeof process.stdout.write;
      try {
        await setup("--ipv4-default", "198.51.100.7");
        expect((await host())!.ipv4Address).toBe("198.51.100.7");
        await setup("--ipv4", "203.0.113.10");
        await setup("--ipv4-default", "198.51.100.7");
        expect((await host())!.ipv4Address).toBe("203.0.113.10");
        await expect(setup("--ipv4", "203.0.113.10", "--ipv4-default", "198.51.100.7")).rejects.toThrow(
          "Give --ipv4 or --ipv4-default, not both.",
        );
        await expect(setup()).rejects.toThrow("Missing required --ipv4.");
        await expect(runCli(["help"], open)).rejects.toThrow("--ipv4 IP|--ipv4-default IP");
      } finally {
        process.stdout.write = write;
      }
    });

    it("runCli setup prints the IPv4 it leaves recorded on a line of its own", async () => {
      const open: DatabaseClient = { mode: dbClient.mode, db: dbClient.db, migrate: () => dbClient.migrate(), close: () => Promise.resolve() };
      const lines: string[] = [];
      const setup = async (...address: string[]) => {
        lines.length = 0;
        await runCli(["setup", "--name", "Test", "--hostname", "host.test", ...address], open);
        return lines.join("").split("\n");
      };
      const write = process.stdout.write.bind(process.stdout);
      process.stdout.write = ((chunk: string) => (lines.push(chunk), true)) as typeof process.stdout.write;
      try {
        const first = await setup("--ipv4-default", "198.51.100.7");
        expect(JSON.parse(first[0]!)).toEqual({ installationId: expect.any(String), hostId: expect.any(String) });
        expect(first.slice(1)).toEqual(['{"recordedIpv4":"198.51.100.7"}', ""]);
        expect((await setup("--ipv4", "203.0.113.10")).slice(1)).toEqual(['{"recordedIpv4":"203.0.113.10"}', ""]);
        expect((await setup("--ipv4-default", "198.51.100.7")).slice(1)).toEqual(['{"recordedIpv4":"203.0.113.10"}', ""]);
      } finally {
        process.stdout.write = write;
      }
    });
  });

  describe("the server's IPv6", () => {
    const PUBLIC = { ...SETUP, hostIpv4: "203.0.113.10" };
    const host = async () => (await db().select().from(hosts))[0];
    const audits = async () => (await db().select().from(auditEvents)).length;
    const changes = async () =>
      (await db().select().from(auditEvents).where(eq(auditEvents.action, "host.address.change"))).map((e) => e.details);

    it("a first setup with an IPv6 records it in Node's compressed lower-case form", async () => {
      await setupInstallation(db(), { ...PUBLIC, hostIpv6: "2001:DB8:0:0:0:0:0:1" });
      expect((await host())!.ipv6Address).toBe("2001:db8::1");
      await setupInstallation(db(), { ...PUBLIC, hostIpv6: "2001:db8::1" });
      expect(await changes()).toEqual([]);
    });

    it("a rerun without one keeps it; another one replaces it with one audit row", async () => {
      await setupInstallation(db(), { ...PUBLIC, hostIpv6: "2001:db8::1" });
      await setupInstallation(db(), PUBLIC);
      expect((await host())!.ipv6Address).toBe("2001:db8::1");
      expect(await changes()).toEqual([]);
      await setupInstallation(db(), { ...PUBLIC, hostIpv6: "2001:db8::2" });
      expect((await host())!.ipv6Address).toBe("2001:db8::2");
      expect(await changes()).toEqual([
        { from: "203.0.113.10", to: "203.0.113.10", ipv6From: "2001:db8::1", ipv6To: "2001:db8::2" },
      ]);
    });

    it("null removes it, and an IPv4 change alone carries no IPv6 fields", async () => {
      await setupInstallation(db(), { ...PUBLIC, hostIpv6: "2001:db8::1" });
      await setupInstallation(db(), { ...PUBLIC, hostIpv6: null });
      expect((await host())!.ipv6Address).toBeNull();
      await setupInstallation(db(), { ...PUBLIC, hostIpv4: "203.0.113.20" });
      const rows = await changes();
      expect(rows).toHaveLength(2);
      expect(rows).toContainEqual({ from: "203.0.113.10", to: "203.0.113.10", ipv6From: "2001:db8::1", ipv6To: null });
      expect(rows).toContainEqual({ from: "203.0.113.10", to: "203.0.113.20" });
    });

    it("refuses an address the server cannot have before it writes anything", async () => {
      const refused = [
        { hostIpv4: "203.0.113.05" },
        { hostIpv4: "2001:db8::5" },
        ...["[2001:db8::5]", "fe80::1%eth0", "2001:db8::/64", "hello", "203.0.113.5", "::1", "::", "fe80::1", "febf::1", "::ffff:203.0.113.5"].map(
          (hostIpv6) => ({ hostIpv6 }),
        ),
      ];
      const first = await audits();
      for (const bad of refused) {
        await expect(setupInstallation(db(), { ...PUBLIC, ...bad }), JSON.stringify(bad)).rejects.toThrow(/^Invalid --ipv[46]: /);
      }
      expect(await db().select().from(platformInstallations)).toEqual([]);
      expect(await host()).toBeUndefined();
      expect(await audits()).toBe(first);

      await setupInstallation(db(), { ...PUBLIC, hostIpv6: "2001:db8::1" });
      const before = await host();
      const rerun = await audits();
      for (const bad of refused) {
        await expect(setupInstallation(db(), { ...PUBLIC, hostIpv4: "203.0.113.20", ...bad }), JSON.stringify(bad)).rejects.toThrow(
          /^Invalid --ipv[46]: /,
        );
      }
      expect(await host()).toEqual(before);
      expect(await audits()).toBe(rerun);
    });

    it("runCli setup reads --ipv6 <address> and --ipv6 none", async () => {
      // runCli closes its client; this one stays open so the row can be read afterwards.
      const open: DatabaseClient = { mode: dbClient.mode, db: dbClient.db, migrate: () => dbClient.migrate(), close: () => Promise.resolve() };
      const setup = (...extra: string[]) =>
        runCli(["setup", "--name", "Test", "--hostname", "host.test", "--ipv4", "203.0.113.10", ...extra], open);
      const write = process.stdout.write.bind(process.stdout);
      process.stdout.write = (() => true) as typeof process.stdout.write;
      try {
        await setup("--ipv6", "2001:DB8::1");
        expect((await host())!.ipv6Address).toBe("2001:db8::1");
        await setup();
        expect((await host())!.ipv6Address).toBe("2001:db8::1");
        await setup("--ipv6", "none");
        expect((await host())!.ipv6Address).toBeNull();
        await expect(setup("--ipv6")).rejects.toThrow("Missing required --ipv6.");
        await expect(runCli(["help"], open)).rejects.toThrow("--ipv6 IP|none");
      } finally {
        process.stdout.write = write;
      }
    });
  });

  it("createServerAdmin enrols TOTP and can log in", async () => {
    const out = await createServerAdmin(db(), KEY, { email: " Admin@Example.COM ", name: "Admin", password: PW });
    expect((await getUser("admin@example.com")).platformRole).toBe("infrastructure_admin");
    expect(out.otpauthUri).toContain("Hosting%20Panel");
    const app = await createControlPlaneApp({
      listen: true,
      host: "127.0.0.1",
      port: 0,
      databaseClient: dbClient,
      secretsMasterKey: KEY,
    });
    try {
      const res = await fetch(`${app.baseUrl!}/v1/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          email: "admin@example.com",
          password: PW,
          totpCode: totpCodeAt(out.totpSecretBase32, Math.floor(Date.now() / 30_000)),
        }),
      });
      const json = (await res.json()) as { data: { status: string } };
      expect(json.data.status).toBe("ok");
    } finally {
      await app.close();
    }
  });

  it("createServerAdmin rejects weak password and duplicate email", async () => {
    await expect(createServerAdmin(db(), KEY, { email: "a@x.it", name: "A", password: "short" })).rejects.toMatchObject({
      code: "VALIDATION_ERROR",
    });
    await createServerAdmin(db(), KEY, { email: "a@x.it", name: "A", password: PW });
    await expect(createServerAdmin(db(), KEY, { email: "A@X.it", name: "A", password: PW })).rejects.toMatchObject({
      code: "VALIDATION_ERROR",
    });
  });

  it("createServerAdmin keeps its own refusal for a used address, without a hint for the route (#339)", async () => {
    await createServerAdmin(db(), KEY, { email: "a@x.it", name: "A", password: PW });
    await expect(createServerAdmin(db(), KEY, { email: "a@x.it", name: "A", password: PW })).rejects.toMatchObject({
      code: "VALIDATION_ERROR",
      message: "A user with this email already exists.",
    });
  });

  it("an insert that meets the unique address of a request that won the race is refused like a used address (#339)", async () => {
    await createServerAdmin(db(), KEY, { email: "a@x.it", name: "A", password: PW });
    // The loser read before the winner committed, so its read found no row; the insert then meets the unique index.
    const blindRead = new Proxy(db(), {
      get: (target, prop) =>
        prop === "select" ? () => ({ from: () => ({ where: () => ({ limit: async () => [] }) }) }) : Reflect.get(target, prop),
    });

    await expect(
      insertServerAdmin(blindRead, KEY, { email: "a@x.it", name: "B", password: PW, mustChangePassword: true }),
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR", message: "A user with this email already exists." });
    expect(await db().select().from(users)).toHaveLength(1);
  });

  it("any other database error of the insert is not mapped to that refusal (#339)", async () => {
    const down = Object.assign(new Error("the connection ended"), { code: "57P01" });
    const failing = new Proxy(db(), {
      get: (target, prop) =>
        prop === "insert" ? () => ({ values: () => Promise.reject(down) }) : Reflect.get(target, prop),
    });

    await expect(
      insertServerAdmin(failing, KEY, { email: "a@x.it", name: "A", password: PW, mustChangePassword: true }),
    ).rejects.toBe(down);
  });

  it("two creates of the same address at once give one account and one refusal (#339)", async () => {
    const outcomes = await Promise.allSettled([
      createServerAdmin(db(), KEY, { email: "a@x.it", name: "A", password: PW }),
      createServerAdmin(db(), KEY, { email: "A@x.it", name: "B", password: PW }),
    ]);

    expect(outcomes.map((o) => o.status).sort()).toEqual(["fulfilled", "rejected"]);
    const refused = outcomes.find((o): o is PromiseRejectedResult => o.status === "rejected")!;
    expect(refused.reason).toMatchObject({ code: "VALIDATION_ERROR" });
    expect(await db().select().from(users)).toHaveLength(1);
    expect(await db().select().from(auditEvents).where(eq(auditEvents.action, "accounts.admin.created"))).toHaveLength(1);
  });

  it("the account and its audit row are written together: a row that cannot be written leaves no account (#339)", async () => {
    const refuseAudit = async (action: string | null) => {
      await db().execute(sql.raw("DROP TRIGGER IF EXISTS hp_test_fail_audit ON audit_events"));
      if (action === null) return;
      await db().execute(
        sql.raw(`CREATE OR REPLACE FUNCTION hp_test_fail_audit() RETURNS trigger AS $$
          BEGIN IF NEW.action = '${action}' THEN RAISE EXCEPTION 'audit refused'; END IF; RETURN NEW; END $$ LANGUAGE plpgsql`),
      );
      await db().execute(sql.raw("CREATE TRIGGER hp_test_fail_audit BEFORE INSERT ON audit_events FOR EACH ROW EXECUTE FUNCTION hp_test_fail_audit()"));
    };
    await refuseAudit("accounts.admin.created");

    await expect(createServerAdmin(db(), KEY, { email: "a@x.it", name: "A", password: PW })).rejects.toThrow();

    expect(await db().select().from(users)).toHaveLength(0);
    await refuseAudit(null);
    await createServerAdmin(db(), KEY, { email: "a@x.it", name: "A", password: PW });
    expect(await db().select().from(users)).toHaveLength(1);
  });

  it("resetUserPassword sets mustChangePassword, unlocks, revokes sessions", async () => {
    await createServerAdmin(db(), KEY, { email: "a@x.it", name: "A", password: PW });
    const u = await getUser("a@x.it");
    await db().update(users).set({ lockedUntil: new Date(Date.now() + 1e6), failedLoginCount: 5, totpFailedCount: 3 }).where(eq(users.id, u.id));
    await db().insert(userSessions).values({ id: "s1", userId: u.id, expiresAt: new Date(Date.now() + 1e6) });
    const { temporaryPassword } = await resetUserPassword(db(), { email: " A@x.it" });
    const after = await getUser("a@x.it");
    expect(after.mustChangePassword).toBe(true);
    expect(after.lockedUntil).toBeNull();
    expect(after.failedLoginCount).toBe(0);
    expect(after.totpFailedCount).toBe(0);
    expect(await verifyPassword(temporaryPassword, after.passwordHash!)).toBe(true);
    expect((await db().select().from(userSessions))[0]!.revokedAt).not.toBeNull();
    const audits = await db().select().from(auditEvents);
    expect(JSON.stringify(audits)).not.toContain(temporaryPassword);
    await expect(resetUserPassword(db(), { email: "nobody@x.it" })).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("resetUserTotp re-enrols admins and clears customers", async () => {
    const first = await createServerAdmin(db(), KEY, { email: "a@x.it", name: "A", password: PW });
    const re = await resetUserTotp(db(), KEY, { email: "a@x.it" });
    expect(re!.totpSecretBase32).not.toBe(first.totpSecretBase32);
    expect((await getUser("a@x.it")).totpEnabledAt).not.toBeNull();
    await db().insert(users).values({ id: "usr_c", email: "c@x.it", name: "C", passwordHash: "x", totpEnabledAt: new Date(), totpCiphertextBase64: "a", totpIvBase64: "b", totpAuthTagBase64: "c" });
    expect(await resetUserTotp(db(), KEY, { email: "C@x.it" })).toBeNull();
    const c = await getUser("c@x.it");
    expect(c.totpEnabledAt).toBeNull();
    expect(c.totpCiphertextBase64).toBeNull();
  });

  it("resetUserTotp ends the open sessions of a server administrator and of a customer, and only theirs", async () => {
    await createServerAdmin(db(), KEY, { email: "a@x.it", name: "A", password: PW });
    await createServerAdmin(db(), KEY, { email: "b@x.it", name: "B", password: PW });
    await db().insert(users).values({ id: "usr_c", email: "c@x.it", name: "C", passwordHash: "x", totpEnabledAt: new Date(), totpCiphertextBase64: "a", totpIvBase64: "b", totpAuthTagBase64: "c" });
    const [a, b] = [await getUser("a@x.it"), await getUser("b@x.it")];
    const expiresAt = new Date(Date.now() + 1e6);
    const earlier = new Date(Date.now() - 5e5);
    await db().insert(userSessions).values([
      { id: "s_a1", userId: a.id, expiresAt },
      { id: "s_a2", userId: a.id, expiresAt },
      { id: "s_a_old", userId: a.id, expiresAt, revokedAt: earlier },
      { id: "s_b", userId: b.id, expiresAt },
      { id: "s_c1", userId: "usr_c", expiresAt },
      { id: "s_c2", userId: "usr_c", expiresAt },
    ]);
    const revokedAt = async () =>
      Object.fromEntries((await db().select().from(userSessions)).map((s) => [s.id, s.revokedAt]));
    await resetUserTotp(db(), KEY, { email: "a@x.it" });
    expect(await revokedAt()).toMatchObject({ s_a1: expect.any(Date), s_a2: expect.any(Date), s_b: null, s_c1: null, s_c2: null });
    // A session revoked before the reset keeps the time it was revoked.
    expect((await revokedAt())["s_a_old"]).toEqual(earlier);
    await resetUserTotp(db(), KEY, { email: "c@x.it" });
    expect(await revokedAt()).toMatchObject({ s_c1: expect.any(Date), s_c2: expect.any(Date), s_b: null });
  });

  it("resetUserTotp refuses an unknown email and leaves every session open", async () => {
    await createServerAdmin(db(), KEY, { email: "a@x.it", name: "A", password: PW });
    const a = await getUser("a@x.it");
    await db().insert(userSessions).values({ id: "s_a", userId: a.id, expiresAt: new Date(Date.now() + 1e6) });
    await expect(resetUserTotp(db(), KEY, { email: "nobody@x.it" })).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect((await db().select().from(userSessions))[0]!.revokedAt).toBeNull();
  });

  it("unlockUser clears lockout counters and 404s on unknown email", async () => {
    await createServerAdmin(db(), KEY, { email: "a@x.it", name: "A", password: PW });
    await db().update(users).set({ lockedUntil: new Date(Date.now() + 1e6), failedLoginCount: 5, totpFailedCount: 3 }).where(eq(users.email, "a@x.it"));
    await unlockUser(db(), { email: " A@X.it " });
    const u = await getUser("a@x.it");
    expect([u.lockedUntil, u.failedLoginCount, u.totpFailedCount]).toEqual([null, 0, 0]);
    expect(await db().select().from(auditEvents).where(eq(auditEvents.action, "accounts.unlock"))).toHaveLength(1);
    await expect(unlockUser(db(), { email: "no@x.it" })).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  // Issue #411: the change, the end of the sessions and the `accounts.*` row stand or fall together.
  const refuseAuditRow = async (action: string | null) => {
    await db().execute(sql.raw("DROP TRIGGER IF EXISTS hp_test_fail_audit ON audit_events"));
    if (action === null) return;
    await db().execute(
      sql.raw(`CREATE OR REPLACE FUNCTION hp_test_fail_audit() RETURNS trigger AS $$
        BEGIN IF NEW.action = '${action}' THEN RAISE EXCEPTION 'audit refused'; END IF; RETURN NEW; END $$ LANGUAGE plpgsql`),
    );
    await db().execute(sql.raw("CREATE TRIGGER hp_test_fail_audit BEFORE INSERT ON audit_events FOR EACH ROW EXECUTE FUNCTION hp_test_fail_audit()"));
  };
  const auditCount = async (action: string): Promise<number> =>
    (await db().select().from(auditEvents).where(eq(auditEvents.action, action))).length;
  const openSessions = async (): Promise<number> =>
    (await db().select().from(userSessions)).filter((s) => s.revokedAt === null).length;
  /** A locked account with an open session; the customer one also has a second factor. */
  async function seedLockedAccounts(): Promise<void> {
    await createServerAdmin(db(), KEY, { email: "a@x.it", name: "A", password: PW });
    await db().insert(users).values({ id: "usr_c", email: "c@x.it", name: "C", passwordHash: "x", totpEnabledAt: new Date(), totpCiphertextBase64: "a", totpIvBase64: "b", totpAuthTagBase64: "c" });
    const locked = { lockedUntil: new Date(Date.now() + 1e6), failedLoginCount: 5, totpFailedCount: 3 };
    await db().update(users).set(locked);
    const a = await getUser("a@x.it");
    const expiresAt = new Date(Date.now() + 1e6);
    await db().insert(userSessions).values([
      { id: "s_a", userId: a.id, expiresAt },
      { id: "s_c", userId: "usr_c", expiresAt },
    ]);
  }

  it("resetUserPassword and its audit row stand or fall together: a row that cannot be written leaves the hash, the lock and the sessions as they were (#411)", async () => {
    await seedLockedAccounts();
    const before = await getUser("a@x.it");
    await refuseAuditRow("accounts.password.reset");

    await expect(resetUserPassword(db(), { email: "a@x.it" })).rejects.toThrow();

    expect(await getUser("a@x.it")).toEqual(before);
    expect(await openSessions()).toBe(2);
    expect(await auditCount("accounts.password.reset")).toBe(0);
    await refuseAuditRow(null);
    const { temporaryPassword } = await resetUserPassword(db(), { email: "a@x.it" });
    expect(await verifyPassword(temporaryPassword, (await getUser("a@x.it")).passwordHash!)).toBe(true);
    expect(await openSessions()).toBe(1);
    expect(await auditCount("accounts.password.reset")).toBe(1);
  });

  it("resetUserTotp and its audit row stand or fall together, for a server administrator and for a customer (#411)", async () => {
    await seedLockedAccounts();
    for (const [email, action] of [
      ["a@x.it", "accounts.totp.reset"],
      ["c@x.it", "accounts.totp.cleared"],
    ] as const) {
      const before = await getUser(email);
      await refuseAuditRow(action);

      await expect(resetUserTotp(db(), KEY, { email })).rejects.toThrow();

      expect(await getUser(email), email).toEqual(before);
      expect(await openSessions(), email).toBe(2);
      expect(await auditCount(action), email).toBe(0);
      await refuseAuditRow(null);
    }
    await resetUserTotp(db(), KEY, { email: "a@x.it" });
    await resetUserTotp(db(), KEY, { email: "c@x.it" });
    expect(await openSessions()).toBe(0);
    expect(await auditCount("accounts.totp.reset")).toBe(1);
    expect(await auditCount("accounts.totp.cleared")).toBe(1);
  });

  it("unlockUser and its audit row stand or fall together: a row that cannot be written leaves the lock as it was (#411)", async () => {
    await seedLockedAccounts();
    const before = await getUser("a@x.it");
    await refuseAuditRow("accounts.unlock");

    await expect(unlockUser(db(), { email: "a@x.it" })).rejects.toThrow();

    expect(await getUser("a@x.it")).toEqual(before);
    expect(before.lockedUntil).not.toBeNull();
    expect(await auditCount("accounts.unlock")).toBe(0);
    await refuseAuditRow(null);
    await unlockUser(db(), { email: "a@x.it" });
    expect((await getUser("a@x.it")).lockedUntil).toBeNull();
    expect(await auditCount("accounts.unlock")).toBe(1);
  });

  it("the three commands work inside the caller's transaction: when it ends in an error, none of them has changed anything (#411)", async () => {
    await seedLockedAccounts();
    const before = [await getUser("a@x.it"), await getUser("c@x.it")];

    await expect(
      db().transaction(async (tx) => {
        await resetUserPassword(tx, { email: "a@x.it" });
        await resetUserTotp(tx, KEY, { email: "a@x.it" });
        await resetUserTotp(tx, KEY, { email: "c@x.it" });
        await unlockUser(tx, { email: "c@x.it" });
        throw new Error("the caller's own row failed");
      }),
    ).rejects.toThrow("the caller's own row failed");

    expect([await getUser("a@x.it"), await getUser("c@x.it")]).toEqual(before);
    expect(await openSessions()).toBe(2);
    expect((await db().select().from(auditEvents)).filter((r) => r.action.startsWith("accounts.") && r.action !== "accounts.admin.created")).toEqual([]);
  });

  it("runCli migrates a fresh, unmigrated database before running the command", async () => {
    const fresh = createDatabaseClient({ mode: "pglite" });
    const lines: string[] = [];
    const write = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((chunk: string) => (lines.push(chunk), true)) as typeof process.stdout.write;
    try {
      await runCli(["setup", "--name", "Test", "--hostname", "host.test", "--ipv4", "10.0.0.1"], fresh);
    } finally {
      process.stdout.write = write;
    }
    expect(JSON.parse(lines[0]!)).toMatchObject({ hostId: expect.any(String) });
  });
});
