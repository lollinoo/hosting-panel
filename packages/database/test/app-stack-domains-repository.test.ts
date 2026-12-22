import { MAX_APP_STACK_DOMAINS } from "@hosting-panel/contracts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  addAppStackDomainsTransactional,
  AppStackDomainError,
  appStackComponents,
  appStackDomains,
  appStackPrimaryDomain,
  appStacks,
  appTemplates,
  appTemplateVersions,
  createDatabaseClient,
  createSiteTransactional,
  customerBranding,
  customerBrandingDomains,
  retiringBrandingDomains,
  domains,
  eq,
  getAppStackPrimaryDomain,
  hostAllocations,
  hosts,
  insertTlsCertificateWithVersion,
  listAppStackDomains,
  listAppStackDomainsDue,
  listAppStackHostnames,
  organizations,
  platformInstallations,
  removeAppStackDomainTransactional,
  sites,
  sql,
  updateAppStackDomainRoutingTransactional,
  tlsCertificates,
  tlsCertificateVersions,
  TlsCoverageError,
  updateAppStackDomainState,
  type AppStackDomainRouting,
  type AppStackDomainRow,
  type DatabaseClient,
  type HostingPanelDatabase,
} from "../src/index.js";

// Web addresses of a stack: one hostname has one owner across sites, stacks and the panel host (pre-check, then the
// 0025 triggers), at most MAX_APP_STACK_DOMAINS per stack, and no published manual certificate may capture one.
const orgA = "org_sd_a";
const orgB = "org_sd_b";
const ALLOC: Record<string, string> = { [orgA]: "alloc_sd_a", [orgB]: "alloc_sd_b" };

describe("@hosting-panel/database — app stack domains repository", () => {
  let client: DatabaseClient;
  const db = (): HostingPanelDatabase => client.db;
  let counter = 0;

  async function stack(org = orgA): Promise<string> {
    counter += 1;
    const id = `stk_sd_${String(counter)}`;
    await db().insert(appStacks).values({
      id,
      organizationId: org,
      hostAllocationId: ALLOC[org]!,
      templateId: "atpl_sd",
      templateVersionId: "atv_sd1",
      name: `Stack ${String(counter)}`,
    });
    await db().insert(appStackComponents).values({ stackId: id, organizationId: org, componentKey: "web" });
    return id;
  }

  const add = (stackId: string, hostnames: string[], org = orgA, componentKey = "web") =>
    addAppStackDomainsTransactional(db(), {
      organizationId: org,
      stackId,
      entries: hostnames.map((hostname) => ({ hostname, componentKey, internalPort: 8080 })),
    });

  async function certificate(org: string, sanDns: string[]) {
    counter += 1;
    const created = await insertTlsCertificateWithVersion(db(), {
      organizationId: org,
      name: `cert ${String(counter)}`,
      createdForSiteId: null,
      createdByUserId: null,
      masterKey: "e".repeat(64),
      version: {
        leafPem: "-----BEGIN CERTIFICATE-----\nLEAF\n-----END CERTIFICATE-----\n",
        chainPem: "",
        privateKeyPem: "-----BEGIN PRIVATE KEY-----\nKEY\n-----END PRIVATE KEY-----\n",
        subject: "CN=test",
        issuer: "CN=Test CA",
        serialNumber: String(counter),
        fingerprintSha256: counter.toString(16).padStart(64, "0"),
        notBefore: new Date("2026-11-01T00:00:00.000Z"),
        notAfter: new Date("2027-11-01T00:00:00.000Z"),
        sanDns,
        keyType: "ec",
        keyBits: 256,
      },
    });
    await db().update(tlsCertificateVersions).set({ status: "active" }).where(eq(tlsCertificateVersions.id, created.versionId));
  }

  async function site(org: string, initialDomain?: string) {
    counter += 1;
    const created = await createSiteTransactional(db(), {
      organizationId: org,
      hostAllocationId: ALLOC[org]!,
      name: `Site ${String(counter)}`,
      slug: `sd-site-${String(counter)}`,
      phpVersion: "8.4",
      siteType: "wordpress",
      ...(initialDomain === undefined ? {} : { initialDomain }),
    });
    return created.site.id;
  }

  beforeAll(async () => {
    client = createDatabaseClient({ mode: "pglite" });
    await client.migrate();
    await db().insert(platformInstallations).values({ id: "pin_sd", name: "Platform" });
    await db().insert(hosts).values({
      id: "hst_sd",
      platformInstallationId: "pin_sd",
      name: "sd-host",
      hostname: "panel.sd.example",
      ipv4Address: "10.0.0.41",
      totalCpuMilli: 4000,
      totalMemoryBytes: "4000000000",
      totalStorageBytes: "100000000000",
    });
    for (const org of [orgA, orgB]) {
      await db().insert(organizations).values({ id: org, platformInstallationId: "pin_sd", name: org, slug: org.replace(/_/g, "-") });
      await db().insert(hostAllocations).values({ id: ALLOC[org]!, hostId: "hst_sd", organizationId: org, status: "active" });
    }
    await db().insert(appTemplates).values({ id: "atpl_sd", slug: "sd-alpha", name: "Alpha", category: "web" });
    await db().insert(appTemplateVersions).values({
      id: "atv_sd1",
      templateId: "atpl_sd",
      versionNumber: 1,
      source: "x",
      specVersion: 1,
      compiledSchema: {},
      specHash: "a".repeat(64),
    });
  }, 120_000);

  afterAll(async () => {
    await client.close();
  });

  it("adds hostnames sorted, pending and due for a DNS check, and skips names already on the stack", async () => {
    const id = await stack();
    const rows = await add(id, ["b.add.example", "a.add.example"]);
    expect(rows.map((r) => r.hostname)).toEqual(["a.add.example", "b.add.example"]);
    for (const row of rows) {
      expect(row).toMatchObject({ stackId: id, organizationId: orgA, componentKey: "web", internalPort: 8080, status: "pending" });
      expect(row.id).toMatch(/^sdom_[0-9a-f]{24}$/);
      expect(row.dnsNextCheckAt.getTime()).toBeLessThanOrEqual(Date.now());
    }
    const again = await add(id, ["a.add.example", "c.add.example"]);
    expect(again.map((r) => r.hostname)).toEqual(["c.add.example"]);
    expect((await listAppStackDomains(db(), { organizationId: orgA, stackId: id })).map((r) => r.hostname)).toEqual([
      "a.add.example",
      "b.add.example",
      "c.add.example",
    ]);
  });

  it(`refuses more than ${String(MAX_APP_STACK_DOMAINS)} hostnames per stack`, async () => {
    const id = await stack();
    const names = Array.from({ length: MAX_APP_STACK_DOMAINS }, (_, i) => `n${String(i)}.limit.example`);
    await add(id, names);
    await expect(add(id, ["extra.limit.example"])).rejects.toMatchObject({ code: "DOMAIN_LIMIT" });
    await expect(add(id, [names[0]!])).resolves.toEqual([]);
    const other = await stack();
    await expect(add(other, [...names.map((n) => `x${n}`), "y.limit.example"])).rejects.toMatchObject({ code: "DOMAIN_LIMIT" });
    expect(await listAppStackDomains(db(), { organizationId: orgA, stackId: other })).toEqual([]);
  });

  it("refuses a stack of another organization or a deleted stack with NOT_FOUND", async () => {
    const id = await stack();
    await expect(add(id, ["nf.example"], orgB)).rejects.toMatchObject({ code: "NOT_FOUND" });
    await db().update(appStacks).set({ status: "deleted", deletedAt: new Date() }).where(eq(appStacks.id, id));
    await expect(add(id, ["nf.example"])).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("refuses a hostname held by a site, another stack or the panel host (pre-check)", async () => {
    await site(orgB, "site.conflict.example");
    const other = await stack(orgB);
    await add(other, ["stack.conflict.example"], orgB);
    const id = await stack();
    for (const hostname of ["site.conflict.example", "stack.conflict.example", "panel.sd.example"]) {
      const refusal = await add(id, [hostname]).catch((e: unknown) => e);
      expect(refusal).toBeInstanceOf(AppStackDomainError);
      expect(refusal).toMatchObject({ code: "DOMAIN_CONFLICT" });
      expect((refusal as Error).message).not.toMatch(/conflict\.example|sd\.example|org_sd/);
    }
    expect(await listAppStackDomains(db(), { organizationId: orgA, stackId: id })).toEqual([]);
  });

  it("keeps claims exclusive between customer panel domains, sites, applications and server hosts", async () => {
    const hostname = "portal.claim.example";
    const app = await stack(orgB);
    await add(app, ["stack.claim.example"], orgB);
    await site(orgB, "site.claim.example");
    for (const name of ["stack.claim.example", "site.claim.example", "panel.sd.example"]) {
      await expect(db().insert(customerBrandingDomains).values({ organizationId: orgA, hostname: name, txtValue: "proof" }))
        .rejects.toMatchObject({ cause: { code: "23505" } });
    }
    await db().insert(customerBrandingDomains).values({ organizationId: orgA, hostname, txtValue: "proof" });
    await expect(add(app, [hostname], orgB)).rejects.toMatchObject({ code: "DOMAIN_CONFLICT" });
    await expect(site(orgB, hostname)).rejects.toMatchObject({ cause: { code: "23505" } });
    await expect(db().update(hosts).set({ hostname })).rejects.toMatchObject({ cause: { code: "23505" } });
    await db().delete(customerBrandingDomains);
    expect(await db().select().from(retiringBrandingDomains)).toEqual([{ hostname }]);
    await expect(add(app, [hostname], orgB)).rejects.toMatchObject({ code: "DOMAIN_CONFLICT" });
    await expect(site(orgB, hostname)).rejects.toMatchObject({ cause: { code: "23505" } });
    await expect(db().update(hosts).set({ hostname })).rejects.toMatchObject({ cause: { code: "23505" } });
    await db().delete(retiringBrandingDomains);
    await expect(add(app, [hostname], orgB)).resolves.toHaveLength(1);
  });

  it("cleans customer data and keeps the hostname reserved when an older API only marks the organization deleted", async () => {
    const organizationId = "org_old";
    const hostname = "portal.old.example";
    await db().insert(organizations).values({ id: organizationId, platformInstallationId: "pin_sd", name: "Old", slug: "old" });
    await db().insert(customerBranding).values({ organizationId, revision: 1, images: { logo: "bytes" } });
    await db().insert(customerBrandingDomains).values({ organizationId, hostname, txtValue: "old-proof" });
    await db().update(organizations).set({ deletedAt: new Date() }).where(eq(organizations.id, organizationId));
    expect(await db().select().from(customerBranding)).toEqual([]);
    expect(await db().select().from(customerBrandingDomains)).toEqual([]);
    expect(await db().select().from(retiringBrandingDomains)).toEqual([{ hostname }]);
    await expect(db().insert(customerBrandingDomains).values({ organizationId: orgA, hostname, txtValue: "new-proof" }))
      .rejects.toMatchObject({ cause: { code: "23505" } });
    await db().delete(retiringBrandingDomains);
  });

  it("refuses a hostname a site removed while its published route file still serves it, until a file without it is published", async () => {
    const siteId = await site(orgB, "removed.conflict.example");
    const route = (hostname: string) => ({ hostname, tls: false, httpsRedirect: false, redirectTo: null });
    await db().update(sites).set({ appliedRoutes: [route("removed.conflict.example")] }).where(eq(sites.id, siteId));
    await db().delete(domains).where(eq(domains.siteId, siteId));
    const id = await stack();
    const refusal = await add(id, ["removed.conflict.example"]).catch((e: unknown) => e);
    expect(refusal).toBeInstanceOf(AppStackDomainError);
    // Not the refusal of a name another owner uses: it frees by itself, whoever asks.
    expect(refusal).toMatchObject({ code: "DOMAIN_HELD" });
    expect((refusal as Error).message).not.toMatch(/conflict\.example|org_sd/);
    expect(await listAppStackDomains(db(), { organizationId: orgA, stackId: id })).toEqual([]);

    await db().update(sites).set({ appliedRoutes: [route("other.conflict.example")] }).where(eq(sites.id, siteId));
    expect(await add(id, ["removed.conflict.example"])).toHaveLength(1);
  });

  it("maps the hostname-claim trigger of a site insert landing after the pre-check to DOMAIN_CONFLICT", async () => {
    const siteId = await site(orgB);
    const id = await stack();
    // PGlite has one connection: a BEFORE trigger that sorts first stands in for the concurrent site writer.
    await db().execute(
      sql.raw(`CREATE FUNCTION sd_race() RETURNS TRIGGER AS $$ BEGIN
        INSERT INTO domains (id, site_id, organization_id, hostname) VALUES ('dom_sd_race', '${siteId}', '${orgB}', NEW.hostname);
        RETURN NEW; END; $$ LANGUAGE plpgsql`),
    );
    await db().execute(sql.raw("CREATE TRIGGER trg_a_sd_race BEFORE INSERT ON app_stack_domains FOR EACH ROW EXECUTE FUNCTION sd_race()"));
    try {
      await expect(add(id, ["race.example"])).rejects.toMatchObject({ code: "DOMAIN_CONFLICT" });
    } finally {
      await db().execute(sql.raw("DROP TRIGGER trg_a_sd_race ON app_stack_domains"));
      await db().execute(sql.raw("DROP FUNCTION sd_race()"));
    }
    expect(await listAppStackDomains(db(), { organizationId: orgA, stackId: id })).toEqual([]);
  });

  it("refuses a hostname captured by a published manual certificate", async () => {
    const id = await stack();
    try {
      await certificate(orgB, ["*.foreign.example"]);
      const foreign = await add(id, ["shop.foreign.example"]).catch((e: unknown) => e);
      expect(foreign).toBeInstanceOf(TlsCoverageError);
      expect(foreign).toMatchObject({ code: "DOMAIN_CONFLICT", reason: "foreign_coverage" });
      await certificate(orgA, ["*.own.example"]);
      const own = await add(id, ["shop.own.example"]).catch((e: unknown) => e);
      expect(own).toBeInstanceOf(TlsCoverageError);
      expect(own).toMatchObject({ code: "CERTIFICATE_IN_USE", reason: "captures_host", hostname: "shop.own.example" });
    } finally {
      await db().delete(tlsCertificates);
    }
    expect(await listAppStackDomains(db(), { organizationId: orgA, stackId: id })).toEqual([]);
  });

  it("refuses an unknown component with VALIDATION_ERROR", async () => {
    const id = await stack();
    await expect(add(id, ["comp.example"], orgA, "nope")).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
  });

  it("removes a hostname of the stack only", async () => {
    const id = await stack();
    const [row] = await add(id, ["rm.example"]);
    await expect(removeAppStackDomainTransactional(db(), { organizationId: orgB, stackId: id, domainId: row!.id })).resolves.toBe(false);
    await expect(removeAppStackDomainTransactional(db(), { organizationId: orgA, stackId: id, domainId: row!.id })).resolves.toBe(true);
    await expect(removeAppStackDomainTransactional(db(), { organizationId: orgA, stackId: id, domainId: row!.id })).resolves.toBe(false);
    expect(await listAppStackDomains(db(), { organizationId: orgA, stackId: id })).toEqual([]);
  });

  it("lists due rows of live stacks only, by next check, and updates the state with compare-and-set", async () => {
    const live = await stack();
    const deleted = await stack();
    const [due, later] = await add(live, ["due1.example", "due2.example"]);
    await add(deleted, ["gone.example"]);
    await db().update(appStacks).set({ status: "deleted", deletedAt: new Date() }).where(eq(appStacks.id, deleted));
    const future = new Date(Date.now() + 3600_000);
    await expect(updateAppStackDomainState(db(), { domainId: later!.id, set: { dnsNextCheckAt: future } })).resolves.toBe(true);
    const dueIds = (await listAppStackDomainsDue(db(), { now: new Date(), limit: 100 })).map((r) => r.id);
    expect(dueIds).toContain(due!.id);
    expect(dueIds).not.toContain(later!.id);
    expect((await listAppStackDomains(db(), { organizationId: orgA, stackId: deleted })).some((r) => dueIds.includes(r.id))).toBe(false);
    expect(await listAppStackDomainsDue(db(), { now: new Date(), limit: 1 })).toHaveLength(1);

    const set = { certStatus: "requested" as const, certRequestedAt: new Date() };
    await expect(updateAppStackDomainState(db(), { domainId: due!.id, expect: { certStatus: "none" }, set })).resolves.toBe(true);
    await expect(updateAppStackDomainState(db(), { domainId: due!.id, expect: { certStatus: "none" }, set })).resolves.toBe(false);
    const [stored] = (await listAppStackDomains(db(), { organizationId: orgA, stackId: live })).filter((r) => r.id === due!.id);
    expect(stored).toMatchObject({ certStatus: "requested" });
    expect(stored!.updatedAt.getTime()).toBeGreaterThan(due!.updatedAt.getTime());
    await expect(updateAppStackDomainState(db(), { domainId: "sdom_missing", set })).resolves.toBe(false);
  });

  it("lists every stack hostname with its organization", async () => {
    await add(await stack(orgA), ["host-a.list.example"]);
    await add(await stack(orgB), ["host-b.list.example"], orgB);
    const all = await listAppStackHostnames(db());
    expect(all).toContainEqual({ hostname: "host-a.list.example", organizationId: orgA, status: "pending", certStatus: "none" });
    expect(all).toContainEqual({ hostname: "host-b.list.example", organizationId: orgB, status: "pending", certStatus: "none" });
  });

  // ---- routing options (0026, ADR-0037) ----
  const VERIFIER = "$apr1$r31.....$HqJZimcKQFAMYayBlzkrA/";
  const OTHER_VERIFIER = "$apr1$abcdefgh$0123456789./ABCDEFGHIJ";
  const NONE: AppStackDomainRouting = { redirectToDomainId: null, compression: false, protection: null, pathRoutes: [] };
  const RULE = { pathPrefix: "/api", componentKey: "web", port: 8080, stripPrefix: true };
  const route = (stackId: string, domainId: string, routing: Partial<AppStackDomainRouting>, org = orgA) =>
    updateAppStackDomainRoutingTransactional(db(), { organizationId: org, stackId, domainId, routing: { ...NONE, ...routing } });
  const options = (row: { redirectToDomainId: string | null; compression: boolean; accessUsername: string | null; accessPasswordHash: string | null; pathRoutes: unknown }) => ({
    redirectToDomainId: row.redirectToDomainId,
    compression: row.compression,
    accessUsername: row.accessUsername,
    accessPasswordHash: row.accessPasswordHash,
    pathRoutes: row.pathRoutes,
  });

  it("a new address has no option, and an update replaces every option and returns the row before and after", async () => {
    const id = await stack();
    const [row] = await add(id, ["opt.example"]);
    expect(options(row!)).toEqual({ redirectToDomainId: null, compression: false, accessUsername: null, accessPasswordHash: null, pathRoutes: [] });
    const first = await route(id, row!.id, { compression: true, protection: { username: "team", passwordHash: VERIFIER }, pathRoutes: [RULE] });
    expect(options(first.before)).toEqual(options(row!));
    expect(options(first.after)).toEqual({ redirectToDomainId: null, compression: true, accessUsername: "team", accessPasswordHash: VERIFIER, pathRoutes: [RULE] });
    expect(first.after.updatedAt.getTime()).toBeGreaterThanOrEqual(row!.updatedAt.getTime());
    // The other columns of the row are not touched.
    expect(first.after).toMatchObject({ hostname: "opt.example", status: "pending", dnsStatus: "unchecked", certStatus: "none" });
    const cleared = await route(id, row!.id, {});
    expect(options(cleared.after)).toEqual(options(row!));
  });

  it("a new address is created with compression on only when its entry says so", async () => {
    const id = await stack();
    const made = await addAppStackDomainsTransactional(db(), {
      organizationId: orgA,
      stackId: id,
      entries: [
        { hostname: "gz-on.example", componentKey: "web", internalPort: 8080, compression: true },
        { hostname: "gz-off.example", componentKey: "web", internalPort: 8080, compression: false },
        { hostname: "gz-none.example", componentKey: "web", internalPort: 8080 },
      ],
    });
    expect(Object.fromEntries(made.map((row) => [row.hostname, row.compression]))).toEqual({
      "gz-on.example": true,
      "gz-off.example": false,
      "gz-none.example": false,
    });
    for (const row of made) expect({ ...options(row), compression: false }).toEqual({ redirectToDomainId: null, compression: false, accessUsername: null, accessPasswordHash: null, pathRoutes: [] });
  });

  describe("an application that opens its first-time setup in the browser (#51)", () => {
    const protection = { username: "setup", passwordHash: VERIFIER };
    const guarded = (stackId: string, hostnames: string[], extra: { protection?: typeof protection } = {}) =>
      addAppStackDomainsTransactional(db(), {
        organizationId: orgA,
        stackId,
        entries: hostnames.map((hostname) => ({ hostname, componentKey: "web", internalPort: 8080 })),
        protectFirstAddress: true,
        ...extra,
      });

    it("stores the user name and the verifier in the new row, for any application", async () => {
      const id = await stack();
      const [row] = await addAppStackDomainsTransactional(db(), {
        organizationId: orgA,
        stackId: id,
        entries: [{ hostname: "kept-behind.example", componentKey: "web", internalPort: 8080 }],
        protection,
      });
      expect(options(row!)).toEqual({ redirectToDomainId: null, compression: false, accessUsername: "setup", accessPasswordHash: VERIFIER, pathRoutes: [] });
      const [stored] = await listAppStackDomains(db(), { organizationId: orgA, stackId: id });
      expect(options(stored!)).toEqual(options(row!));
    });

    it("refuses an address without a password while the application has no live address that is open to all", async () => {
      const id = await stack();
      await expect(guarded(id, ["first-open.example"])).rejects.toMatchObject({ name: "AppStackDomainError", code: "PROTECTION_REQUIRED" });
      expect(await listAppStackDomains(db(), { organizationId: orgA, stackId: id })).toEqual([]);
    });

    it("accepts the first address behind a password, and the row carries the verifier", async () => {
      const id = await stack();
      const [row] = await guarded(id, ["first-closed.example"], { protection });
      expect(row).toMatchObject({ hostname: "first-closed.example", accessUsername: "setup", accessPasswordHash: VERIFIER });
    });

    it("then still asks for a password while every address is behind one, and accepts an open one only after an open one lives", async () => {
      const id = await stack();
      await guarded(id, ["closed-one.example"], { protection });
      await expect(guarded(id, ["closed-two.example"])).rejects.toMatchObject({ code: "PROTECTION_REQUIRED" });
      await guarded(id, ["closed-two.example"], { protection });
      const [one] = await listAppStackDomains(db(), { organizationId: orgA, stackId: id });
      // The customer opens the first address to the public with the routing form: the rule no longer applies.
      await route(id, one!.id, {});
      const [open] = await guarded(id, ["opened-later.example"]);
      expect(open).toMatchObject({ hostname: "opened-later.example", accessUsername: null, accessPasswordHash: null });
    });

    it("counts only an address that serves the application: not one that redirects, not one being removed", async () => {
      const id = await stack();
      const [a, b] = await add(id, ["open-a.example", "open-b.example"]);
      await route(id, b!.id, { redirectToDomainId: a!.id });
      await route(id, a!.id, { protection });
      // a is behind a password and b only redirects to it.
      await expect(guarded(id, ["third.example"])).rejects.toMatchObject({ code: "PROTECTION_REQUIRED" });
      await route(id, a!.id, {});
      await expect(guarded(id, ["third.example"])).resolves.toHaveLength(1);

      // The only address that serves it is being removed (its route file is published): the next one is asked again.
      const leaving = await published();
      const [gone, kept] = await add(leaving, ["leaving.example", "behind.example"]);
      await route(leaving, kept!.id, { protection });
      await removeAppStackDomainTransactional(db(), { organizationId: orgA, stackId: leaving, domainId: gone!.id });
      await expect(guarded(leaving, ["after-removal.example"])).rejects.toMatchObject({ code: "PROTECTION_REQUIRED" });
    });

    it("asks again after every address was removed, which the customer is told", async () => {
      const id = await stack();
      const [only] = await add(id, ["only-open.example"]);
      await removeAppStackDomainTransactional(db(), { organizationId: orgA, stackId: id, domainId: only!.id });
      await expect(guarded(id, ["after-removal.example"])).rejects.toMatchObject({ code: "PROTECTION_REQUIRED" });
    });

    it("is not asked of an address the application already has, which adds nothing", async () => {
      const id = await stack();
      await guarded(id, ["repeat.example"], { protection });
      expect(await guarded(id, ["repeat.example"])).toEqual([]);
    });

    it("leaves an application that does not ask for it as it was: an open first address is accepted", async () => {
      const id = await stack();
      const [row] = await add(id, ["plain.example"]);
      expect(row).toMatchObject({ accessUsername: null, accessPasswordHash: null });
    });
  });

  it("keeps the stored verifier when none is sent, replaces it when one is, and refuses to keep one that was never set", async () => {
    const id = await stack();
    const [row] = await add(id, ["pw.example"]);
    await expect(route(id, row!.id, { protection: { username: "team" } })).rejects.toMatchObject({ code: "PASSWORD_REQUIRED" });
    await route(id, row!.id, { protection: { username: "team", passwordHash: VERIFIER } });
    const renamed = await route(id, row!.id, { protection: { username: "staff" } });
    expect(options(renamed.after)).toMatchObject({ accessUsername: "staff", accessPasswordHash: VERIFIER });
    const changed = await route(id, row!.id, { protection: { username: "staff", passwordHash: OTHER_VERIFIER } });
    expect(changed.after.accessPasswordHash).toBe(OTHER_VERIFIER);
    await route(id, row!.id, {});
    await expect(route(id, row!.id, { protection: { username: "staff" } })).rejects.toMatchObject({ code: "PASSWORD_REQUIRED" });
  });

  it("redirects only to another address of the same stack, never in a chain, and removing the target clears the redirect", async () => {
    const id = await stack();
    const [a, b, c] = await add(id, ["a.redir.example", "b.redir.example", "c.redir.example"]);
    // The first address is the primary and does not redirect (ADR-0037 R14): b is, so that a can.
    await route(id, b!.id, { primary: true });
    const other = await stack();
    const [foreign] = await add(other, ["foreign.redir.example"]);
    const otherOrg = await stack(orgB);
    const [tenant] = await add(otherOrg, ["tenant.redir.example"], orgB);
    for (const target of [a!.id, foreign!.id, tenant!.id, "sdom_missing"]) {
      await expect(route(id, a!.id, { redirectToDomainId: target })).rejects.toMatchObject({ code: "REDIRECT_TARGET" });
    }
    const redirected = await route(id, a!.id, { redirectToDomainId: b!.id, compression: true });
    expect(options(redirected.after)).toMatchObject({ redirectToDomainId: b!.id, compression: true });
    // b is a destination: it cannot start redirecting; c cannot redirect to a, which redirects.
    await expect(route(id, b!.id, { redirectToDomainId: c!.id })).rejects.toMatchObject({ code: "REDIRECT_CHAIN" });
    await expect(route(id, c!.id, { redirectToDomainId: a!.id })).rejects.toMatchObject({ code: "REDIRECT_CHAIN" });
    await expect(route(id, c!.id, { redirectToDomainId: b!.id })).resolves.toMatchObject({ after: { redirectToDomainId: b!.id } });
    await expect(removeAppStackDomainTransactional(db(), { organizationId: orgA, stackId: id, domainId: b!.id })).resolves.toBe(true);
    const left = await listAppStackDomains(db(), { organizationId: orgA, stackId: id });
    expect(left.map((r) => [r.hostname, r.redirectToDomainId, r.compression])).toEqual([
      ["a.redir.example", null, true],
      ["c.redir.example", null, false],
    ]);
  });

  it("refuses an address of another organization, of a deleted stack or of another stack with NOT_FOUND", async () => {
    const id = await stack();
    const [row] = await add(id, ["nf.opt.example"]);
    const other = await stack();
    await expect(route(id, row!.id, { compression: true }, orgB)).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(route(other, row!.id, { compression: true })).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(route(id, "sdom_missing", { compression: true })).rejects.toMatchObject({ code: "NOT_FOUND" });
    await db().update(appStacks).set({ status: "deleted", deletedAt: new Date() }).where(eq(appStacks.id, id));
    await expect(route(id, row!.id, { compression: true })).rejects.toMatchObject({ code: "NOT_FOUND" });
    const [stored] = await listAppStackDomains(db(), { organizationId: orgA, stackId: id });
    expect(stored!.compression).toBe(false);
  });

  // ---- an address being removed (issue #112) ----
  /** A stack whose route file is published: its addresses may be in it. */
  async function published(org = orgA): Promise<string> {
    const id = await stack(org);
    await db().update(appStacks).set({ appliedRoutesHash: "f".repeat(64) }).where(eq(appStacks.id, id));
    return id;
  }
  const remove = (stackId: string, domainId: string) => removeAppStackDomainTransactional(db(), { organizationId: orgA, stackId, domainId });
  const everyRow = (stackId: string) => listAppStackDomains(db(), { organizationId: orgA, stackId, includeRemoving: true });

  it("with a route file published, a removal marks the address, which keeps its host name until a file without it is", async () => {
    const id = await published();
    const [row] = await add(id, ["mark.example"]);
    await expect(remove(id, row!.id)).resolves.toBe(true);
    expect(await listAppStackDomains(db(), { organizationId: orgA, stackId: id })).toEqual([]);
    const [marked, ...more] = await everyRow(id);
    expect(more).toEqual([]);
    expect(marked).toMatchObject({ id: row!.id, hostname: "mark.example" });
    expect(marked!.removalRequestedAt).toBeInstanceOf(Date);
    const refusal = await add(await stack(orgB), ["mark.example"], orgB).catch((e: unknown) => e);
    expect(refusal).toMatchObject({ code: "DOMAIN_CONFLICT" });
    expect((refusal as Error).message).not.toMatch(/mark\.example|org_sd/);
    await expect(site(orgB, "mark.example")).rejects.toThrow();
    expect(await listAppStackHostnames(db())).toContainEqual(expect.objectContaining({ hostname: "mark.example" }));
  });

  it("refuses a second removal, an edit and the same name again on an address being removed, and counts it in no limit", async () => {
    const id = await published();
    const names = Array.from({ length: MAX_APP_STACK_DOMAINS }, (_, i) => `n${String(i)}.removing.example`);
    const [first] = await add(id, names);
    await remove(id, first!.id);
    await expect(remove(id, first!.id)).rejects.toMatchObject({ code: "REMOVING" });
    await expect(route(id, first!.id, { compression: true })).rejects.toMatchObject({ code: "REMOVING" });
    const again = await add(id, [first!.hostname]).catch((e: unknown) => e);
    expect(again).toBeInstanceOf(AppStackDomainError);
    expect(again).toMatchObject({ code: "DOMAIN_CONFLICT" });
    await expect(add(id, ["extra.removing.example"])).resolves.toHaveLength(1);
    expect(await everyRow(id)).toHaveLength(MAX_APP_STACK_DOMAINS + 1);
    const [marked] = (await everyRow(id)).filter((r) => r.id === first!.id);
    expect(marked!.compression).toBe(false);
  });

  it("an address being removed is no redirect target; the redirects to it end at once, its own one blocks nothing", async () => {
    const id = await published();
    const [a, b, c, d] = await add(id, ["a.going.example", "b.going.example", "c.going.example", "d.going.example"]);
    // The primary does not redirect (ADR-0037 R14): b is, so that a can.
    await route(id, b!.id, { primary: true });
    await route(id, a!.id, { redirectToDomainId: b!.id, compression: true });
    await route(id, d!.id, { redirectToDomainId: c!.id });
    await remove(id, b!.id);
    await remove(id, d!.id);
    expect((await listAppStackDomains(db(), { organizationId: orgA, stackId: id })).map((r) => [r.hostname, r.redirectToDomainId, r.compression])).toEqual([
      ["a.going.example", null, true],
      ["c.going.example", null, false],
    ]);
    await expect(route(id, c!.id, { redirectToDomainId: b!.id })).rejects.toMatchObject({ code: "REDIRECT_TARGET" });
    // d, being removed, still redirects to c in the published file: c may redirect all the same.
    await expect(route(id, c!.id, { redirectToDomainId: a!.id })).resolves.toMatchObject({ after: { redirectToDomainId: a!.id } });
  });

  it("with no route file published, a removal deletes the address and frees the name at once", async () => {
    const id = await stack();
    const [row] = await add(id, ["free.removing.example"]);
    await expect(remove(id, row!.id)).resolves.toBe(true);
    expect(await everyRow(id)).toEqual([]);
    await expect(add(await stack(orgB), ["free.removing.example"], orgB)).resolves.toHaveLength(1);
  });

  describe("a redirect whose target is removed takes on the protection of the target (#51)", () => {
    const GUARD = { username: "guard", passwordHash: VERIFIER };

    /** a is the target (behind `protection`, or open), b and c redirect to it, d is an open address of its own and e another protected one. */
    async function redirectedTo(stackId: string, protection: { username: string; passwordHash: string } | null) {
      const tag = stackId.replace(/\D/g, "");
      const [a, b, c, d, e] = await add(stackId, ["a", "b", "c", "d", "e"].map((label) => `${label}.s${tag}.heir.example`));
      await route(stackId, a!.id, { protection });
      await route(stackId, b!.id, { redirectToDomainId: a!.id, compression: true });
      await route(stackId, c!.id, { redirectToDomainId: a!.id });
      await route(stackId, e!.id, { protection: { username: "other", passwordHash: OTHER_VERIFIER } });
      return { a: a!, b: b!, c: c!, d: d!, e: e! };
    }
    const byName = async (stackId: string): Promise<Record<string, AppStackDomainRow>> =>
      Object.fromEntries((await listAppStackDomains(db(), { organizationId: orgA, stackId })).map((r) => [r.hostname.split(".")[0]!, r]));

    for (const [label, make] of [
      ["with no route file published, where the row goes at once", () => stack()],
      ["with a route file published, where the row is marked and goes with the next file", () => published()],
    ] as const) {
      it(`${label}: the addresses that redirected to it are behind its user name and verifier`, async () => {
        const id = await make();
        const { a, b, c, d } = await redirectedTo(id, GUARD);
        await expect(remove(id, a.id)).resolves.toBe(true);
        const left = await byName(id);
        expect(left.a).toBeUndefined();
        for (const heir of [left.b!, left.c!]) {
          expect(options(heir)).toMatchObject({ redirectToDomainId: null, accessUsername: "guard", accessPasswordHash: VERIFIER, pathRoutes: [] });
        }
        // Only the protection is taken: the compression of an address is its own.
        expect([left.b!.compression, left.c!.compression]).toEqual([true, false]);
        expect(left.b!.id).toBe(b.id);
        expect(left.c!.id).toBe(c.id);
        // No address is live, serves the application and is open to all, except the one that never was behind a password.
        const open = Object.values(left).filter((r) => r.redirectToDomainId === null && r.accessUsername === null);
        expect(open.map((r) => r.id)).toEqual([d.id]);
      });

      it(`${label}: an open target gives open addresses, as before`, async () => {
        const id = await make();
        const { a } = await redirectedTo(id, null);
        await expect(remove(id, a.id)).resolves.toBe(true);
        const left = await byName(id);
        for (const heir of [left.b!, left.c!]) {
          expect(options(heir)).toMatchObject({ redirectToDomainId: null, accessUsername: null, accessPasswordHash: null, pathRoutes: [] });
        }
      });

      it(`${label}: the redirects to another address, and the addresses that never redirected, are left as they are`, async () => {
        const id = await make();
        const { a, d } = await redirectedTo(id, GUARD);
        const [other, toOther] = await add(id, [`other.s${id.replace(/\D/g, "")}.heir.example`, `to-other.s${id.replace(/\D/g, "")}.heir.example`]);
        await route(id, other!.id, { protection: { username: "kept", passwordHash: OTHER_VERIFIER } });
        await route(id, toOther!.id, { redirectToDomainId: other!.id });
        await remove(id, a.id);
        const left = await byName(id);
        expect(options(left["to-other"]!)).toMatchObject({ redirectToDomainId: other!.id, accessUsername: null, accessPasswordHash: null });
        expect(options(left.other!)).toMatchObject({ accessUsername: "kept", accessPasswordHash: OTHER_VERIFIER });
        expect(options(left.d!)).toEqual(options(d));
        expect(options(left.e!)).toMatchObject({ redirectToDomainId: null, accessUsername: "other", accessPasswordHash: OTHER_VERIFIER });
      });
    }

    it("with a route file published, the target stays marked as removed and the heirs are live behind the protection at once", async () => {
      const id = await published();
      const { a, d } = await redirectedTo(id, GUARD);
      await remove(id, a.id);
      const every = await everyRow(id);
      expect(every.find((r) => r.id === a.id)?.removalRequestedAt).toBeInstanceOf(Date);
      expect(every.filter((r) => r.removalRequestedAt === null && r.redirectToDomainId === null && r.accessUsername === null).map((r) => r.id)).toEqual([d.id]);
    });

    it("an address that is removed while it redirects to a protected one has nothing to hand on, and the target is left as it is", async () => {
      const id = await stack();
      const { a, b } = await redirectedTo(id, GUARD);
      await expect(remove(id, b.id)).resolves.toBe(true);
      const left = await byName(id);
      expect(left.b).toBeUndefined();
      expect(options(left.a!)).toMatchObject({ accessUsername: "guard", accessPasswordHash: VERIFIER, redirectToDomainId: null });
      expect(options(left.c!)).toMatchObject({ redirectToDomainId: a.id, accessUsername: null });
    });
  });

  // ---- the primary address (ADR-0037 R14) ----
  describe("the primary address of an application", () => {
    const flagged = async (stackId: string) => (await everyRow(stackId)).filter((r) => r.isPrimary).map((r) => r.hostname);
    /** Gives each address its own creation instant, oldest first, so that "the oldest" does not depend on the clock. */
    async function aged(rows: readonly AppStackDomainRow[]): Promise<void> {
      for (const [i, row] of rows.entries()) {
        await db().update(appStackDomains).set({ createdAt: new Date(Date.UTC(2026, 0, 1 + i)) }).where(eq(appStackDomains.id, row.id));
      }
    }

    it("the first address is the primary, a later one is not, and every application has its own", async () => {
      const id = await stack();
      const [first] = await add(id, ["first.primary.example"]);
      expect(first!.isPrimary).toBe(true);
      const [second] = await add(id, ["second.primary.example"]);
      expect(second!.isPrimary).toBe(false);
      expect(await flagged(id)).toEqual(["first.primary.example"]);
      const other = await stack();
      expect((await add(other, ["other.primary.example"]))[0]!.isPrimary).toBe(true);
      expect(await flagged(id)).toEqual(["first.primary.example"]);
    });

    it("of several addresses added together the first of the request is the primary, whatever the order they are stored in", async () => {
      const id = await stack();
      const rows = await add(id, ["b.batch.example", "a.batch.example", "c.batch.example"]);
      expect(rows.map((r) => [r.hostname, r.isPrimary])).toEqual([
        ["a.batch.example", false],
        ["b.batch.example", true],
        ["c.batch.example", false],
      ]);
      expect(await flagged(id)).toEqual(["b.batch.example"]);
      // An address that is already primary stays, whatever the next request brings.
      const none = await stack();
      await expect(add(none, ["x.batch.example"])).resolves.toHaveLength(1);
      const again = await add(none, ["x.batch.example", "z.batch.example", "y.batch.example"]);
      expect(again.map((r) => [r.hostname, r.isPrimary])).toEqual([
        ["y.batch.example", false],
        ["z.batch.example", false],
      ]);
      expect(await flagged(none)).toEqual(["x.batch.example"]);
    });

    it("a customer chooses another primary: the flag moves, a repeat changes nothing, and an update without the choice leaves it", async () => {
      const id = await stack();
      const [a, b, c] = await add(id, ["a.choose.example", "b.choose.example", "c.choose.example"]);
      expect(await flagged(id)).toEqual(["a.choose.example"]);
      const chosen = await route(id, c!.id, { primary: true });
      expect([chosen.before.isPrimary, chosen.after.isPrimary]).toEqual([false, true]);
      expect(await flagged(id)).toEqual(["c.choose.example"]);
      await route(id, c!.id, { primary: true });
      await route(id, a!.id, { compression: true });
      await route(id, b!.id, { protection: { username: "team", passwordHash: VERIFIER } });
      expect(await flagged(id)).toEqual(["c.choose.example"]);
      // The row of the old primary says so in the answer of its own update.
      expect((await route(id, c!.id, { compression: true })).after.isPrimary).toBe(true);
    });

    it("the primary cannot become a redirect, and a redirect cannot be chosen: PRIMARY_REDIRECT, nothing changed", async () => {
      const id = await stack();
      const [a, b, c] = await add(id, ["a.pr.example", "b.pr.example", "c.pr.example"]);
      await expect(route(id, a!.id, { redirectToDomainId: b!.id })).rejects.toMatchObject({ code: "PRIMARY_REDIRECT" });
      await expect(route(id, b!.id, { primary: true, redirectToDomainId: c!.id })).rejects.toMatchObject({ code: "PRIMARY_REDIRECT" });
      expect(await flagged(id)).toEqual(["a.pr.example"]);
      expect((await listAppStackDomains(db(), { organizationId: orgA, stackId: id })).map((r) => r.redirectToDomainId)).toEqual([null, null, null]);
      // The target is checked first: a wrong one is still REDIRECT_TARGET.
      await expect(route(id, a!.id, { redirectToDomainId: a!.id })).rejects.toMatchObject({ code: "REDIRECT_TARGET" });
      // Another address is chosen first; then the old primary may redirect, to the new one.
      await route(id, b!.id, { primary: true });
      await expect(route(id, a!.id, { redirectToDomainId: b!.id })).resolves.toMatchObject({ after: { redirectToDomainId: b!.id, isPrimary: false } });
      expect(await flagged(id)).toEqual(["b.pr.example"]);
      // An address that redirects is chosen by sending it without the redirect: it serves again and is the primary.
      await expect(route(id, a!.id, { primary: true, redirectToDomainId: b!.id })).rejects.toMatchObject({ code: "PRIMARY_REDIRECT" });
      const back = await route(id, a!.id, { primary: true });
      expect(back.after).toMatchObject({ redirectToDomainId: null, isPrimary: true });
      expect(await flagged(id)).toEqual(["a.pr.example"]);
    });

    it("an address being removed is neither chosen nor kept: the choice is refused as for any change", async () => {
      const id = await published();
      const [a, b] = await add(id, ["a.rm.example", "b.rm.example"]);
      await remove(id, b!.id);
      await expect(route(id, b!.id, { primary: true })).rejects.toMatchObject({ code: "REMOVING" });
      expect(await flagged(id)).toEqual(["a.rm.example"]);
      expect(a!.isPrimary).toBe(true);
    });

    it("removing the primary promotes the oldest address left that does not redirect, then the next, and none is left with none", async () => {
      const id = await stack();
      const rows = await add(id, ["a.promote.example", "b.promote.example", "c.promote.example", "d.promote.example"]);
      await aged(rows);
      const [a, b, c, d] = rows;
      await route(id, b!.id, { redirectToDomainId: c!.id });
      await remove(id, a!.id);
      // b is older but redirects to c.
      expect(await flagged(id)).toEqual(["c.promote.example"]);
      // Removing c ends the redirect to it: b serves again, is the oldest, and is promoted.
      await remove(id, c!.id);
      expect(await flagged(id)).toEqual(["b.promote.example"]);
      await remove(id, d!.id);
      expect(await flagged(id)).toEqual(["b.promote.example"]);
      await remove(id, b!.id);
      expect(await flagged(id)).toEqual([]);
      expect(await everyRow(id)).toEqual([]);
      // The next one added is the primary again.
      expect((await add(id, ["e.promote.example"]))[0]!.isPrimary).toBe(true);
    });

    it("removing an address that is not the primary leaves the primary", async () => {
      const id = await stack();
      const rows = await add(id, ["a.keep.example", "b.keep.example"]);
      await aged(rows);
      await remove(id, rows[1]!.id);
      expect(await flagged(id)).toEqual(["a.keep.example"]);
    });

    it("with a route file published the removed primary stays marked and is no primary: the next address is", async () => {
      const id = await published();
      const rows = await add(id, ["a.marked.example", "b.marked.example", "c.marked.example"]);
      await aged(rows);
      await remove(id, rows[0]!.id);
      const every = await everyRow(id);
      expect(every.find((r) => r.id === rows[0]!.id)).toMatchObject({ isPrimary: false });
      expect(every.find((r) => r.id === rows[0]!.id)?.removalRequestedAt).toBeInstanceOf(Date);
      expect(await flagged(id)).toEqual(["b.marked.example"]);
      // A name that waits for its route file is not an address: it is never promoted, and one more address is not the primary either.
      await remove(id, rows[1]!.id);
      expect(await flagged(id)).toEqual(["c.marked.example"]);
      await remove(id, rows[2]!.id);
      expect(await flagged(id)).toEqual([]);
    });

    it("an address written by the previous release is settled at the next change: the oldest that qualifies is the primary", async () => {
      const id = await stack();
      const write = (n: number, extra: Partial<typeof appStackDomains.$inferInsert> = {}) =>
        db().insert(appStackDomains).values({
          id: `sdom_heal_${String(id).replace(/\D/g, "")}_${String(n)}`,
          stackId: id,
          organizationId: orgA,
          componentKey: "web",
          internalPort: 8080,
          hostname: `heal-${String(n)}.s${String(id).replace(/\D/g, "")}.example`,
          createdAt: new Date(Date.UTC(2026, 0, n)),
          ...extra,
        });
      await write(1);
      await write(2);
      expect(await flagged(id)).toEqual([]);
      // Read before any change, the primary is the one the next change will flag.
      expect((await getAppStackPrimaryDomain(db(), { organizationId: orgA, stackId: id }))?.hostname).toMatch(/^heal-1\./);
      const added = await add(id, [`heal-3.s${String(id).replace(/\D/g, "")}.example`]);
      expect(added[0]!.isPrimary).toBe(false);
      expect(await flagged(id)).toEqual([expect.stringMatching(/^heal-1\./)]);
      // The flagged one is then marked as being removed by the previous release, which knows no flag.
      const first = (await everyRow(id)).find((r) => r.isPrimary)!;
      await db().update(appStackDomains).set({ removalRequestedAt: new Date() }).where(eq(appStackDomains.id, first.id));
      expect((await getAppStackPrimaryDomain(db(), { organizationId: orgA, stackId: id }))?.hostname).toMatch(/^heal-2\./);
      const second = (await everyRow(id)).find((r) => /^heal-2\./.test(r.hostname))!;
      await route(id, second.id, { compression: true });
      expect(await flagged(id)).toEqual([expect.stringMatching(/^heal-2\./)]);
    });

    it("reads no primary for an application with no address that qualifies, and none of another application", async () => {
      const id = await stack();
      expect(await getAppStackPrimaryDomain(db(), { organizationId: orgA, stackId: id })).toBeNull();
      const [row] = await add(id, ["read.primary.example"]);
      expect((await getAppStackPrimaryDomain(db(), { organizationId: orgA, stackId: id }))?.id).toBe(row!.id);
      expect(await getAppStackPrimaryDomain(db(), { organizationId: orgB, stackId: id })).toBeNull();
      await remove(id, row!.id);
      expect(await getAppStackPrimaryDomain(db(), { organizationId: orgA, stackId: id })).toBeNull();
    });

    it("the rule of the choice is one function: the flagged address that qualifies, else the oldest that does", () => {
      const row = (id: string, o: Partial<AppStackDomainRow> = {}) =>
        ({ id, hostname: `${id}.example`, createdAt: new Date(Date.UTC(2026, 0, 1)), isPrimary: false, redirectToDomainId: null, removalRequestedAt: null, ...o });
      expect(appStackPrimaryDomain([])).toBeNull();
      expect(appStackPrimaryDomain([row("a", { redirectToDomainId: "b" }), row("b", { removalRequestedAt: new Date() })])).toBeNull();
      expect(appStackPrimaryDomain([row("b"), row("a")])?.id).toBe("a");
      expect(appStackPrimaryDomain([row("a"), row("b", { isPrimary: true })])?.id).toBe("b");
      expect(appStackPrimaryDomain([row("a", { createdAt: new Date(Date.UTC(2026, 1, 1)) }), row("b")])?.id).toBe("b");
      expect(appStackPrimaryDomain([row("a", { isPrimary: true, redirectToDomainId: "b" }), row("b", { createdAt: new Date(Date.UTC(2026, 3, 1)) })])?.id).toBe("b");
    });
  });
});
