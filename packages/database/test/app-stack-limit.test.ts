import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  appStacks,
  AppStackQuotaError,
  appTemplates,
  appTemplateVersions,
  chargeAppStackQuota,
  countAppStacksByOrganization,
  createDatabaseClient,
  eq,
  findAppStackAllocation,
  hostAllocations,
  hosts,
  listResourceLimitsByOrganization,
  lockAppStackLimitUsage,
  organizations,
  platformInstallations,
  resourceQuotas,
  updateOrganizationAppStackLimitTransactional,
  updateOrganizationResourceLimitsTransactional,
  type DatabaseClient,
} from "../src/index.js";

// Per-organization stack limit (organizations.max_app_stacks) and the resource_quotas charge of the desired revision.
describe("@hosting-panel/database — app stack limit and quota charge", () => {
  let client: DatabaseClient;
  const db = () => client.db;
  let n = 0;
  const totals = (componentCount: number, cpuMilli: number, memoryBytes: number) => ({ componentCount, cpuMilli, memoryBytes });

  async function organization(maxAppStacks: number | null = null) {
    n += 1;
    const id = `org_asl_${String(n)}`;
    await db().insert(organizations).values({ id, platformInstallationId: "pin_asl", name: id, slug: id, maxAppStacks });
    await db().insert(hostAllocations).values({ id: `al_${id}`, hostId: "h_asl", organizationId: id, status: "active" });
    return { id, allocation: `al_${id}` };
  }

  async function stack(org: { id: string; allocation: string }, deleted = false) {
    n += 1;
    const id = `stk_asl_${String(n)}`;
    await db().insert(appStacks).values({
      id,
      organizationId: org.id,
      hostAllocationId: org.allocation,
      templateId: "atpl_asl",
      templateVersionId: "atv_asl",
      name: id,
      ...(deleted ? { status: "deleted" as const, deletedAt: new Date() } : {}),
    });
    return id;
  }

  async function quota(org: { id: string; allocation: string }, over: Partial<typeof resourceQuotas.$inferInsert> = {}) {
    n += 1;
    const id = over.id ?? `rq_asl_${String(n)}`;
    await db().insert(resourceQuotas).values({
      id,
      organizationId: org.id,
      hostAllocationId: org.allocation,
      maxSites: 10,
      maxServices: 8,
      maxCpuMilli: 2000,
      maxMemoryBytes: "1000000000",
      maxStorageBytes: "1000000000",
      ...over,
    });
    return id;
  }

  const quotaRow = async (id: string) => (await db().select().from(resourceQuotas).where(eq(resourceQuotas.id, id)))[0];
  const stackQuotaId = async (id: string) =>
    (await db().select({ q: appStacks.resourceQuotaId }).from(appStacks).where(eq(appStacks.id, id)))[0]?.q;

  beforeAll(async () => {
    client = createDatabaseClient({ mode: "pglite" });
    await client.migrate();
    await db().insert(platformInstallations).values({ id: "pin_asl", name: "P" });
    await db().insert(hosts).values({
      id: "h_asl", platformInstallationId: "pin_asl", name: "h", hostname: "h.asl.local", ipv4Address: "10.0.0.8",
      totalCpuMilli: 4000, totalMemoryBytes: "4000000000", totalStorageBytes: "100000000000",
    });
    await db().insert(appTemplates).values({ id: "atpl_asl", slug: "asl-demo", name: "Demo", category: "web" });
    await db().insert(appTemplateVersions).values({
      id: "atv_asl", templateId: "atpl_asl", versionNumber: 1, source: "x", specVersion: 1, compiledSchema: {}, specHash: "a".repeat(64),
    });
  }, 120_000);

  afterAll(async () => {
    await client.close();
  });

  it("1. lockAppStackLimitUsage returns the limit and counts live stacks only; an unknown organization is NOT_FOUND", async () => {
    const org = await organization(3);
    await stack(org);
    await stack(org);
    await stack(org, true);
    await expect(db().transaction((tx) => lockAppStackLimitUsage(tx, org.id))).resolves.toEqual({ maxAppStacks: 3, usedAppStacks: 2 });
    await expect(db().transaction((tx) => lockAppStackLimitUsage(tx, "org_missing"))).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("2. updateOrganizationAppStackLimitTransactional returns the previous value and the usage; an unknown organization gives null", async () => {
    const org = await organization(5);
    await stack(org);
    await stack(org, true);
    expect(await updateOrganizationAppStackLimitTransactional(db(), { organizationId: org.id, maxAppStacks: 1 })).toEqual({
      previousMaxAppStacks: 5,
      maxAppStacks: 1,
      usedAppStacks: 1,
    });
    expect(await updateOrganizationAppStackLimitTransactional(db(), { organizationId: org.id, maxAppStacks: null })).toEqual({
      previousMaxAppStacks: 1,
      maxAppStacks: null,
      usedAppStacks: 1,
    });
    const [row] = await db().select().from(organizations).where(eq(organizations.id, org.id));
    expect(row?.maxAppStacks).toBeNull();
    expect(await updateOrganizationAppStackLimitTransactional(db(), { organizationId: "org_missing", maxAppStacks: 1 })).toBeNull();
  });

  it("3. countAppStacksByOrganization ignores deleted stacks and maps organizations without stacks to 0", async () => {
    const empty = await organization();
    const two = await organization();
    await stack(two);
    await stack(two);
    await stack(two, true);
    const counts = await countAppStacksByOrganization(db(), [empty.id, two.id, "org_missing"]);
    expect(counts.get(empty.id)).toBe(0);
    expect(counts.get(two.id)).toBe(2);
    expect(counts.get("org_missing")).toBe(0);
    expect((await countAppStacksByOrganization(db(), [])).size).toBe(0);
  });

  it("4. no resource_quotas row: no charge and nothing written, even when a row appears later", async () => {
    const org = await organization();
    const stackId = await stack(org);
    const input = { organizationId: org.id, stackId, hostAllocationId: org.allocation, resourceQuotaId: null };
    expect(await chargeAppStackQuota(db(), { ...input, previous: null, next: totals(2, 500, 1000) })).toEqual({ resourceQuotaId: null });
    expect(await stackQuotaId(stackId)).toBeNull();
    const rq = await quota(org);
    expect(await chargeAppStackQuota(db(), { ...input, previous: totals(2, 500, 1000), next: totals(3, 600, 2000) })).toEqual({
      resourceQuotaId: null,
    });
    expect(await stackQuotaId(stackId)).toBeNull();
    expect(await quotaRow(rq)).toMatchObject({ usedServices: 0, usedCpuMilli: 0, usedMemoryBytes: "0" });
  });

  it("5. the first charge records the row id on the stack and adds the totals; later charges add the delta", async () => {
    const org = await organization();
    const rq = await quota(org, { usedServices: 1, usedCpuMilli: 100, usedMemoryBytes: "100" });
    const stackId = await stack(org);
    const input = { organizationId: org.id, stackId, hostAllocationId: org.allocation };
    expect(await chargeAppStackQuota(db(), { ...input, resourceQuotaId: null, previous: null, next: totals(2, 500, 1000) })).toEqual({
      resourceQuotaId: rq,
    });
    expect(await stackQuotaId(stackId)).toBe(rq);
    expect(await quotaRow(rq)).toMatchObject({ usedServices: 3, usedCpuMilli: 600, usedMemoryBytes: "1100" });
    await chargeAppStackQuota(db(), { ...input, resourceQuotaId: rq, previous: totals(2, 500, 1000), next: totals(3, 700, 1500) });
    expect(await quotaRow(rq)).toMatchObject({ usedServices: 4, usedCpuMilli: 800, usedMemoryBytes: "1600" });
  });

  it("6. a positive delta over max_cpu_milli or max_memory_bytes throws AppStackQuotaError and writes nothing", async () => {
    const org = await organization();
    const rq = await quota(org, { maxServices: 4, maxCpuMilli: 1000, maxMemoryBytes: "5000", usedServices: 2, usedCpuMilli: 400, usedMemoryBytes: "3000" });
    const stackId = await stack(org);
    const charge = (next: ReturnType<typeof totals>) =>
      chargeAppStackQuota(db(), { organizationId: org.id, stackId, hostAllocationId: org.allocation, resourceQuotaId: null, previous: null, next });
    // The third case is also over max_services: the count of components is no bound, so the field is still the processor.
    const cases = [
      [totals(1, 700, 100), "cpuMilli", 400, 1000],
      [totals(1, 100, 2001), "memoryBytes", 3000, 5000],
      [totals(9, 700, 100), "cpuMilli", 400, 1000],
    ] as const;
    for (const [next, field, used, limit] of cases) {
      const error = await charge(next).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(AppStackQuotaError);
      expect(error).toMatchObject({ name: "AppStackQuotaError", code: "QUOTA_EXCEEDED", reason: "STACK_QUOTA_EXCEEDED", field, used, limit });
    }
    expect(await stackQuotaId(stackId)).toBeNull();
    expect(await quotaRow(rq)).toMatchObject({ usedServices: 2, usedCpuMilli: 400, usedMemoryBytes: "3000" });
    await charge(totals(2, 600, 2000));
    expect(await quotaRow(rq)).toMatchObject({ usedServices: 4, usedCpuMilli: 1000, usedMemoryBytes: "5000" });
  });

  it("6b. the number of components is bookkeeping, not a bound: max_services 20 with 18 in use takes 4 more, and deleting gives them back (issue #151)", async () => {
    const org = await organization();
    const rq = await quota(org, { maxServices: 20, usedServices: 18 });
    const stackId = await stack(org);
    const input = { organizationId: org.id, stackId, hostAllocationId: org.allocation };
    expect(await chargeAppStackQuota(db(), { ...input, resourceQuotaId: null, previous: null, next: totals(4, 400, 4000) })).toEqual({
      resourceQuotaId: rq,
    });
    expect(await quotaRow(rq)).toMatchObject({ usedServices: 22, usedCpuMilli: 400, usedMemoryBytes: "4000" });
    // An upgrade that adds components while the count is already over the maximum is accepted too.
    await chargeAppStackQuota(db(), { ...input, resourceQuotaId: rq, previous: totals(4, 400, 4000), next: totals(8, 500, 5000) });
    expect(await quotaRow(rq)).toMatchObject({ usedServices: 26, usedCpuMilli: 500, usedMemoryBytes: "5000" });
    expect(await chargeAppStackQuota(db(), { ...input, resourceQuotaId: rq, previous: totals(8, 500, 5000), next: null })).toEqual({
      resourceQuotaId: null,
    });
    expect(await quotaRow(rq)).toMatchObject({ usedServices: 18, usedCpuMilli: 0, usedMemoryBytes: "0" });
    expect(await stackQuotaId(stackId)).toBeNull();
  });

  it("7. a negative delta is applied without a check, even when the row is already over its maximum", async () => {
    const org = await organization();
    const rq = await quota(org, { maxServices: 1, maxCpuMilli: 100, maxMemoryBytes: "100", usedServices: 5, usedCpuMilli: 900, usedMemoryBytes: "900" });
    const stackId = await stack(org);
    await chargeAppStackQuota(db(), {
      organizationId: org.id, stackId, hostAllocationId: org.allocation, resourceQuotaId: rq, previous: totals(4, 800, 800), next: totals(1, 300, 200),
    });
    expect(await quotaRow(rq)).toMatchObject({ usedServices: 2, usedCpuMilli: 400, usedMemoryBytes: "300" });
  });

  it("8. release subtracts the previous totals, floors at 0 and clears the stack's quota id; a NULL id releases nothing", async () => {
    const org = await organization();
    const rq = await quota(org, { usedServices: 1, usedCpuMilli: 1000, usedMemoryBytes: "100" });
    const stackId = await stack(org);
    await db().update(appStacks).set({ resourceQuotaId: rq }).where(eq(appStacks.id, stackId));
    const input = { organizationId: org.id, stackId, hostAllocationId: org.allocation, previous: totals(2, 300, 500), next: null };
    expect(await chargeAppStackQuota(db(), { ...input, resourceQuotaId: rq })).toEqual({ resourceQuotaId: null });
    expect(await stackQuotaId(stackId)).toBeNull();
    expect(await quotaRow(rq)).toMatchObject({ usedServices: 0, usedCpuMilli: 700, usedMemoryBytes: "0" });
    expect(await chargeAppStackQuota(db(), { ...input, resourceQuotaId: null })).toEqual({ resourceQuotaId: null });
    expect(await quotaRow(rq)).toMatchObject({ usedServices: 0, usedCpuMilli: 700, usedMemoryBytes: "0" });
  });

  it("9. memory is charged as a BigInt string above 2^32", async () => {
    const org = await organization();
    const rq = await quota(org, { maxMemoryBytes: "17179869184", usedMemoryBytes: "4294967296" });
    const stackId = await stack(org);
    const input = { organizationId: org.id, stackId, hostAllocationId: org.allocation, resourceQuotaId: null, previous: null };
    await chargeAppStackQuota(db(), { ...input, next: totals(1, 100, 8589934592) });
    expect((await quotaRow(rq))?.usedMemoryBytes).toBe("12884901888");
    await expect(
      chargeAppStackQuota(db(), { ...input, resourceQuotaId: rq, previous: totals(1, 100, 8589934592), next: totals(1, 100, 12884901889) }),
    ).rejects.toMatchObject({ field: "memoryBytes", used: 12884901888, limit: 17179869184 });
  });

  it("10. the stack count locks the organizations row FOR NO KEY UPDATE and the charge locks resource_quotas FOR UPDATE", () => {
    const source = readFileSync(fileURLToPath(new URL("../src/app-stack-limit.ts", import.meta.url)), "utf8");
    expect(source).toContain('.for("no key update")');
    expect(source).toContain('.for("update")');
  });

  // Issue #171: the administrator sets the processor and memory maxima of a customer's quota row.
  describe("the processor and memory maxima of a customer (issue #171)", () => {
    const limits = (organizationId: string, maxCpuMilli: number, maxMemoryBytes: number) => ({ organizationId, maxCpuMilli, maxMemoryBytes });

    it("11. writes the two maxima of the quota row, answers the old ones and the use, and touches nothing else", async () => {
      const org = await organization();
      const rq = await quota(org, { maxCpuMilli: 2000, maxMemoryBytes: "1000000000", usedCpuMilli: 700, usedMemoryBytes: "300", usedServices: 3 });
      expect(await updateOrganizationResourceLimitsTransactional(db(), limits(org.id, 6000, 8_589_934_592))).toEqual({
        previousMaxCpuMilli: 2000,
        previousMaxMemoryBytes: 1_000_000_000,
        maxCpuMilli: 6000,
        maxMemoryBytes: 8_589_934_592,
        usedCpuMilli: 700,
        usedMemoryBytes: 300,
      });
      expect(await quotaRow(rq)).toMatchObject({
        maxCpuMilli: 6000,
        maxMemoryBytes: "8589934592",
        usedCpuMilli: 700,
        usedMemoryBytes: "300",
        usedServices: 3,
        maxServices: 8,
        maxSites: 10,
        maxStorageBytes: "1000000000",
      });
    });

    it("12. a maximum below the use is written as it is; the use is left alone", async () => {
      const org = await organization();
      const rq = await quota(org, { usedCpuMilli: 1500, usedMemoryBytes: "900000000" });
      expect(await updateOrganizationResourceLimitsTransactional(db(), limits(org.id, 1, 1))).toMatchObject({
        maxCpuMilli: 1,
        maxMemoryBytes: 1,
        usedCpuMilli: 1500,
        usedMemoryBytes: 900_000_000,
      });
      expect(await quotaRow(rq)).toMatchObject({ maxCpuMilli: 1, maxMemoryBytes: "1", usedCpuMilli: 1500, usedMemoryBytes: "900000000" });
    });

    it("13. an unknown organization and an organization with no quota row give null, and no row is created", async () => {
      const org = await organization();
      expect(await updateOrganizationResourceLimitsTransactional(db(), limits("org_missing", 1000, 1000))).toBeNull();
      expect(await updateOrganizationResourceLimitsTransactional(db(), limits(org.id, 1000, 1000))).toBeNull();
      expect(await db().select().from(resourceQuotas).where(eq(resourceQuotas.organizationId, org.id))).toEqual([]);
    });

    it("14. of several quota rows the one with the lowest id is written, the one the charge takes", async () => {
      const org = await organization();
      const row = (id: string) =>
        db().insert(resourceQuotas).values({
          id, organizationId: org.id, hostAllocationId: org.allocation, maxSites: 10, maxServices: 8, maxCpuMilli: 2000,
          maxMemoryBytes: "1000000000", maxStorageBytes: "1000000000",
        });
      await row("rq_asl_lo_b");
      await row("rq_asl_lo_a");
      await updateOrganizationResourceLimitsTransactional(db(), limits(org.id, 3000, 5_000_000_000));
      expect(await quotaRow("rq_asl_lo_a")).toMatchObject({ maxCpuMilli: 3000, maxMemoryBytes: "5000000000" });
      expect(await quotaRow("rq_asl_lo_b")).toMatchObject({ maxCpuMilli: 2000, maxMemoryBytes: "1000000000" });
      expect((await listResourceLimitsByOrganization(db(), [org.id])).get(org.id)).toEqual({
        maxCpuMilli: 3000,
        maxMemoryBytes: 5_000_000_000,
        usedCpuMilli: 0,
        usedMemoryBytes: 0,
      });
    });

    it("15. listResourceLimitsByOrganization reads many organizations in one query and leaves out those with no quota row", async () => {
      const withRow = await organization();
      const without = await organization();
      await quota(withRow, { maxCpuMilli: 4000, maxMemoryBytes: "8589934592", usedCpuMilli: 250, usedMemoryBytes: "134217728" });
      const found = await listResourceLimitsByOrganization(db(), [withRow.id, without.id, "org_missing"]);
      expect([...found.keys()]).toEqual([withRow.id]);
      expect(found.get(withRow.id)).toEqual({ maxCpuMilli: 4000, maxMemoryBytes: 8_589_934_592, usedCpuMilli: 250, usedMemoryBytes: 134_217_728 });
      expect((await listResourceLimitsByOrganization(db(), [])).size).toBe(0);
    });

    it("16. the write takes the same two locks as the charge, in the same order: the organizations row, then the quota row", () => {
      const source = readFileSync(fileURLToPath(new URL("../src/app-stack-limit.ts", import.meta.url)), "utf8");
      const body = source.slice(source.indexOf("export async function updateOrganizationResourceLimitsTransactional"));
      const organizationLock = body.indexOf('.for("no key update")');
      const quotaLock = body.indexOf('.for("update")');
      expect(organizationLock).toBeGreaterThan(-1);
      expect(quotaLock).toBeGreaterThan(organizationLock);
      expect(body.indexOf(".update(resourceQuotas)")).toBeGreaterThan(quotaLock);
    });

    // A customer allocated twice has a quota row on each allocation. A new application is charged to the row of the
    // allocation findAppStackAllocation chooses (the oldest active dedicated one), whatever the ids of the rows are.
    async function allocatedTwice(older: Partial<typeof resourceQuotas.$inferInsert> = {}, newer: Partial<typeof resourceQuotas.$inferInsert> = {}) {
      const org = await organization();
      await db().update(hostAllocations).set({ createdAt: new Date("2026-01-01T00:00:00Z") }).where(eq(hostAllocations.id, org.allocation));
      const newerAllocation = `${org.allocation}_newer`;
      await db().insert(hostAllocations).values({
        id: newerAllocation, hostId: "h_asl", organizationId: org.id, status: "active", createdAt: new Date("2026-02-01T00:00:00Z"),
      });
      // The row of the newer allocation has the lower id: the lowest id is not the row the next install is charged to.
      const olderRow = await quota(org, { id: `rq_asl_b_${String(n)}`, maxCpuMilli: 2000, maxMemoryBytes: "1000000000", usedCpuMilli: 300, usedMemoryBytes: "400", ...older });
      const newerRow = await quota({ id: org.id, allocation: newerAllocation }, {
        id: `rq_asl_a_${String(n)}`, maxCpuMilli: 9000, maxMemoryBytes: "9000000000", usedCpuMilli: 900, usedMemoryBytes: "800", ...newer,
      });
      return { org, olderRow, newerRow, olderAllocation: org.allocation, newerAllocation };
    }

    it("17. of a customer allocated twice the list shows the row of the older allocation, not the row with the lowest id", async () => {
      const twice = await allocatedTwice();
      const plain = await organization();
      await quota(plain, { maxCpuMilli: 500, maxMemoryBytes: "700" });
      const none = await organization();
      expect(twice.newerRow < twice.olderRow).toBe(true);
      const found = await listResourceLimitsByOrganization(db(), [plain.id, twice.org.id, none.id]);
      expect([...found.keys()].sort()).toEqual([plain.id, twice.org.id].sort());
      expect(found.get(twice.org.id)).toEqual({ maxCpuMilli: 2000, maxMemoryBytes: 1_000_000_000, usedCpuMilli: 300, usedMemoryBytes: 400 });
      expect(found.get(plain.id)).toMatchObject({ maxCpuMilli: 500, maxMemoryBytes: 700 });
    });

    it("18. the write changes the row of the older allocation, answers its old maxima and use, and leaves the other row as it was", async () => {
      const twice = await allocatedTwice();
      expect(await updateOrganizationResourceLimitsTransactional(db(), limits(twice.org.id, 6000, 8_589_934_592))).toEqual({
        previousMaxCpuMilli: 2000,
        previousMaxMemoryBytes: 1_000_000_000,
        maxCpuMilli: 6000,
        maxMemoryBytes: 8_589_934_592,
        usedCpuMilli: 300,
        usedMemoryBytes: 400,
      });
      expect(await quotaRow(twice.olderRow)).toMatchObject({ maxCpuMilli: 6000, maxMemoryBytes: "8589934592", usedCpuMilli: 300, usedMemoryBytes: "400" });
      expect(await quotaRow(twice.newerRow)).toMatchObject({ maxCpuMilli: 9000, maxMemoryBytes: "9000000000", usedCpuMilli: 900, usedMemoryBytes: "800" });
      expect((await listResourceLimitsByOrganization(db(), [twice.org.id])).get(twice.org.id)).toMatchObject({ maxCpuMilli: 6000, maxMemoryBytes: 8_589_934_592 });
    });

    it("19. an install of a customer allocated twice is refused, accepted once the administrator raises the maximum shown, and charged to that row", async () => {
      const twice = await allocatedTwice({ maxMemoryBytes: "1000" });
      const allocation = await findAppStackAllocation(db(), twice.org.id);
      expect(allocation?.id).toBe(twice.olderAllocation);
      const stackId = await stack({ id: twice.org.id, allocation: twice.olderAllocation });
      const charge = () =>
        chargeAppStackQuota(db(), {
          organizationId: twice.org.id, stackId, hostAllocationId: allocation!.id, resourceQuotaId: null, previous: null, next: totals(1, 100, 5000),
        });
      await expect(charge()).rejects.toMatchObject({ field: "memoryBytes", used: 400, limit: 1000 });
      await updateOrganizationResourceLimitsTransactional(db(), limits(twice.org.id, 2000, 10_000));
      expect(await charge()).toEqual({ resourceQuotaId: twice.olderRow });
      expect(await quotaRow(twice.olderRow)).toMatchObject({ usedCpuMilli: 400, usedMemoryBytes: "5400" });
      expect(await quotaRow(twice.newerRow)).toMatchObject({ usedCpuMilli: 900, usedMemoryBytes: "800" });
    });

    it("20. a quota row no new application is charged to is answered as no quota row: an allocation that is not active, not dedicated, or not the oldest active one has none", async () => {
      const row = (org: { id: string; allocation: string }, id: string) => quota(org, { id, maxCpuMilli: 1234, maxMemoryBytes: "4321" });
      const answered = async (organizationId: string) => ({
        listed: (await listResourceLimitsByOrganization(db(), [organizationId])).has(organizationId),
        written: await updateOrganizationResourceLimitsTransactional(db(), limits(organizationId, 1, 1)),
      });
      // A row on an allocation that is pending, suspended, released, or shared (no dedicated scope).
      const kinds: Array<[string, Partial<typeof hostAllocations.$inferInsert>]> = [
        ["pending", { status: "pending" }],
        ["suspended", { status: "suspended" }],
        ["released", { status: "released" }],
        ["shared", { hostingMode: "shared", dedicatedScope: false }],
      ];
      for (const [kind, over] of kinds) {
        const org = await organization();
        await db().update(hostAllocations).set(over).where(eq(hostAllocations.id, org.allocation));
        const id = `rq_asl_k_${kind}_${String(n)}`;
        await row(org, id);
        expect(await answered(org.id), kind).toEqual({ listed: false, written: null });
        expect(await quotaRow(id), kind).toMatchObject({ maxCpuMilli: 1234, maxMemoryBytes: "4321" });
      }
      // The oldest active dedicated allocation has no quota row, a newer one has: the next install is charged to no row.
      const org = await organization();
      await db().update(hostAllocations).set({ createdAt: new Date("2026-01-01T00:00:00Z") }).where(eq(hostAllocations.id, org.allocation));
      await db().insert(hostAllocations).values({
        id: `${org.allocation}_newer`, hostId: "h_asl", organizationId: org.id, status: "active", createdAt: new Date("2026-02-01T00:00:00Z"),
      });
      const newerRow = `rq_asl_k_newer_${String(n)}`;
      await row({ id: org.id, allocation: `${org.allocation}_newer` }, newerRow);
      expect(await answered(org.id)).toEqual({ listed: false, written: null });
      expect(await quotaRow(newerRow)).toMatchObject({ maxCpuMilli: 1234, maxMemoryBytes: "4321" });
    });
  });
});
